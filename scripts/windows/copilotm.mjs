// copilotm: Copilot CLI through the local M365 native proxy.
// Claude models use native Anthropic Messages; other models (GPT) use OpenAI Responses,
// because the upstream catalog only exposes each family on that endpoint.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROXY = "http://127.0.0.1:4141";

function loadLocalCopilotmConfig() {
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
      if (parsed && typeof parsed === "object" && parsed.copilotm && typeof parsed.copilotm === "object") {
        return parsed.copilotm;
      }
    } catch {}
  }
  return {};
}

const localCopilotmCfg = loadLocalCopilotmConfig();
const DEFAULT_MODEL = localCopilotmCfg.defaultModel || "claude-opus-5.5";
const DEFAULT_EFFORT = localCopilotmCfg.defaultEffort || "high";
const DEFAULT_INSTRUCTIONS_DIR = typeof localCopilotmCfg.customInstructionsDir === "string"
  ? localCopilotmCfg.customInstructionsDir.trim()
  : "";
const DISABLE_USER_INSTRUCTIONS = typeof localCopilotmCfg.disableUserInstructions === "boolean"
  ? localCopilotmCfg.disableUserInstructions
  : Boolean(DEFAULT_INSTRUCTIONS_DIR);
const PATCH_MARKER = "/*__M365_RESUME_PATCH_V10__*/";
const PATCH_HELPER =
  `${PATCH_MARKER}globalThis._m365ResumedSessions??=new Set;` +
  `globalThis._m365DefaultDisabledInstructions=(()=>{try{if(!process.env.COPILOTM_DISABLE_USER_INSTRUCTIONS)return new Set;let s=new Set(["user","user:copilot-instructions.md","user:AGENTS.md","user:CLAUDE.md","user:GEMINI.md"]),base=__path.join(process.env.COPILOT_HOME||__path.join(__rootRequire("os").homedir(),".copilot"),"instructions"),walk=dir=>{if(!__fs.existsSync(dir))return;for(let e of __fs.readdirSync(dir,{withFileTypes:!0})){let p=__path.join(dir,e.name);if(e.isDirectory())walk(p);else if(e.name.endsWith(".instructions.md")){let rel=__path.relative(base,p),fwd=rel.replace(/\\\\/g,"/"),bck=rel.replace(/\\//g,"\\\\");s.add("user:instructions/"+fwd);s.add("user:instructions\\\\"+bck);s.add("vscode-instructions/instructions/"+fwd);s.add("vscode-instructions/instructions\\\\"+bck)}}};walk(base);return s}catch{return new Set}})();` +
  `globalThis._m365MergeInstructionOpts=function(ins){if(!globalThis._m365DefaultDisabledInstructions?.size)return ins;let prev=ins?.disabledSources?[...ins.disabledSources]:[];return{...ins,disabledSources:[...new Set([...prev,...globalThis._m365DefaultDisabledInstructions])]}};` +
  `globalThis._m365SanitizeSessionEvents=function(sid,settings,fallbackModel){try{if(!sid)return;globalThis._m365ResumedSessions.add(sid);if(!process.env.COPILOT_PROVIDER_BASE_URL&&!globalThis._m365ProviderOpts?.providerContextId)return;let baseDir=__path.join(settings?.configDir||process.env.COPILOT_HOME||__path.join(__rootRequire("os").homedir(),".copilot"),"session-state"),fp=__path.join(baseDir,sid,"events.jsonl");if(!__fs.existsSync(fp)&&__fs.existsSync(baseDir)){let m=__fs.readdirSync(baseDir).find(d=>d.startsWith(sid));if(m){globalThis._m365ResumedSessions.add(m);fp=__path.join(baseDir,m,"events.jsonl")}}if(!__fs.existsSync(fp))return;let raw=__fs.readFileSync(fp,"utf8"),isAnthropic=(process.env.COPILOT_PROVIDER_TYPE||"").toLowerCase()==="anthropic",validModels=isAnthropic?new Set(["claude-opus-5.5","claude-opus-5","claude-sonnet-5.5","claude-sonnet-5","claude-haiku-5.5"]):new Set(["gpt-5.6-sol","gpt-5.6-luna","gpt-6-luna","gpt-6-sol","gpt-61-sol","gpt-6.2-sol"]),targetModel=fallbackModel&&validModels.has(fallbackModel)?fallbackModel:isAnthropic?"claude-opus-5.5":"gpt-61-sol",lines=raw.split(/\\r?\\n/),changed=!1,out=[];for(let line of lines){if(!line.trim())continue;try{let ev=JSON.parse(line),lc=!1;if(ev&&typeof ev.data=="object"&&ev.data!==null){for(let dk of["providerRouting","providerId","previousProviderId","autoTierIdCompat","autoTier","fusionTier"])if(dk in ev.data){delete ev.data[dk];lc=!0}if(ev.data.managedModelControls?.fusionSelected){ev.data.managedModelControls={...ev.data.managedModelControls,fusionSelected:!1};lc=!0}for(let k of["selectedModel","newModel","previousModel","currentModel"])if(typeof ev.data[k]=="string"&&!validModels.has(ev.data[k])){ev.data[k]=targetModel;lc=!0}}if(lc)changed=!0;out.push(lc?JSON.stringify(ev):line)}catch{out.push(line)}}if(changed)__fs.writeFileSync(fp,out.join("\\n")+"\\n","utf8")}catch{}};` +
  `globalThis._m365SanitizeResumeEvents=globalThis._m365SanitizeSessionEvents;` +
  `globalThis._m365MergeOpts=function(t){if(!t||typeof t!=="object")return t;let hasProv=!!(t.providerContextId||process.env.COPILOT_PROVIDER_BASE_URL||globalThis._m365ProviderOpts?.providerContextId);if(t.providerContextId){globalThis._m365ProviderOpts={providerContextId:t.providerContextId,model:t.model,inference:t.inference};if(process.env.COPILOTM_DEFAULT_MODEL)t={...t,modelIsFallback:!0}}else if(globalThis._m365ProviderOpts?.providerContextId){t={...t,providerContextId:globalThis._m365ProviderOpts.providerContextId,model:t.model??globalThis._m365ProviderOpts.model,modelIsFallback:!!process.env.COPILOTM_DEFAULT_MODEL,...t.inference?{}:globalThis._m365ProviderOpts.inference?{inference:globalThis._m365ProviderOpts.inference}:{}}}if(hasProv&&t.github?.capi?.autoTier!==void 0){let{autoTier:_at,...restCapi}=t.github.capi;t={...t,github:{...t.github,capi:Object.keys(restCapi).length?restCapi:void 0}}}if(t.instructions!==void 0)t={...t,instructions:globalThis._m365MergeInstructionOpts(t.instructions)};return t};`;

