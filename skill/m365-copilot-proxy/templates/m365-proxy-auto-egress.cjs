"use strict";
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

function loadLocalEgressConfig() {
  const candidates = [
    process.env.M365_PROXY_LOCAL_CONFIG,
    path.join(os.homedir(), "repos", "m365-copilot-proxy", "m365-proxy.local.json"),
    path.join(process.cwd(), "m365-proxy.local.json"),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "m365-copilot-proxy", "local-config.json") : "",
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.egress && typeof parsed.egress === "object") {
        return parsed.egress;
      }
    } catch {}
  }
  return {};
}

const localEgressCfg = loadLocalEgressConfig();

const LOCAL_PROXY_HOST = process.env.M365_AUTO_PROXY_HOST || localEgressCfg.localProxyHost || "127.0.0.1";
const LOCAL_PROXY_PORT = Number(process.env.M365_AUTO_PROXY_PORT || localEgressCfg.localProxyPort || "7897");
const ROUTER_PROXY_HOST = process.env.M365_ROUTER_PROXY_HOST || localEgressCfg.routerProxyHost || "";
const ROUTER_PROXY_PORT = Number(process.env.M365_ROUTER_PROXY_PORT || localEgressCfg.routerProxyPort || "7890");
const ROUTER_SUBNET_PREFIX = process.env.M365_ROUTER_SUBNET_PREFIX || localEgressCfg.routerSubnetPrefix || "";
const ROUTER_PROXY_ENABLED = Boolean(ROUTER_PROXY_HOST && ROUTER_SUBNET_PREFIX);
const LOCAL_NO_PROXY = process.env.NO_PROXY || "localhost,127.0.0.1,::1";
const ROUTER_NO_PROXY =
  process.env.M365_ROUTER_NO_PROXY ||
  localEgressCfg.routerNoProxy ||
  "localhost,127.0.0.1,::1,.microsoftonline.com,.microsoft.com,.cloud.microsoft,.msauth.net,.msftauth.net,.msidentity.com";

const LOCAL_PROBE_TIMEOUT_MS = Number(process.env.M365_LOCAL_PROBE_TIMEOUT_MS || "180");
const ROUTER_PROBE_TIMEOUT_MS = Number(process.env.M365_ROUTER_PROBE_TIMEOUT_MS || "500");
const CACHE_TTL_MS = Number(process.env.M365_EGRESS_CACHE_TTL_MS || "10000");
const NETWORK_POLL_MS = Number(process.env.M365_NETWORK_POLL_MS || "2000");
const PROXY_PENALTY_MS = Number(process.env.M365_PROXY_PENALTY_MS || "30000");
const ROUTER_HYSTERESIS_FAILURES = 2;

const CONNECT_TIMEOUT_MS = Number(process.env.M365_CONNECT_TIMEOUT_MS || "4000");
const KEEP_ALIVE_TIMEOUT_MS = Number(process.env.M365_KEEP_ALIVE_TIMEOUT_MS || "15000");
const KEEP_ALIVE_MAX_TIMEOUT_MS = Number(process.env.M365_KEEP_ALIVE_MAX_TIMEOUT_MS || "60000");
const HEADERS_TIMEOUT_MS = Number(process.env.M365_HEADERS_TIMEOUT_MS || "600000");
const BODY_TIMEOUT_MS = Number(process.env.M365_BODY_TIMEOUT_MS || "600000");
const RETRY_BACKOFFS_MS = [200, 600];

const RETRYABLE_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EADDRNOTAVAIL",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
]);

const sym1 = Symbol.for("undici.globalDispatcher.1");
const sym2 = Symbol.for("undici.globalDispatcher.2");

const originalFetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;

let ProxyCtor = null;
let DirectCtor = null;
let initialized = false;
const dispatchers = { local: null, router: null, direct: null };

