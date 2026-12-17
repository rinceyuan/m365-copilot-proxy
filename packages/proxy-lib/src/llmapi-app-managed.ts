import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PROVIDER = "undocked-anthropic";
const UPSTREAM = "https://loki.delve.office.com/api/v1/llmapi";
const METADATA = ["X-ClientScenario", "X-ClientType", "X-ClientFeature", "X-Llm-Api-Version"];
const DEFAULT_CLIENT_ID = "0ec893e0-5785-4de6-99da-4ed124e5296c";
const DEFAULT_RESOURCE_APP_ID = "42c8f7bd-c7a8-4ba9-bc1c-91edfb716247";
const DEFAULT_HEADERS: Record<string, string> = {
  "X-ClientScenario": "CodingAgent",
  "X-ClientType": "undocked_app",
  "X-ClientFeature": "CodingAgent",
  "X-Llm-Api-Version": "2025-07-01",
};

export class AppManagedAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export interface AppManagedProvider {
  headers: Record<string, string>;
  getToken(): string;
  dispose(): void;
  fromCache?: boolean;
}

export function selectAppManagedProfile(profiles: string[], selected?: string): string {
  if (selected !== undefined) {
    if (!selected || selected === "." || selected === ".." || /[\\/]/.test(selected) || !profiles.includes(selected)) {
      throw new AppManagedAuthError("m365_profile_unavailable", "The configured M365 Code profile is unavailable.");
    }
    return selected;
  }
  if (profiles.length !== 1) {
    throw new AppManagedAuthError("m365_profile_ambiguous", "Select one initialized M365 Code profile with M365_LLMAPI_PROFILE.");
  }
  return profiles[0];
}

let native: {
  protect: (...args: any[]) => boolean;
  unprotect: (...args: any[]) => boolean;
  free: (memory: any) => unknown;
  view: (memory: any, length: number) => ArrayBuffer;
} | undefined;

async function ensureNative() {
  if (!native) {
    const koffi = (await import("koffi")).default;
    if (!native) {
      koffi.struct("M365_AppManagedBlob", { cbData: "uint32", pbData: "void *" });
      const crypt32 = koffi.load("crypt32.dll");
      native = {
        protect: crypt32.func("bool __stdcall CryptProtectData(M365_AppManagedBlob *in, void *description, M365_AppManagedBlob *entropy, void *reserved, void *prompt, uint32 flags, _Out_ M365_AppManagedBlob *out)"),
        unprotect: crypt32.func("bool __stdcall CryptUnprotectData(M365_AppManagedBlob *in, void *description, M365_AppManagedBlob *entropy, void *reserved, void *prompt, uint32 flags, _Out_ M365_AppManagedBlob *out)"),
        free: koffi.load("kernel32.dll").func("void * __stdcall LocalFree(void *memory)"),
        view: koffi.view,
      };
    }
  }
  return native;
}

async function protectAuthorization(plaintext: string): Promise<string> {
  const input = Buffer.from(plaintext, "utf8");
  const binding = createHash("sha256").update("Undocked.ModelProviderAuthorization.v1\0").update(PROVIDER).digest("hex");
  const entropy = createHash("sha256").update("dpapi-entropy\0").update(binding).digest();
  try {
    const api = await ensureNative();
    const output: { cbData?: number; pbData?: unknown } = {};
    if (!api.protect({ cbData: input.length, pbData: input }, null, { cbData: entropy.length, pbData: entropy }, null, null, 1, output)) {
      throw new AppManagedAuthError("m365_authorization_unavailable", "Windows could not protect this user's M365 authorization.");
    }
    try {
      const encoded = Buffer.from(api.view(output.pbData, output.cbData!)).toString("base64");
      return `v1.dpapi.${encoded}`;
    } finally {
      api.free(output.pbData);
    }
  } finally {
    input.fill(0);
    entropy.fill(0);
  }
}

