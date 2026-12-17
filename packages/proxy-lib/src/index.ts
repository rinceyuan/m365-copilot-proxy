import { type ModelSessionOptions, getAvailableModels } from "@m365-copilot/core";
import { ChatCompletionRequest } from "./schemas.js";
import { SessionPool, handleChatCompletion } from "./handler.js";
import { ResponsesRequest, handleResponses } from "./responses.js";
import { getProxyBackend, getLlmApiAuthMode, handleLlmApiRequest, handleSelectedLlmApiRequest } from "./llmapi.js";
import { getAppManagedAuthStatus } from "./llmapi-app-managed.js";

export { SessionPool, handleChatCompletion } from "./handler.js";
export { ResponsesRequest, handleResponses } from "./responses.js";
export { getProxyBackend, getLlmApiAuthMode, handleLlmApiRequest, handleSelectedLlmApiRequest, type LlmApiOptions } from "./llmapi.js";
export { getAppManagedAuthStatus, invalidateAppManagedCache } from "./llmapi-app-managed.js";
export { ChatCompletionRequest, ChatMessage, ToolCall, ToolDefinition } from "./schemas.js";

// Re-export tool utilities from core
export {
  formatMessages,
  formatToolDefinitions,
  parseToolCalls,
  getMessageContent,
  type Message,
  type ToolDef,
  type ToolChoice,
  type ParsedToolCall,
  type ParseResult,
} from "@m365-copilot/core";

// --- Shared response payloads (reused by the Nitro routes in @m365-copilot/proxy) ---

/** Static body for `GET /health`. */
export const HEALTH_PAYLOAD = { status: "ok" } as const;

const startedAtMs = Date.now();

/** Build `GET /health` payload; when `detailed` is true, include egress and auth cache status without secrets. */
export function buildHealthPayload(detailed = false) {
  if (!detailed) return HEALTH_PAYLOAD;
  const egressFn = (globalThis as { __m365EgressStatus?: () => Record<string, unknown> }).__m365EgressStatus;
  return {
    status: "ok" as const,
    uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
    egress: typeof egressFn === "function" ? egressFn() : null,
    auth: getAppManagedAuthStatus(),
  };
}

// Window/output hints surfaced to harnesses on /v1/models so they can size
// context packing and output expectations. These are ADVERTISED hints only — M365
// enforces its own limits server-side; the number here just stops harnesses from
// pre-truncating our prompts/output. Empirically (docs/hypotheses.md F9) M365 accepts
// ≥500k tokens of input (retrieval-backed); the old ~3k output hint made harnesses
// cap generation far below what a coding turn needs. Advertise a roomy 1M window +
// 1M output (in line with modern large-context models) so nothing client-side clips.
// Override via env.
const CONTEXT_WINDOW_TOKENS = Number(process.env.M365_CONTEXT_WINDOW) || 1_000_000;
const MAX_OUTPUT_TOKENS = Number(process.env.M365_MAX_OUTPUT_TOKENS) || 1_000_000;

/** Build the OpenAI-compatible `GET /v1/models` payload. */
export function buildModelsPayload(codexClient = false) {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: "list",
    data: getAvailableModels().map((id) => ({
      id,
      object: "model",
      created,
      owned_by: "microsoft",
      // Non-standard but widely-read by OpenAI-compatible harnesses. Several
      // aliases because clients disagree on the key name. Unknown keys are
      // ignored by strict clients.
      context_window: CONTEXT_WINDOW_TOKENS,
      max_context_length: CONTEXT_WINDOW_TOKENS,
      max_input_tokens: CONTEXT_WINDOW_TOKENS,
      max_output_tokens: MAX_OUTPUT_TOKENS,
    })),
    // Codex catalogs require model-owned instructions. An empty catalog keeps
    // its bundled instructions instead of replacing them with proxy prompts.
    ...(codexClient ? { models: [] } : {}),
  };
}

// --- CORS (permissive, matches the previous Hono `cors()` default) ---

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-M365-Fallback-Model, X-Llm-Api-Version, X-ConversationId, X-ClientCallId, X-ClientScenario, X-ClientType, X-ClientFeature, Anthropic-Version, Anthropic-Beta",
};

function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.headers.set(k, v);
  return res;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A minimal Web fetch handler — the same shape Hono exposed via `app.fetch`. */
export interface FetchApp {
  fetch(req: Request): Promise<Response>;
}

/**
 * Create a framework-free fetch handler that serves an OpenAI-compatible API
 * backed by M365 Copilot. Each distinct conversation automatically gets its own
 * M365 session via the SessionPool.
 *
 * This is the embeddable entry point used by the tests, `proxy-verify`, and the
 * openclaw-plugin. The standalone server is the Nitro app in `@m365-copilot/proxy`,
 * whose routes reuse the same `handleChatCompletion` / `buildModelsPayload` helpers.
 */
export function createApp(sessionOptions: ModelSessionOptions = {}): FetchApp {
  const backend = getProxyBackend();
  if (backend === "llmapi") getLlmApiAuthMode();
  const pool = new SessionPool(sessionOptions);

  async function fetch(req: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(req.url);
    const method = req.method.toUpperCase();

    if (method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    if (pathname.startsWith("/llmapi/")) {
      return withCors(await handleLlmApiRequest(req));
    }

    if (method === "GET" && pathname === "/health") {
      const detailed = searchParams.get("detail") === "1" || searchParams.get("verbose") === "1";
      return withCors(json(200, buildHealthPayload(detailed)));
    }

    if (backend === "llmapi" && pathname.startsWith("/v1/")) {
      return withCors(await handleSelectedLlmApiRequest(req));
    }

    if (method === "GET" && pathname === "/v1/models") {
      return withCors(json(200, buildModelsPayload(searchParams.has("client_version"))));
    }

    if (method === "POST" && pathname === "/v1/chat/completions") {
      let body: ReturnType<typeof ChatCompletionRequest.parse>;
      try {
        body = ChatCompletionRequest.parse(await req.json());
      } catch (err: any) {
        return withCors(
          json(400, { error: { message: err.message, type: "invalid_request_error" } }),
        );
      }
      // req.signal aborts when the client disconnects → cancels the M365 turn.
      return withCors(await handleChatCompletion(body, pool, {
        signal: req.signal,
        fallbackModel: req.headers.get("X-M365-Fallback-Model") ?? undefined,
      }));
    }

    if (method === "POST" && pathname === "/v1/responses") {
      let body: ReturnType<typeof ResponsesRequest.parse>;
      try {
        body = ResponsesRequest.parse(await req.json());
      } catch (err: any) {
        return withCors(json(400, { error: { message: err.message, type: "invalid_request_error" } }));
      }
      return withCors(await handleResponses(body, pool, { signal: req.signal }));
    }

    return withCors(
      json(404, { error: { message: "Not found", type: "invalid_request_error" } }),
    );
  }

  return { fetch };
}