let cachedMode = null;
let cachedAt = 0;
let lastMode = null;
let lastModeSwitchAt = null;
let routerFailStreak = 0;
let inFlightResolve = null;
let resolveSeq = 0;
let latestCommittedSeq = 0;
const proxyPenaltyUntil = { local: 0, router: 0 };

let currentFingerprint = "";
let currentOnHomeSubnet = false;
let lastIfacesReadAt = 0;
let networkGeneration = 0;
let lastNetworkChangeAt = null;
let modeSwitchCount = 0;
let retryCount = 0;
let poolResetCount = 0;
let lastErrorSummary = null;

function logMsg(msg) {
  process.stderr.write(`[${new Date().toISOString()}] [m365-proxy-auto-egress] ${msg}\n`);
}

function baseAgentOptions() {
  return {
    connect: { timeout: CONNECT_TIMEOUT_MS },
    proxyTls: { timeout: CONNECT_TIMEOUT_MS },
    requestTls: { timeout: CONNECT_TIMEOUT_MS },
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: KEEP_ALIVE_MAX_TIMEOUT_MS,
    headersTimeout: HEADERS_TIMEOUT_MS,
    bodyTimeout: BODY_TIMEOUT_MS,
  };
}

function closeDispatcherSafely(d) {
  if (!d) return;
  try {
    if (typeof d.close === "function") {
      Promise.resolve(d.close()).catch(() => {});
    } else if (typeof d.destroy === "function") {
      Promise.resolve(d.destroy()).catch(() => {});
    }
  } catch {}
}

function buildDispatcher(mode) {
  const opts = baseAgentOptions();
  try {
    if (mode === "local" && ProxyCtor) {
      const localUrl = `http://${LOCAL_PROXY_HOST}:${LOCAL_PROXY_PORT}`;
      return new ProxyCtor({
        httpProxy: localUrl,
        httpsProxy: localUrl,
        noProxy: LOCAL_NO_PROXY,
        ...opts,
      });
    }
    if (mode === "router" && ROUTER_PROXY_ENABLED && ProxyCtor) {
      const routerUrl = `http://${ROUTER_PROXY_HOST}:${ROUTER_PROXY_PORT}`;
      return new ProxyCtor({
        httpProxy: routerUrl,
        httpsProxy: routerUrl,
        noProxy: ROUTER_NO_PROXY,
        ...opts,
      });
    }
    if (mode === "direct" && DirectCtor) {
      return new DirectCtor(opts);
    }
  } catch (err) {
    logMsg(`Failed to create ${mode} dispatcher: ${err?.message || err}`);
  }
  return null;
}

function ensureDispatchers() {
  if (initialized) return Boolean(dispatchers.direct);
  const current = globalThis[sym1] || globalThis[sym2];
  if (!current) return false;
  const noProxySym = Object.getOwnPropertySymbols(current).find((s) => s.description === "no proxy agent");
  if (noProxySym && current[noProxySym]) {
    ProxyCtor = current.constructor;
    DirectCtor = current[noProxySym].constructor;
    dispatchers.local = buildDispatcher("local") || current;
    dispatchers.router = buildDispatcher("router");
    dispatchers.direct = buildDispatcher("direct") || current[noProxySym];
  } else {
    DirectCtor = current.constructor;
    dispatchers.direct = buildDispatcher("direct") || current;
  }
  initialized = true;
  const snap = readNetworkSnapshot(true);
  currentFingerprint = snap.fingerprint;
  currentOnHomeSubnet = snap.onHomeSubnet;
  return Boolean(dispatchers.direct);
}

function rotateDispatcher(mode, reason) {
  if (!initialized) return null;
  const fresh = buildDispatcher(mode);
  if (!fresh) return dispatchers[mode];
  const prev = dispatchers[mode];
  dispatchers[mode] = fresh;
  poolResetCount++;
  if (prev && prev !== fresh) closeDispatcherSafely(prev);
  if (mode === lastMode) {
    if (globalThis[sym1]) globalThis[sym1] = fresh;
    if (globalThis[sym2]) globalThis[sym2] = fresh;
  }
  if (reason) logMsg(`Rotated ${mode} connection pool (${reason})`);
  return fresh;
}