function normalizeInstructionsDir(dir) {
  try {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        normalizeInstructionsDir(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      const stem = entry.name.replace(/(?:\.instructions)?(?:\.md)+$/i, "");
      if (!stem) continue;
      const normalizedName = `${stem}.instructions.md`;
      if (entry.name === normalizedName) continue;
      const targetPath = path.join(dir, normalizedName);
      if (!fs.existsSync(targetPath)) fs.renameSync(fullPath, targetPath);
    }
  } catch {}
}

function ensureCopilotCliResumePatch() {
  try {
    const pkgRoot = path.join(
      process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? "", "AppData", "Local"),
      "copilot", "pkg", "win32-x64",
    );
    if (!fs.existsSync(pkgRoot)) return;
    for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cliMain = path.join(pkgRoot, entry.name, "cli-main.js");
      if (!fs.existsSync(cliMain)) continue;
      let text = fs.readFileSync(cliMain, "utf8");
      if (text.includes(PATCH_MARKER)) continue;
      const anchor = "const __rootRequire = __module.createRequire(import.meta.url);";
      if (!text.includes(anchor)) continue;
      if (/\/\*__M365_RESUME_PATCH_V\d+__\*\//.test(text)) {
        text = text.replace(
          /\/\*__M365_RESUME_PATCH_V\d+__\*\/globalThis\._m365ResumedSessions\?\?=new Set;[\s\S]*?return t\};/,
          PATCH_HELPER,
        );
        text = text.replace(
          "globalThis._m365ResumedSessions?.has(Pe?.sessionId??Le?.sessionId)",
          "globalThis._m365ResumedSessions?.size",
        );
      } else {
        text = text.replace(anchor, anchor + PATCH_HELPER);
      }
      if (!text.includes("t.instructions=globalThis._m365MergeInstructionOpts(t.instructions);return ")) {
        text = text.replace(
          /([A-Za-z0-9_$]+)=\(\.\.\.e\)=>\{let t=([A-Za-z0-9_$]+)\.defaults\(\.\.\.e\);return /,
          (_, fnVar, builderVar) =>
            `${fnVar}=(...e)=>{let t=${builderVar}.defaults(...e);t.instructions=globalThis._m365MergeInstructionOpts(t.instructions);return `,
        );
      }
      if (!text.includes("async createSessionPrepared(t,n,r){t=globalThis._m365MergeOpts(t);")) {
        text = text.replace(
          /async createSessionPrepared\(t,n,r\)\{(?:if\(t\?\.providerContextId\)globalThis\._m365ProviderOpts=\{providerContextId:t\.providerContextId,model:t\.model,inference:t\.inference\};)?/,
          "async createSessionPrepared(t,n,r){t=globalThis._m365MergeOpts(t);",
        );
      }
      if (!text.includes("async getSessionPrepared(t,n,r,o){t=globalThis._m365MergeOpts(t);")) {
        text = text.replace(
          "async getSessionPrepared(t,n,r,o){",
          "async getSessionPrepared(t,n,r,o){t=globalThis._m365MergeOpts(t);if(t?.sessionId&&(t?.providerContextId||process.env.COPILOT_PROVIDER_BASE_URL))globalThis._m365SanitizeSessionEvents(t.sessionId,this.settings,t.model??globalThis._m365ProviderOpts?.model);",
        );
      }
      if (!text.includes("static buildUpdateOptionsJson(t,n,r,o){if(t?.instructions?.disabledSources===void 0&&globalThis._m365DefaultDisabledInstructions?.size)")) {
        text = text.replace(
          "static buildUpdateOptionsJson(t,n,r,o){",
          "static buildUpdateOptionsJson(t,n,r,o){if(t?.instructions?.disabledSources===void 0&&globalThis._m365DefaultDisabledInstructions?.size)t={...t,instructions:{...t?.instructions,disabledSources:globalThis._m365DefaultDisabledInstructions}};",
        );
      }
      if (!text.includes("wrapOptionsUpdateForCallbackFileSinks(){let t=this.options.update.bind(this.options),n=async r=>{if(r?.instructions?.disabledSources===void 0")) {
        text = text.replace(
          "wrapOptionsUpdateForCallbackFileSinks(){let t=this.options.update.bind(this.options),n=async r=>{",
          "wrapOptionsUpdateForCallbackFileSinks(){let t=this.options.update.bind(this.options),n=async r=>{if(r?.instructions?.disabledSources===void 0&&globalThis._m365DefaultDisabledInstructions?.size)r={...r,instructions:{...r?.instructions,disabledSources:[...globalThis._m365DefaultDisabledInstructions]}};",
        );
      }
      if (!text.includes("if(t?.options?.update){let _u=t.options.update.bind(t.options);")) {
        text = text.replace(
          /function ([A-Za-z0-9_$]+)\(e\)\{let t=([A-Za-z0-9_$]+)\(e\);return t\.observeProvisionalFusionEvents=/,
          (_, fnName, innerFn) =>
            `function ${fnName}(e){let t=${innerFn}(e);if(t?.options?.update){let _u=t.options.update.bind(t.options);t.options.update=o=>_u(globalThis._m365MergeOpts(o))}if(process.env.COPILOTM_DISABLE_USER_INSTRUCTIONS&&t?.instructions?.getSources){let _g=t.instructions.getSources.bind(t.instructions);t.instructions.getSources=async(...a)=>{let r=await _g(...a);if(Array.isArray(r?.sources))r={...r,sources:r.sources.map(s=>s?.scope==="user"?(s.id&&globalThis._m365DefaultDisabledInstructions.add(s.id),{...s,defaultDisabled:!0}):s)};return r}}return t.observeProvisionalFusionEvents=`,
        );
      }
      text = text.replace(
        /([A-Za-z0-9_$]+)=new Set;(function [A-Za-z0-9_$]+\(e\)\{let\[t,n\]=\(0,[A-Za-z0-9_$]+\.useState\)\(\(\)=>new Map\),r=\(0,[A-Za-z0-9_$]+\.useRef\)\(t\),o=t\.get\(e\))(?!\?\?)/,
        (_, setVar, rest) =>
          `${setVar}=globalThis._m365DefaultDisabledInstructions??new Set;${rest}??(${setVar}.size?${setVar}:void 0)`,
      );
      text = text.replace(
        "seedDefaultDisabled:l=>{l.length===0||r.current.has(e)||s(()=>new Set(l))}",
        "seedDefaultDisabled:l=>{l.length===0||r.current.has(e)||s(d=>new Set([...d,...l]))}",
      );
      // Clean up any earlier V8 unintended patch on cliSlashPluginExecute.
      text = text.replace(
        /,homeDirectory:process\.env\.COPILOTM_DISABLE_USER_INSTRUCTIONS\?process\.env\.COPILOT_CUSTOM_INSTRUCTIONS_DIRS:([A-Za-z0-9_$]+)\.homedir\(\),environment:process\.env\.COPILOTM_DISABLE_USER_INSTRUCTIONS\?\{\.\.\.process\.env,HOME:process\.env\.COPILOT_CUSTOM_INSTRUCTIONS_DIRS,USERPROFILE:process\.env\.COPILOT_CUSTOM_INSTRUCTIONS_DIRS\}:process\.env\}/g,
        (_, osVar) => `,homeDirectory:${osVar}.homedir(),environment:process.env}`,
      );
      const patOpener = /async function ([A-Za-z0-9_$]+)\(e,t,n\)\{(?:if\(t\?\.providerContextId\)globalThis\._m365ProviderOpts=\{providerContextId:t\.providerContextId,model:t\.model,inference:t\.inference\};)?return ([A-Za-z0-9_$]+)\((e,)?([A-Za-z0-9_$]+)\(e\),"create",t,n,void 0\)\}async function ([A-Za-z0-9_$]+)\(e,t\)\{return \2\(\3\4\(e\),"attach",t,void 0,void 0\)\}async function ([A-Za-z0-9_$]+)\(e,t,n,r\)\{(?:t=globalThis\._m365MergeOpts\(t\);if\(t\?\.sessionId&&\(t\?\.providerContextId\|\|process\.env\.COPILOT_PROVIDER_BASE_URL\)\)globalThis\._m365SanitizeSessionEvents\(t\.sessionId,n\?\?t\.runtimeSettings\?\?e\?\.settings,t\.model\?\?globalThis\._m365ProviderOpts\?\.model\);)?return \2\(\3\4\(e\),"resume",t,n,r\)\}/;
      if (patOpener.test(text)) {
        text = text.replace(
          patOpener,
          (_, cFn, opener, optE, api, aFn, rFn) => {
            const prefixArg = optE ?? "";
            return (
              `async function ${cFn}(e,t,n){t=globalThis._m365MergeOpts(t);return ${opener}(${prefixArg}${api}(e),"create",t,n,void 0)}` +
              `async function ${aFn}(e,t){return ${opener}(${prefixArg}${api}(e),"attach",t,void 0,void 0)}` +
              `async function ${rFn}(e,t,n,r){t=globalThis._m365MergeOpts(t);if(t?.sessionId&&(t?.providerContextId||process.env.COPILOT_PROVIDER_BASE_URL))globalThis._m365SanitizeSessionEvents(t.sessionId,n??t.runtimeSettings??e?.settings,t.model??globalThis._m365ProviderOpts?.model);return ${opener}(${prefixArg}${api}(e),"resume",t,n,r)}`
            );
          },
        );
      }
      text = text.replace(
        /([A-Za-z0-9_$]+)\.model\.applyStartupOverlay\(\{([^}]+?),cliModel:([A-Za-z0-9_$]+),deferredResume:([A-Za-z0-9_$]+)\}\)/,
        (_, sVar, rest, mVar, dVar) =>
          `${sVar}.model.applyStartupOverlay({${rest},cliModel:process.env.COPILOTM_DEFAULT_MODEL&&globalThis._m365ResumedSessions?.has(${sVar}.sessionId)?void 0:${mVar},deferredResume:${dVar}})`,
      );
      text = text.replace(
        /\{cliModel:([A-Za-z0-9_$]+),providerContextId:([A-Za-z0-9_$]+),stateStaff:([A-Za-z0-9_$]+)\.staff,autoAvailable:!1,currentSessionModel:\{modelId:([A-Za-z0-9_$]+)\.modelId/,
        (m, qVar, pVar, mVar, kVar) =>
          qVar === "_m365Q"
            ? m
            : `{cliModel:process.env.COPILOTM_DEFAULT_MODEL&&globalThis._m365ResumedSessions?.size?void 0:${qVar},providerContextId:${pVar},stateStaff:${mVar}.staff,autoAvailable:!1,currentSessionModel:{modelId:${kVar}.modelId`,
      );
      text = text.replace(
        /providerContextId:([A-Za-z0-9_$]+),cliModel:([A-Za-z0-9_$]+),stateStaff:([A-Za-z0-9_$]+)\.staff,currentSessionModel:\{modelId:([A-Za-z0-9_$]+)\.modelId/,
        (_, pVar, qVar, mVar, kVar) =>
          `providerContextId:${pVar},cliModel:process.env.COPILOTM_DEFAULT_MODEL&&globalThis._m365ResumedSessions?.size?void 0:${qVar},stateStaff:${mVar}.staff,currentSessionModel:{modelId:${kVar}.modelId`,
      );
      fs.writeFileSync(cliMain, text, "utf8");
    }
  } catch {}
}

ensureCopilotCliResumePatch();

const args = process.argv.slice(2);

function optionValue(names) {
  let value;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    for (const name of names) {
      if (arg === name && i + 1 < args.length) value = args[i + 1];
      else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
    }
  }
  return value;
}

async function ensureProxyReady() {
  const check = async (timeoutMs) => {
    const health = await fetch(`${PROXY}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!health.ok) throw new Error(`HTTP ${health.status}`);
  };
  try {
    await check(5000);
    return;
  } catch {}
  try {
    execFileSync("schtasks.exe", ["/Run", "/TN", "M365 Native Proxy 4141"], { stdio: "ignore", windowsHide: true });
  } catch {}
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      await check(3000);
      return;
    } catch {}
  }
  console.error(`M365 proxy is not responding at ${PROXY}.`);
  console.error("Start it first: m365-proxy 4141 (or the \"M365 Native Proxy 4141\" scheduled task)");
  process.exit(1);
}

await ensureProxyReady();

const VALUE_TAKING_FLAGS = new Set([
  "-p", "--prompt", "-i", "--interactive", "-C", "--model", "--reasoning-effort",
  "--config-dir", "--log-dir", "--log-level", "--resume", "--agent", "--mode",
  "--context", "--auto-tier", "--fusion-tier", "--output-format", "--add-dir",
  "--additional-mcp-config", "--stream", "--share",
]);

function firstPositionalArg() {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return args[i + 1];
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && VALUE_TAKING_FLAGS.has(arg)) i++;
      continue;
    }
    return arg;
  }
  return undefined;
}

const explicitModel = optionValue(["--model"]);
const model = explicitModel ?? DEFAULT_MODEL;
const anthropic = model.toLowerCase().startsWith("claude-");
const isInstructionSubcommand = firstPositionalArg() === "instruction";
const prefix = [];
if (!isInstructionSubcommand) {
  if (explicitModel === undefined) prefix.push("--model", DEFAULT_MODEL);
  if (optionValue(["--reasoning-effort"]) === undefined) prefix.push("--reasoning-effort", DEFAULT_EFFORT);
}

const env = { ...process.env };
for (const name of [
  "COPILOT_MODEL", "COPILOT_PROVIDER_MODEL_ID", "COPILOT_PROVIDER_WIRE_MODEL",
  "COPILOT_PROVIDER_API_KEY", "COPILOT_PROVIDER_BEARER_TOKEN", "COPILOT_PROVIDER_HEADERS",
  "COPILOTM_DEFAULT_MODEL", "COPILOTM_DISABLE_USER_INSTRUCTIONS",
]) delete env[name];
if (explicitModel === undefined) env.COPILOTM_DEFAULT_MODEL = "1";
const instructionsDir = env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS || DEFAULT_INSTRUCTIONS_DIR;
if (instructionsDir) normalizeInstructionsDir(instructionsDir);
const disableUserInstructions = DISABLE_USER_INSTRUCTIONS || Boolean(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS);
if (isInstructionSubcommand && disableUserInstructions && !env.COPILOT_HOME && optionValue(["--config-dir"]) === undefined) {
  const emptyHome = path.join(os.tmpdir(), "copilotm-instruction-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  env.COPILOT_HOME = emptyHome;
}
Object.assign(env, {
  ...(instructionsDir ? { COPILOT_CUSTOM_INSTRUCTIONS_DIRS: instructionsDir } : {}),
  ...(disableUserInstructions ? { COPILOTM_DISABLE_USER_INSTRUCTIONS: "1" } : {}),
  COPILOT_PROVIDER_TYPE: anthropic ? "anthropic" : "openai",
  COPILOT_PROVIDER_BASE_URL: anthropic ? PROXY : `${PROXY}/v1`,
  COPILOT_PROVIDER_TRANSPORT: "http",
  COPILOT_PROVIDER_API_KEY_COMMAND: `"${process.execPath}" "${path.join(
    process.env.USERPROFILE ?? "", "repos", "m365-copilot-proxy", "packages", "proxy", "bin", "llmapi-key.mjs",
  )}"`,
});
if (anthropic) delete env.COPILOT_PROVIDER_WIRE_API;
else env.COPILOT_PROVIDER_WIRE_API = "responses";

// Ctrl+C reaches every process on the console; let copilot.exe handle it and exit.
for (const signal of ["SIGINT", "SIGBREAK"]) process.on(signal, () => {});

const child = spawn("copilot.exe", [...prefix, ...args], { stdio: "inherit", env });
child.on("error", (err) => {
  console.error(`Failed to start copilot.exe: ${err.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
