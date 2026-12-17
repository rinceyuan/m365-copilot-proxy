import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const CONFIG_DIR = join(homedir(), ".config", "opencode-m365");

/** log.ts reads the env once, at load, like the proxy does at startup. */
async function load(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.resetModules();
  return import("./log.js");
}

describe("debug log and frame dump paths", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("default to debug.log and frames/ in the config dir", async () => {
    const m = await load({ M365_LOG_FILE: undefined, M365_FRAME_DIR: undefined });
    expect(m.LOG_PATH).toBe(join(CONFIG_DIR, "debug.log"));
    expect(m.FRAME_DIR).toBe(join(CONFIG_DIR, "frames"));
  });

  it("take M365_LOG_FILE and M365_FRAME_DIR relative to the config dir", async () => {
    const m = await load({ M365_LOG_FILE: "my/log.log", M365_FRAME_DIR: "my/frames" });
    expect(m.LOG_PATH).toBe(join(CONFIG_DIR, "my", "log.log"));
    expect(m.FRAME_DIR).toBe(join(CONFIG_DIR, "my", "frames"));
  });

  it("take an absolute path as is, and an empty one as unset", async () => {
    const m = await load({ M365_LOG_FILE: "/tmp/x/a.log", M365_FRAME_DIR: "" });
    expect(m.LOG_PATH).toBe("/tmp/x/a.log");
    expect(m.FRAME_DIR).toBe(join(CONFIG_DIR, "frames"));
  });

  it("rotates the debug log file when it exceeds M365_LOG_MAX_BYTES", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m365-log-rotate-"));
    try {
      const logFile = join(dir, "diag.log");
      writeFileSync(logFile, "x".repeat(200));
      const m = await load({ M365_LOG_FILE: logFile, M365_DEBUG: "1", M365_LOG_MAX_BYTES: "100" });
      m.createLogger("test").info("after-rotate");
      expect(existsSync(`${logFile}.previous`)).toBe(true);
      expect(readFileSync(`${logFile}.previous`, "utf8")).toBe("x".repeat(200));
      expect(readFileSync(logFile, "utf8")).toContain("after-rotate");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
