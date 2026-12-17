import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  _startSingleflightRefreshForTest,
  _WAM_POWERSHELL_SCRIPT_FOR_TEST,
  classifyWamFailure,
  collectWamCandidates,
  decodeAppManagedProvider,
  getAppManagedAuthStatus,
  invalidateAppManagedCache,
  refreshAppManagedAuthorization,
  selectAppManagedProfile,
} from "./llmapi-app-managed.js";

const headers = {
  "X-ClientScenario": "Code",
  "X-ClientType": "Copilot",
  "X-ClientFeature": "LlmApiProxy",
  "X-Llm-Api-Version": "2026-09-22",
};
const settings = {
  baseUrl: "https://loki.delve.office.com/api/v1/llmapi",
  headersJson: JSON.stringify({ ...headers, Cookie: "never-forward", "X-ScenarioGUID": "never-forward" }),
  authorizationProtected: "v1.dpapi.test-fixture",
};
const token = (exp: number) => `test.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`;

describe("app-managed M365 provider", () => {
  it("requires unambiguous or explicit profile selection without accepting path traversal", () => {
    expect(selectAppManagedProfile(["one"])).toBe("one");
    expect(selectAppManagedProfile(["one", "two"], "two")).toBe("two");
    expect(() => selectAppManagedProfile([])).toThrow("Select one initialized");
    expect(() => selectAppManagedProfile(["one", "two"])).toThrow("Select one initialized");
    for (const name of ["", ".", "..", "..\\one", "../one", "missing"]) {
      expect(() => selectAppManagedProfile(["one"], name)).toThrow("unavailable");
    }
  });

  it("uses only the registered metadata and releases its authorization reference", async () => {
    const bearer = token(2000);
    const recover = vi.fn().mockResolvedValue(JSON.stringify(`Bearer ${bearer}`));
    const provider = await decodeAppManagedProvider(settings, recover, 1000_000);
    expect(recover).toHaveBeenCalledWith(settings.authorizationProtected);
    expect(provider.headers).toEqual(headers);
    expect(provider.getToken()).toBe(bearer);
    provider.dispose();
    expect(provider.getToken()).toBe("");
  });

  it("accepts a raw JWT without inventing a different token or metadata", async () => {
    const bearer = token(2000);
    const provider = await decodeAppManagedProvider({ ...settings, headersJson: headers }, async () => bearer, 1000_000);
    expect(provider.getToken()).toBe(bearer);
    provider.dispose();
  });

  it.each([
    "https://unexpected.invalid/api/v1/llmapi",
    "https://loki.delve.office.com/api/v1/llmapi?redirect=elsewhere",
    "https://someone@loki.delve.office.com/api/v1/llmapi",
    "https://loki.delve.office.com/another-api",
  ])("rejects an unexpected gateway before recovering credentials", async (baseUrl) => {
    const recover = vi.fn();
    await expect(decodeAppManagedProvider({ ...settings, baseUrl }, recover)).rejects.toMatchObject({ code: "m365_gateway_invalid" });
    expect(recover).not.toHaveBeenCalled();
  });

  it("rejects invalid metadata before recovering credentials", async () => {
    const recover = vi.fn();
    await expect(decodeAppManagedProvider({
      ...settings, headersJson: { ...headers, "X-ClientScenario": "Code\ninjected" },
    }, recover)).rejects.toMatchObject({ code: "m365_provider_invalid" });
    expect(recover).not.toHaveBeenCalled();
  });

  it("reports expired authorization without exporting the recovered credential", async () => {
    const bearer = token(1000);
    try {
      await decodeAppManagedProvider(settings, async () => `Bearer ${bearer}`, 1000_000);
      throw new Error("Expected expired authorization");
    } catch (error) {
      expect(error).toMatchObject({ code: "m365_authorization_expired" });
      expect(String(error)).not.toContain(bearer);
    }
  });

  it("does not fall back to another credential format or plaintext cache", async () => {
    await expect(decodeAppManagedProvider({
      ...settings, authorizationProtected: "unsupported-format",
    })).rejects.toMatchObject({ code: "m365_authorization_format" });
  });

  it("rejects malformed or missing authorization", async () => {
    await expect(decodeAppManagedProvider(settings, async () => "not a credential")).rejects.toMatchObject({ code: "m365_authorization_format" });
    await expect(decodeAppManagedProvider({ ...settings, authorizationProtected: undefined })).rejects.toMatchObject({ code: "m365_authorization_unavailable" });
  });

  it("collects WAM candidates from expired JWT claims and OneAuth accounts", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "wam-test-"));
    try {
      const tid = "72f988bf-86f1-41af-91ab-2d7cd011db47";
      const oid = "b6112405-b106-4c4d-bf59-7f7de9463b62";
      writeFileSync(
        path.join(tmpDir, oid),
        JSON.stringify({
          account_type: "AAD",
          authority: `https://login.microsoftonline.com/${tid}`,
          home_account_id: `${oid}.${tid}`,
          realm: tid,
          additional_properties: JSON.stringify({
            tid,
            wam_account_ids: {
              "0ec893e0-5785-4de6-99da-4ed124e5296c": "vACZYlEDKrpNQ4EoECt5xm3YQwURaBSrTc0PsW6tIcY",
            },
          }),
        }),
        "utf8",
      );
      const expiredJwt = `hdr.${Buffer.from(
        JSON.stringify({
          exp: 1000,
          oid,
          tid,
          azp: "0ec893e0-5785-4de6-99da-4ed124e5296c",
          aud: "42c8f7bd-c7a8-4ba9-bc1c-91edfb716247",
        }),
      ).toString("base64url")}.sig`;
      const candidates = await collectWamCandidates(expiredJwt, tmpDir);
      expect(candidates.map((c) => c.accountId)).toEqual([
        `u:${oid}.${tid}`,
        "vACZYlEDKrpNQ4EoECt5xm3YQwURaBSrTc0PsW6tIcY",
      ]);
      expect(candidates[0]).toMatchObject({
        authority: `https://login.microsoftonline.com/${tid}`,
        clientId: "0ec893e0-5785-4de6-99da-4ed124e5296c",
        scope: "api://42c8f7bd-c7a8-4ba9-bc1c-91edfb716247/.default",
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refreshes expired authorization via WAM and persists DPAPI ciphertext to data.db", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "wam-db-test-"));
    try {
      const dbPath = path.join(tmpDir, "data.db");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE model_providers (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          settings_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO model_providers (id, type, settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        "undocked-anthropic",
        "anthropic",
        JSON.stringify(settings),
        "2026-04-08T00:00:00.000Z",
        "2026-04-08T00:00:00.000Z",
      );
      db.close();

      const freshJwt = token(2000);
      const provider = await refreshAppManagedAuthorization(dbPath, settings, {
        recover: async () => JSON.stringify(`Bearer ${token(1000)}`),
        protect: async (plain) => `v1.dpapi.${Buffer.from(plain).toString("base64")}`,
        acquireToken: async () => freshJwt,
        oneAuthAccountsDir: tmpDir,
        now: 1000_000,
      });
      expect(provider.getToken()).toBe(freshJwt);

      const checkDb = new DatabaseSync(dbPath, { readOnly: true });
      const row = checkDb.prepare("SELECT settings_json FROM model_providers WHERE id = 'undocked-anthropic'").get() as {
        settings_json: string;
      };
      checkDb.close();
      const savedSettings = JSON.parse(row.settings_json);
      expect(savedSettings.authorizationProtected).toBe(
        `v1.dpapi.${Buffer.from(JSON.stringify(`Bearer ${freshJwt}`)).toString("base64")}`,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("classifies transient WAM timeouts and network errors separately from expired sign-in", () => {
    expect(classifyWamFailure({ killed: true, signal: "SIGTERM", message: "Command timed out" }).code)
      .toBe("m365_auth_transient_error");
    expect(classifyWamFailure({ stderr: "WAM_FAIL:ProviderError:0xcaa70007" }).code)
      .toBe("m365_auth_transient_error");
    expect(classifyWamFailure({ stderr: "WAM_FAIL:UserInteractionRequired:0" }).code)
      .toBe("m365_authorization_expired");
    expect(classifyWamFailure({ stderr: "WAM_FAIL:NoAccount:0" }).code)
      .toBe("m365_authorization_expired");

    invalidateAppManagedCache();
    expect(getAppManagedAuthStatus()).toMatchObject({ cached: false, expiresInSeconds: null });
  });

  it("gives each concurrent singleflight refresh caller an independent provider handle so disposing one does not zero another", async () => {
    let calls = 0;
    const refreshMock = vi.fn(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      let t = token(3000);
      return { headers, getToken: () => t, dispose: () => { t = ""; } };
    });

    const [p1, p2] = await Promise.all([
      _startSingleflightRefreshForTest("ignored.db", settings, refreshMock as any),
      _startSingleflightRefreshForTest("ignored.db", settings, refreshMock as any),
    ]);
    expect(calls).toBe(1);
    p1.dispose();
    expect(p1.getToken()).toBe("");
    expect(p2.getToken()).toBe(token(3000));
    expect(p2.fromCache).toBe(false);
    p2.dispose();
  });

  it("passes the raw IAsyncOperation from GetTokenSilentlyAsync to Await without casting it to WebTokenRequestResult", () => {
    expect(_WAM_POWERSHELL_SCRIPT_FOR_TEST).toContain(
      "Await ([Windows.Security.Authentication.Web.Core.WebAuthenticationCoreManager]::GetTokenSilentlyAsync($req, $acct)) ([Windows.Security.Authentication.Web.Core.WebTokenRequestResult])",
    );
    expect(_WAM_POWERSHELL_SCRIPT_FOR_TEST).not.toContain(
      "[Windows.Security.Authentication.Web.Core.WebTokenRequestResult] ([Windows.Security.Authentication.Web.Core.WebAuthenticationCoreManager]::GetTokenSilentlyAsync",
    );
  });
});
