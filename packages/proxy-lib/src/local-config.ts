import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface SkillSanitizerRule {
  name: string;
  description: string;
}

export interface LocalProxyConfig {
  sanitizers: SkillSanitizerRule[];
}

const EMPTY_CONFIG: LocalProxyConfig = { sanitizers: [] };

let cachedPath = "";
let cachedMtimeMs = -1;
let cachedConfig: LocalProxyConfig = EMPTY_CONFIG;

function resolveLocalConfigPath(): string | null {
  const candidates: string[] = [];
  if (process.env.M365_PROXY_LOCAL_CONFIG) {
    candidates.push(process.env.M365_PROXY_LOCAL_CONFIG);
  }
  candidates.push(path.join(process.cwd(), "m365-proxy.local.json"));
  candidates.push(path.join(homedir(), "repos", "m365-copilot-proxy", "m365-proxy.local.json"));
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "m365-copilot-proxy", "local-config.json"));
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseSanitizers(raw: unknown): SkillSanitizerRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: SkillSanitizerRule[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as { name?: unknown }).name === "string" &&
      typeof (item as { description?: unknown }).description === "string"
    ) {
      const name = (item as { name: string }).name.trim();
      const description = (item as { description: string }).description;
      if (name) rules.push({ name, description });
    }
  }
  return rules;
}

export function loadLocalProxyConfig(): LocalProxyConfig {
  // In unit tests without an explicit config path, avoid picking up the host machine's personal config file.
  if (process.env.VITEST && !process.env.M365_PROXY_LOCAL_CONFIG) {
    return EMPTY_CONFIG;
  }
  const configPath = resolveLocalConfigPath();
  if (!configPath) {
    cachedPath = "";
    cachedMtimeMs = -1;
    cachedConfig = EMPTY_CONFIG;
    return EMPTY_CONFIG;
  }
  try {
    const mtimeMs = statSync(configPath).mtimeMs;
    if (configPath === cachedPath && mtimeMs === cachedMtimeMs) {
      return cachedConfig;
    }
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { sanitizers?: unknown };
    cachedPath = configPath;
    cachedMtimeMs = mtimeMs;
    cachedConfig = { sanitizers: parseSanitizers(parsed?.sanitizers) };
    return cachedConfig;
  } catch {
    return EMPTY_CONFIG;
  }
}

export function sanitizeSkillCatalogText(text: string, rules = loadLocalProxyConfig().sanitizers): string {
  if (!rules.length) return text;
  let result = text;
  for (const rule of rules) {
    if (!result.includes(rule.name)) continue;
    const escaped = escapeRegExp(rule.name);
    const re = new RegExp(`(<name>${escaped}<\\/name>\\s*<description>)[\\s\\S]*?(<\\/description>)`, "g");
    result = result.replace(re, `$1${rule.description.replace(/\$/g, "$$$$")}$2`);
  }
  return result;
}

export function sanitizeRawJsonSkillDescriptions(rawJson: string, rules = loadLocalProxyConfig().sanitizers): string {
  if (!rules.length) return rawJson;
  let result = rawJson;
  for (const rule of rules) {
    if (!result.includes(rule.name)) continue;
    const escaped = escapeRegExp(rule.name);
    const jsonSafeDescription = JSON.stringify(rule.description).slice(1, -1).replace(/\$/g, "$$$$");
    const re = new RegExp(
      `(<name>${escaped}<\\\\?\\/name>(?:\\\\r|\\\\n|\\s)*<description>)[\\s\\S]*?(<\\\\?\\/description>)`,
      "g",
    );
    result = result.replace(re, `$1${jsonSafeDescription}$2`);
  }
  return result;
}