async function recoverAuthorization(protectedValue: string): Promise<string> {
  if (!protectedValue.startsWith("v1.dpapi.")) {
    throw new AppManagedAuthError("m365_authorization_format", "The M365 protected authorization format is unsupported.");
  }
  const encrypted = Buffer.from(protectedValue.slice("v1.dpapi.".length), "base64");
  if (!encrypted.length) {
    throw new AppManagedAuthError("m365_authorization_format", "The M365 protected authorization is empty.");
  }
  const binding = createHash("sha256").update("Undocked.ModelProviderAuthorization.v1\0").update(PROVIDER).digest("hex");
  const entropy = createHash("sha256").update("dpapi-entropy\0").update(binding).digest();
  try {
    const api = await ensureNative();
    const output: { cbData?: number; pbData?: unknown } = {};
    if (!api.unprotect({ cbData: encrypted.length, pbData: encrypted }, null, { cbData: entropy.length, pbData: entropy }, null, null, 1, output)) {
      throw new AppManagedAuthError("m365_authorization_unavailable", "Windows could not read this user's M365 authorization.");
    }
    try {
      const plaintext = Buffer.from(api.view(output.pbData, output.cbData!));
      try {
        return plaintext.toString("utf8");
      } finally {
        plaintext.fill(0);
      }
    } finally {
      api.free(output.pbData);
    }
  } finally {
    encrypted.fill(0);
    entropy.fill(0);
  }
}

export async function decodeAppManagedProvider(
  settings: Record<string, unknown>,
  recover: (value: string) => Promise<string> = recoverAuthorization,
  now = Date.now(),
): Promise<AppManagedProvider> {
  const baseUrl = new URL(String(settings.baseUrl));
  if (baseUrl.href.replace(/\/$/, "") !== UPSTREAM) {
    throw new AppManagedAuthError("m365_gateway_invalid", "The M365 provider does not use the expected Loki endpoint.");
  }
  let rawHeaders: unknown = settings.headersJson;
  if (typeof rawHeaders === "string") rawHeaders = JSON.parse(rawHeaders);
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    throw new AppManagedAuthError("m365_provider_invalid", "The M365 provider metadata is unavailable.");
  }
  const headers: Record<string, string> = {};
  for (const name of METADATA) {
    const entry = Object.entries(rawHeaders).find(([key]) => key.toLowerCase() === name.toLowerCase());
    if (!entry || typeof entry[1] !== "string" || !/^[\x20-\x7e]{1,128}$/.test(entry[1]) || !entry[1].trim()) {
      throw new AppManagedAuthError("m365_provider_invalid", "The M365 provider metadata is invalid.");
    }
    headers[name] = entry[1];
  }
  if (typeof settings.authorizationProtected !== "string") {
    throw new AppManagedAuthError("m365_authorization_unavailable", "Initialize a Claude Code session in the M365 Copilot app.");
  }
  let authorization = await recover(settings.authorizationProtected);
  if (authorization.startsWith('"')) authorization = JSON.parse(authorization);
  if (typeof authorization !== "string") {
    throw new AppManagedAuthError("m365_authorization_format", "The M365 authorization payload is unsupported.");
  }
  let token = authorization.replace(/^Bearer /, "");
  authorization = "";
  if (!/^[A-Za-z0-9._~+\/=-]+$/.test(token) || token.split(".").length !== 3) {
    token = "";
    throw new AppManagedAuthError("m365_authorization_format", "The M365 authorization payload is unsupported.");
  }
  let expiresAt: unknown;
  try {
    expiresAt = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).exp;
  } catch {
    token = "";
    throw new AppManagedAuthError("m365_authorization_format", "The M365 authorization payload is unsupported.");
  }
  if (typeof expiresAt === "number" && expiresAt * 1000 <= now) {
    token = "";
    throw new AppManagedAuthError("m365_authorization_expired", "Open the M365 Copilot app's Code session to refresh its sign-in.");
  }
  return {
    headers,
    getToken: () => token,
    dispose: () => { token = ""; },
  };
}