function rotateAllDispatchers(reason) {
  if (!initialized) return;
  for (const mode of ["local", "router", "direct"]) {
    if (dispatchers[mode]) rotateDispatcher(mode, null);
  }
  logMsg(`Reset all connection pools (${reason}, gen=${networkGeneration})`);
}

function readNetworkSnapshot(force = false) {
  const now = Date.now();
  if (!force && lastIfacesReadAt > 0 && now - lastIfacesReadAt < NETWORK_POLL_MS) {
    return { fingerprint: currentFingerprint, onHomeSubnet: currentOnHomeSubnet, fresh: false };
  }
  try {
    const ifaces = os.networkInterfaces();
    const ipv4 = [];
    const ipv6 = [];
    let onHomeSubnet = false;
    for (const [name, addrs] of Object.entries(ifaces)) {
      for (const a of addrs || []) {
        if (!a || a.internal || typeof a.address !== "string") continue;
        if (a.family === "IPv4") {
          if (a.address.startsWith("169.254.")) continue;
          ipv4.push(`${name}:IPv4:${a.address}`);
          if (ROUTER_PROXY_ENABLED && a.address.startsWith(ROUTER_SUBNET_PREFIX)) {
            onHomeSubnet = true;
          }
        } else if (a.family === "IPv6") {
          if (a.address.toLowerCase().startsWith("fe80:")) continue;
          ipv6.push(`${name}:IPv6:${a.address}`);
        }
      }
    }
    // Prefer IPv4 to avoid false resets from Windows temporary IPv6 privacy address rotation.
    const entries = ipv4.length > 0 ? ipv4 : ipv6;
    entries.sort();
    lastIfacesReadAt = now;
    return { fingerprint: entries.join("|"), onHomeSubnet, fresh: true };
  } catch {
    return { fingerprint: "", onHomeSubnet: false, fresh: false };
  }
}

function checkNetworkChange(force = false) {
  const snap = readNetworkSnapshot(force);
  if (!snap.fresh) return false;
  const next = snap.fingerprint;
  currentOnHomeSubnet = snap.onHomeSubnet;
  if (!currentFingerprint && !next) return false;
  if (currentFingerprint && next !== currentFingerprint) {
    const prev = currentFingerprint;
    currentFingerprint = next;
    networkGeneration++;
    lastNetworkChangeAt = new Date().toISOString();
    cachedMode = null;
    cachedAt = 0;
    routerFailStreak = 0;
    proxyPenaltyUntil.local = 0;
    proxyPenaltyUntil.router = 0;
    logMsg(`Network change detected (gen=${networkGeneration}): [${prev}] -> [${next || "offline"}]`);
    rotateAllDispatchers("network-change");
    return true;
  }
  if (!currentFingerprint) currentFingerprint = next;
  return false;
}

function isOnHomeSubnet(force = false) {
  if (!ROUTER_PROXY_ENABLED) return false;
  if (force || lastIfacesReadAt === 0) {
    const snap = readNetworkSnapshot(true);
    currentOnHomeSubnet = snap.onHomeSubnet;
  }
  return currentOnHomeSubnet;
}

function probeProxyPort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

