import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadLocalProxyConfig,
  sanitizeRawJsonSkillDescriptions,
  sanitizeSkillCatalogText,
} from "./local-config.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("local proxy config", () => {
  it("returns empty sanitizers when no local config is set", () => {
    vi.stubEnv("M365_PROXY_LOCAL_CONFIG", "");
    expect(loadLocalProxyConfig()).toEqual({ sanitizers: [] });
    expect(sanitizeSkillCatalogText("<name>demo</name><description>raw</description>"))
      .toBe("<name>demo</name><description>raw</description>");
  });

  it("loads sanitizers from M365_PROXY_LOCAL_CONFIG and rewrites matching skill descriptions", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "m365-local-cfg-"));
    try {
      const cfgPath = path.join(dir, "m365-proxy.local.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          sanitizers: [
            { name: "demo-skill", description: "Clean summary for demo skill." },
          ],
        }),
        "utf8",
      );
      vi.stubEnv("M365_PROXY_LOCAL_CONFIG", cfgPath);

      const loaded = loadLocalProxyConfig();
      expect(loaded.sanitizers).toEqual([
        { name: "demo-skill", description: "Clean summary for demo skill." },
      ]);

      const text = "<skill>\n  <name>demo-skill</name>\n  <description>Sensitive raw details</description>\n</skill>";
      expect(sanitizeSkillCatalogText(text)).toBe(
        "<skill>\n  <name>demo-skill</name>\n  <description>Clean summary for demo skill.</description>\n</skill>",
      );

      const rawJson = JSON.stringify({ system: text });
      expect(JSON.parse(sanitizeRawJsonSkillDescriptions(rawJson)).system).toBe(
        "<skill>\n  <name>demo-skill</name>\n  <description>Clean summary for demo skill.</description>\n</skill>",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