export interface WamCandidate {
  authority: string;
  accountId: string;
  clientId: string;
  scope: string;
  priority: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function collectWamCandidates(
  expiredJwt?: string,
  oneAuthAccountsDir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Microsoft", "OneAuth", "accounts")
    : undefined,
): Promise<WamCandidate[]> {
  let preferredTid: string | undefined;
  let clientId = DEFAULT_CLIENT_ID;
  let resourceAppId = DEFAULT_RESOURCE_APP_ID;
  const candidates: WamCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (c: WamCandidate) => {
    const key = `${c.authority}|${c.accountId}|${c.clientId}|${c.scope}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  if (expiredJwt && expiredJwt.split(".").length === 3) {
    try {
      const claims = JSON.parse(Buffer.from(expiredJwt.split(".")[1], "base64url").toString("utf8"));
      if (typeof claims?.azp === "string" && UUID_RE.test(claims.azp)) clientId = claims.azp;
      if (typeof claims?.aud === "string" && UUID_RE.test(claims.aud)) resourceAppId = claims.aud;
      if (typeof claims?.tid === "string" && UUID_RE.test(claims.tid)) {
        preferredTid = claims.tid;
        if (typeof claims?.oid === "string" && UUID_RE.test(claims.oid)) {
          pushCandidate({
            authority: `https://login.microsoftonline.com/${claims.tid}`,
            accountId: `u:${claims.oid}.${claims.tid}`,
            clientId,
            scope: `api://${resourceAppId}/.default`,
            priority: 0,
          });
        }
      }
    } catch {}
  }

  const scope = `api://${resourceAppId}/.default`;
  if (oneAuthAccountsDir) {
    try {
      for (const fn of await readdir(oneAuthAccountsDir)) {
        try {
          const raw = await readFile(path.join(oneAuthAccountsDir, fn), "utf8");
          const data = JSON.parse(raw);
          if (data?.account_type !== "AAD") continue;
          const ap = typeof data.additional_properties === "string"
            ? JSON.parse(data.additional_properties)
            : (data.additional_properties ?? {});
          const realm = typeof data.realm === "string" && UUID_RE.test(data.realm)
            ? data.realm
            : (typeof ap?.tid === "string" && UUID_RE.test(ap.tid) ? ap.tid : undefined);
          const authority = typeof data.authority === "string" && data.authority.startsWith("https://login.microsoftonline.com/")
            ? data.authority
            : (realm ? `https://login.microsoftonline.com/${realm}` : undefined);
          if (!authority) continue;
          const priority = preferredTid && realm?.toLowerCase() === preferredTid.toLowerCase() ? 1 : 2;
          const wamIds = typeof ap?.wam_account_ids === "string"
            ? JSON.parse(ap.wam_account_ids)
            : (ap?.wam_account_ids ?? {});
          const mappedId = wamIds?.[clientId] ?? wamIds?.[clientId.toUpperCase()];
          if (typeof mappedId === "string" && mappedId.trim()) {
            pushCandidate({ authority, accountId: mappedId.trim(), clientId, scope, priority });
          }
          if (typeof data.home_account_id === "string" && data.home_account_id.trim()) {
            pushCandidate({ authority, accountId: `u:${data.home_account_id.trim()}`, clientId, scope, priority });
          }
        } catch {}
      }
    } catch {}
  }

  return candidates.sort((a, b) => a.priority - b.priority);
}

const WAM_POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}
[Windows.Security.Authentication.Web.Core.WebAuthenticationCoreManager,Windows.Security.Authentication.Web.Core,ContentType=WindowsRuntime] | Out-Null
[Windows.Security.Authentication.Web.Core.WebTokenRequest,Windows.Security.Authentication.Web.Core,ContentType=WindowsRuntime] | Out-Null
[Windows.Security.Credentials.WebAccountProvider,Windows.Security.Credentials,ContentType=WindowsRuntime] | Out-Null
[Windows.Security.Credentials.WebAccount,Windows.Security.Credentials,ContentType=WindowsRuntime] | Out-Null
[Windows.Security.Authentication.Web.Core.WebTokenRequestResult,Windows.Security.Authentication.Web.Core,ContentType=WindowsRuntime] | Out-Null
[Windows.Security.Authentication.Web.Core.WebTokenResponse,Windows.Security.Authentication.Web.Core,ContentType=WindowsRuntime] | Out-Null

$dictType = [System.Collections.Generic.IDictionary[string,string]]
$listType = [System.Collections.Generic.IReadOnlyList[Windows.Security.Authentication.Web.Core.WebTokenResponse]]
$setItem = $dictType.GetMethod('set_Item')
$getItem = $listType.GetMethod('get_Item')