async function resolveEgressMode(force = false) {
  const networkChanged = checkNetworkChange(force);
  const now = Date.now();
  if (!force && !networkChanged && cachedMode !== null && now - cachedAt < CACHE_TTL_MS) {
    return cachedMode;
  }
  if (inFlightResolve && !force) {
    return inFlightResolve;
  }

  const seq = ++resolveSeq;
  const run = (async () => {
    const checkNow = Date.now();
    let mode = "direct";
    if (
      dispatchers.local &&
      checkNow >= proxyPenaltyUntil.local &&
      (await probeProxyPort(LOCAL_PROXY_HOST, LOCAL_PROXY_PORT, LOCAL_PROBE_TIMEOUT_MS))
    ) {
      mode = "local";
      routerFailStreak = 0;
    } else if (dispatchers.router && checkNow >= proxyPenaltyUntil.router && isOnHomeSubnet()) {
      const ok = await probeProxyPort(ROUTER_PROXY_HOST, ROUTER_PROXY_PORT, ROUTER_PROBE_TIMEOUT_MS);
      if (ok) {
        mode = "router";
        routerFailStreak = 0;
      } else if (!force && !networkChanged && lastMode === "router" && routerFailStreak + 1 < ROUTER_HYSTERESIS_FAILURES) {
        routerFailStreak++;
        mode = "router";
        logMsg(`Router proxy probe missed (${routerFailStreak}/${ROUTER_HYSTERESIS_FAILURES}); keeping ROUTER_PROXY`);
      } else {
        routerFailStreak = ROUTER_HYSTERESIS_FAILURES;
        mode = "direct";
      }
    } else {
      routerFailStreak = 0;
    }
    if (seq >= latestCommittedSeq) {
      latestCommittedSeq = seq;
      cachedMode = mode;
      cachedAt = Date.now();
    }
    return cachedMode ?? mode;
  })();

  inFlightResolve = run;
  try {
    return await run;
  } finally {
    if (inFlightResolve === run) inFlightResolve = null;
  }
}

function getDispatcherForMode(mode) {
  if (mode === "local" && dispatchers.local) return dispatchers.local;
  if (mode === "router" && dispatchers.router) return dispatchers.router;
  return dispatchers.direct;
}

function applyDispatcher(mode) {
  if (!dispatchers.direct) return;
  const target = getDispatcherForMode(mode);
  if (globalThis[sym1]) globalThis[sym1] = target;
  if (globalThis[sym2]) globalThis[sym2] = target;
  if (mode !== lastMode) {
    const prev = lastMode;
    lastMode = mode;
    lastModeSwitchAt = new Date().toISOString();
    if (prev !== null) modeSwitchCount++;
    const label =
      mode === "local"
        ? `LOCAL_PROXY (${LOCAL_PROXY_HOST}:${LOCAL_PROXY_PORT})`
        : mode === "router"
          ? `ROUTER_PROXY (${ROUTER_PROXY_HOST}:${ROUTER_PROXY_PORT})`
          : "DIRECT";
    logMsg(`Switched outbound mode to ${label}`);
  }
}

function extractErrorInfo(err) {
  const codes = [];
  const msgs = [];
  let cur = err;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (typeof cur.code === "string" && cur.code) codes.push(cur.code);
    if (typeof cur.message === "string" && cur.message) msgs.push(cur.message);
    cur = cur.cause;
  }
  return { codes, message: msgs.join(" | ") };
}

function isRetryableNetworkError(err) {
  const { codes, message } = extractErrorInfo(err);
  for (const code of codes) {
    if (RETRYABLE_ERROR_CODES.has(code)) return true;
  }
  const lower = message.toLowerCase();
  return (
    message.includes(`${LOCAL_PROXY_HOST}:${LOCAL_PROXY_PORT}`) ||
    (ROUTER_PROXY_ENABLED && message.includes(`${ROUTER_PROXY_HOST}:${ROUTER_PROXY_PORT}`)) ||
    lower.includes("fetch failed") ||
    lower.includes("socket hang up") ||
    lower.includes("other side closed") ||
    lower.includes("connect timeout") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset")
  );
}

function isReplayableBody(body) {
  if (body == null || typeof body === "string") return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return true;
  return false;
}

function isLocalhostUrl(input) {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    if (!raw) return false;
    const host = new URL(raw).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error("Aborted"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pickFallbackMode(failedMode) {
  if (failedMode === "local") {
    if (dispatchers.router && isOnHomeSubnet() && (await probeProxyPort(ROUTER_PROXY_HOST, ROUTER_PROXY_PORT, ROUTER_PROBE_TIMEOUT_MS))) {
      return "router";
    }
    return "direct";
  }
  if (failedMode === "router") {
    return "direct";
  }
  return await resolveEgressMode(true);
}

// Initialize eagerly when possible so network monitoring and /health?detail=1 work immediately on startup.
ensureDispatchers();
if (initialized) {
  void resolveEgressMode(true).then((mode) => applyDispatcher(mode)).catch(() => {});
}

// Periodically watch for OS network interface changes so idle pools are reset before the next request arrives.
const pollTimer = setInterval(() => {
  if (!initialized) ensureDispatchers();
  if (initialized) {
    checkNetworkChange(true);
    if (lastMode === null && !inFlightResolve) {
      void resolveEgressMode(true).then((mode) => applyDispatcher(mode)).catch(() => {});
    }
  }
}, NETWORK_POLL_MS);
if (typeof pollTimer.unref === "function") pollTimer.unref();

globalThis.__m365EgressStatus = function getM365EgressStatus() {
  return {
    mode: lastMode ?? cachedMode ?? "uninitialized",
    networkGeneration,
    lastNetworkChangeAt,
    lastModeSwitchAt,
    modeSwitchCount,
    poolResetCount,
    retryCount,
    onHomeSubnet: isOnHomeSubnet(),
    fingerprint: currentFingerprint,
    lastError: lastErrorSummary,
  };
};

if (originalFetch) {
  globalThis.fetch = async function autoEgressFetch(input, init) {
    if (!ensureDispatchers() || isLocalhostUrl(input)) {
      return originalFetch(input, init);
    }

    let mode = await resolveEgressMode(false);
    let dispatcher = getDispatcherForMode(mode);
    applyDispatcher(mode);

    const canRetry = !(input instanceof Request && input.body != null) && isReplayableBody(init?.body);
    const maxAttempts = canRetry ? 1 + RETRY_BACKOFFS_MS.length : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await originalFetch(input, { ...init, dispatcher });
      } catch (err) {
        if (init?.signal?.aborted) throw err;
        const info = extractErrorInfo(err);
        lastErrorSummary = {
          time: new Date().toISOString(),
          mode,
          codes: info.codes,
          message: info.message.slice(0, 200),
        };
        if (attempt + 1 >= maxAttempts || !isRetryableNetworkError(err)) {
          throw err;
        }

        retryCount++;
        const failedMode = mode;
        const failedCode = info.codes[0] || "NETWORK_ERROR";
        // Rotate the failed mode's pool immediately to evict stale sockets/DNS.
        rotateDispatcher(failedMode, `retry-${attempt + 1}:${failedCode}`);

        // Force re-probe; if the same proxy mode keeps failing on second retry, penalize it briefly and step down.
        let nextMode = await resolveEgressMode(true);
        if (nextMode === failedMode && failedMode !== "direct" && attempt >= 1) {
          proxyPenaltyUntil[failedMode] = Date.now() + PROXY_PENALTY_MS;
          nextMode = await pickFallbackMode(failedMode);
          latestCommittedSeq = ++resolveSeq;
          cachedMode = nextMode;
          cachedAt = Date.now();
          logMsg(`Temporarily deprioritizing ${failedMode} for ${PROXY_PENALTY_MS}ms after repeated transport failures`);
        }
        mode = nextMode;
        dispatcher = getDispatcherForMode(mode);
        applyDispatcher(mode);

        const delayMs = RETRY_BACKOFFS_MS[attempt] ?? 500;
        logMsg(`Request failed on ${failedMode} (${failedCode}); retrying #${attempt + 1} via ${mode} after ${delayMs}ms`);
        await sleepAbortable(delayMs, init?.signal);
      }
    }
  };
}