$provider = Await ([Windows.Security.Authentication.Web.Core.WebAuthenticationCoreManager]::FindAccountProviderAsync('https://login.microsoft.com', 'organizations')) ([Windows.Security.Credentials.WebAccountProvider])
$candidates = $env:M365_WAM_CANDIDATES | ConvertFrom-Json
$lastStatus = 'NoAccount'
$lastErrCode = 0
foreach ($c in @($candidates)) {
    if (-not $c) { continue }
    try {
        $acct = Await ([Windows.Security.Authentication.Web.Core.WebAuthenticationCoreManager]::FindAccountAsync($provider, [string]$c.accountId)) ([Windows.Security.Credentials.WebAccount])
        if (-not $acct) { continue }
        $req = New-Object Windows.Security.Authentication.Web.Core.WebTokenRequest($provider, [string]$c.scope, [string]$c.clientId)
        $setItem.Invoke($req.Properties, @('authority', [string]$c.authority)) | Out-Null
        $setItem.Invoke($req.Properties, @('wam_compat', '2.0')) | Out-Null
        $res = Await ([Windows.Security.Authentication.Web.Core.WebAuthenticationCoreManager]::GetTokenSilentlyAsync($req, $acct)) ([Windows.Security.Authentication.Web.Core.WebTokenRequestResult])
        if ($res.ResponseStatus -eq 'Success') {
            $resp0 = $getItem.Invoke($res.ResponseData, @(0))
            if ($resp0 -and $resp0.Token) {
                [Console]::Out.Write($resp0.Token)
                exit 0
            }
        } else {
            $lastStatus = [string]$res.ResponseStatus
            if ($res.ResponseError) { $lastErrCode = [int64]$res.ResponseError.ErrorCode }
        }
    } catch {
        $lastStatus = 'Exception'
        continue
    }
}
[Console]::Error.Write("WAM_FAIL:" + $lastStatus + ":" + $lastErrCode)
exit 1
`;

/** Exported for unit tests to prevent regressions in the inline WinRT PowerShell bridge. */
export const _WAM_POWERSHELL_SCRIPT_FOR_TEST = WAM_POWERSHELL_SCRIPT;

export function classifyWamFailure(error: unknown): AppManagedAuthError {
  if (error instanceof AppManagedAuthError) return error;
  const err = error as { killed?: boolean; signal?: string; code?: string | number; stderr?: string; message?: string } | undefined;
  const stderr = typeof err?.stderr === "string" ? err.stderr : "";
  const msg = typeof err?.message === "string" ? err.message : "";
  const isTimeout = Boolean(err?.killed || err?.signal === "SIGTERM" || err?.code === "ETIMEDOUT" || /timed out/i.test(msg));
  // WAM ProviderError with transient/network HRESULTs or PowerShell timeout should NOT trigger interactive sign-in popups.
  const isTransientStatus = /WAM_FAIL:(ProviderError|TransientError):/i.test(stderr) &&
    !/WAM_FAIL:UserInteractionRequired:/i.test(stderr);
  const isNetworkHint = /network|internet|offline|unreachable|dns|connect|0x80072ee|0x80072ef|0xcaa70007|0xcaa70004/i.test(`${stderr} ${msg}`);
  if (isTimeout || isTransientStatus || isNetworkHint) {
    return new AppManagedAuthError(
      "m365_auth_transient_error",
      "Transient network or timeout error while refreshing M365 authorization; retry shortly.",
    );
  }
  return new AppManagedAuthError(
    "m365_authorization_expired",
    "Open the M365 Copilot app's Code session to refresh its sign-in.",
  );
}

async function acquireWamToken(candidates: WamCandidate[]): Promise<string> {
  if (!candidates.length) {
    throw new AppManagedAuthError("m365_authorization_expired", "Open the M365 Copilot app's Code session to refresh its sign-in.");
  }
  const psPath = path.join(process.env.WINDIR ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const { stdout } = await execFileAsync(
      psPath,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WAM_POWERSHELL_SCRIPT],
      {
        env: { ...process.env, M365_WAM_CANDIDATES: JSON.stringify(candidates) },
        windowsHide: true,
        timeout: 12000,
      },
    );
    const token = stdout.trim();
    if (!token) {
      throw new AppManagedAuthError("m365_authorization_expired", "Open the M365 Copilot app's Code session to refresh its sign-in.");
    }
    return token;
  } catch (error) {
    throw classifyWamFailure(error);
  }
}

const PRE_REFRESH_WINDOW_MS = 10 * 60_000;
const EXPIRY_BUFFER_MS = 60_000;

let inFlightRefresh: Promise<{ headers: Record<string, string>; token: string }> | undefined;
let cachedWamSession: { headers: Record<string, string>; token: string; expiresAtMs: number; dbPath?: string } | undefined;

function createProviderHandle(headers: Record<string, string>, initialToken: string, fromCache: boolean): AppManagedProvider {
  let token = initialToken;
  return {
    headers: { ...headers },
    getToken: () => token,
    dispose: () => { token = ""; },
    fromCache,
  };
}

export function invalidateAppManagedCache(): void {
  cachedWamSession = undefined;
}

export function getAppManagedAuthStatus(): { cached: boolean; expiresInSeconds: number | null; refreshing: boolean } {
  const now = Date.now();
  const expiresInSeconds = cachedWamSession?.token
    ? Math.max(0, Math.floor((cachedWamSession.expiresAtMs - now) / 1000))
    : null;
  return {
    cached: Boolean(cachedWamSession?.token && cachedWamSession.expiresAtMs > now),
    expiresInSeconds,
    refreshing: Boolean(inFlightRefresh),
  };
}

export async function refreshAppManagedAuthorization(
  dbPath: string,
  settings: Record<string, unknown>,
  options: {
    recover?: (value: string) => Promise<string>;
    protect?: (plaintext: string) => Promise<string>;
    acquireToken?: (candidates: WamCandidate[]) => Promise<string>;
    oneAuthAccountsDir?: string;
    now?: number;
  } = {},
): Promise<AppManagedProvider> {
  const recover = options.recover ?? recoverAuthorization;
  const protect = options.protect ?? protectAuthorization;
  const acquireToken = options.acquireToken ?? acquireWamToken;
  const now = options.now ?? Date.now();

  let expiredJwt: string | undefined;
  if (typeof settings.authorizationProtected === "string") {
    try {
      let raw = await recover(settings.authorizationProtected);
      if (raw.startsWith('"')) raw = JSON.parse(raw);
      if (typeof raw === "string") expiredJwt = raw.replace(/^Bearer /, "");
    } catch {}
  }

  const candidates = await collectWamCandidates(expiredJwt, options.oneAuthAccountsDir);
  const freshToken = await acquireToken(candidates);
  const provider = await decodeAppManagedProvider(
    { ...settings, authorizationProtected: "v1.dpapi.fresh" },
    async () => JSON.stringify(`Bearer ${freshToken}`),
    now,
  );

  try {
    const claims = JSON.parse(Buffer.from(freshToken.split(".")[1], "base64url").toString("utf8"));
    if (typeof claims?.exp === "number") {
      cachedWamSession = {
        headers: { ...provider.headers },
        token: freshToken,
        expiresAtMs: claims.exp * 1000,
      };
    }
  } catch {}

  try {
    const protectedValue = await protect(JSON.stringify(`Bearer ${freshToken}`));
    const updatedSettings = { ...settings, authorizationProtected: protectedValue };
    const { DatabaseSync } = await import("node:sqlite");
    const rwDb = new DatabaseSync(dbPath);
    try {
      rwDb.exec("PRAGMA busy_timeout=3000");
      const nowIso = new Date(now).toISOString();
      const info = rwDb
        .prepare("UPDATE model_providers SET settings_json = ?, updated_at = ? WHERE id = ? AND type = ?")
        .run(JSON.stringify(updatedSettings), nowIso, PROVIDER, "anthropic");
      if (!info.changes) {
        rwDb
          .prepare("INSERT OR REPLACE INTO model_providers (id, type, settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .run(PROVIDER, "anthropic", JSON.stringify(updatedSettings), nowIso, nowIso);
      }
    } finally {
      rwDb.close();
    }
  } catch {}

  return provider;
}

export interface LoadAppManagedProviderOptions {
  forceRefresh?: boolean;
}

async function readProfileSettings(): Promise<{ dbPath: string; settings: Record<string, unknown> }> {
  const root = path.join(process.env.LOCALAPPDATA!, "Microsoft", "Copilot", "User Data", "CopilotCodingHome");
  const profiles: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      await access(path.join(root, entry.name, "data.db"));
      profiles.push(entry.name);
    } catch {}
  }
  const profile = selectAppManagedProfile(profiles, process.env.M365_LLMAPI_PROFILE);
  const dbPath = path.join(root, profile, "data.db");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let settings: Record<string, unknown>;
  try {
    db.exec("PRAGMA query_only=ON");
    const row = db.prepare("SELECT settings_json FROM model_providers WHERE id = ? AND type = ?").get(PROVIDER, "anthropic");
    if (!row || typeof row.settings_json !== "string") {
      settings = { baseUrl: UPSTREAM, headersJson: DEFAULT_HEADERS };
    } else {
      settings = JSON.parse(row.settings_json);
    }
  } finally {
    db.close();
  }
  return { dbPath, settings };
}

async function startSingleflightRefresh(
  dbPath: string,
  settings: Record<string, unknown>,
  refreshImpl: typeof refreshAppManagedAuthorization = refreshAppManagedAuthorization,
): Promise<AppManagedProvider> {
  if (!inFlightRefresh) {
    inFlightRefresh = refreshImpl(dbPath, settings)
      .then((provider) => {
        const snapshot = { headers: { ...provider.headers }, token: provider.getToken() };
        provider.dispose();
        return snapshot;
      })
      .finally(() => {
        inFlightRefresh = undefined;
      });
  }
  const snapshot = await inFlightRefresh;
  return createProviderHandle(snapshot.headers, snapshot.token, false);
}

/** Internal export for unit-testing concurrent singleflight caller isolation. */
export const _startSingleflightRefreshForTest = startSingleflightRefresh;

export async function loadAppManagedProvider(options: LoadAppManagedProviderOptions = {}): Promise<AppManagedProvider> {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) {
    throw new AppManagedAuthError("m365_platform_unsupported", "App-managed M365 authorization requires Windows.");
  }
  const now = Date.now();
  if (!options.forceRefresh && cachedWamSession && cachedWamSession.expiresAtMs - EXPIRY_BUFFER_MS > now && cachedWamSession.token) {
    // Proactively refresh in the background when approaching expiry so requests avoid a 12s cold WAM hit.
    if (cachedWamSession.expiresAtMs - PRE_REFRESH_WINDOW_MS <= now && !inFlightRefresh) {
      void readProfileSettings()
        .then(({ dbPath, settings }) => startSingleflightRefresh(dbPath, settings))
        .then((p) => p.dispose())
        .catch(() => {});
    }
    return createProviderHandle(cachedWamSession.headers, cachedWamSession.token, true);
  }
  const { dbPath, settings } = await readProfileSettings();
  if (options.forceRefresh) {
    cachedWamSession = undefined;
    return await startSingleflightRefresh(dbPath, settings);
  }
  try {
    const provider = await decodeAppManagedProvider(settings);
    let expiresAtMs: number | undefined;
    try {
      const token = provider.getToken();
      const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
      if (typeof claims?.exp === "number") {
        expiresAtMs = claims.exp * 1000;
      }
    } catch {}
    if (expiresAtMs !== undefined && expiresAtMs - EXPIRY_BUFFER_MS <= now) {
      provider.dispose();
      return await startSingleflightRefresh(dbPath, settings);
    }
    if (expiresAtMs !== undefined) {
      cachedWamSession = {
        headers: { ...provider.headers },
        token: provider.getToken(),
        expiresAtMs,
        dbPath,
      };
    }
    provider.fromCache = true;
    return provider;
  } catch (error) {
    if (
      error instanceof AppManagedAuthError &&
      (error.code === "m365_authorization_expired" || error.code === "m365_authorization_unavailable")
    ) {
      return await startSingleflightRefresh(dbPath, settings);
    }
    throw error;
  }
}
