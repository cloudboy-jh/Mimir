// Mimir capture plugin for OpenCode 2.x.
//
// Reports completed steps, heartbeats, and session ends to Mimir. Direct-provider
// exchanges are reconstructed from OpenCode's session messages; OpenRouter
// exchanges remain canonical at the Mimir proxy. Commits are captured by
// `mimir _hook git`, and the mimir_* tools forward to the Worker's MCP endpoint.
//
// Install: `mimir install --harness opencode` writes this file to
// ~/.config/opencode/plugins/mimir.ts. OpenCode loads it live. Uninstall: delete it.
//
// No credentials live in this file. Connection resolves from, in order:
//   1. MIMIR_URL + MIMIR_TOKEN environment variables
//   2. $MIMIR_HOME/config + $MIMIR_HOME/token
//   3. ~/.mimir/config + ~/.mimir/token (written by `mimir setup`/`mimir login`)
//
// Session deletion is reported immediately. Process loss is covered by the
// Worker's inactivity expiry (session.gap_minutes, checked every 10 minutes).
//
// The plugin is self-contained: it declares the small slice of the OpenCode 2
// plugin context it uses instead of importing @opencode/plugin, so the single
// file loads from the global plugins directory without a package install.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HEARTBEAT_MS = 60_000;
const ACTIVITY_WINDOW_MS = 5 * 60_000;
const MAX_PARTS = 256;
const MAX_STRING_BYTES = 64 * 1024;
const MAX_EXCHANGE_BYTES = 512 * 1024;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_ENTRIES = 256;
const EXCHANGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHELL_TOOL = /^(?:bash|shell|exec|terminal)$/;
const COMMIT_CONFIRMATION = /\[[^\]\r\n]+\s[0-9a-f]{7,40}\](?=\s|$)/;
const GIT_HOOK_TIMEOUT_MS = 60_000;
const MIMIR_TOOL_TIMEOUT_MS = 30_000;
const REPO_LOOKUP_TIMEOUT_MS = 5_000;
const RESUBSCRIBE_MS = 1_000;

type Connection = { url: string; token: string };
type GitHookInput = { session_id: string; cwd: string; harness: "opencode"; repo?: string; tool_output?: string; refresh?: true };

type HarnessLoad = {
  version: 1;
  harness: "opencode";
  source_sha256: string;
  bundle_version?: string;
  cli_version?: string;
  cli_commit?: string;
  installation_id?: string;
};

type SessionEvent = {
  version: 1;
  kind: "turn" | "heartbeat" | "end";
  session_id: string;
  parent_session_id?: string | null;
  harness: string | null;
  repo?: string | null;
  title?: string;
  ts: string;
  turn?: Record<string, unknown>;
  reason?: string;
};

type DirectExchange = {
  exchange_id: string;
  ts: string;
  provider: string;
  model: string;
  request_kind: "primary";
  request: { message_id: string; created_at: string; messages: Array<{ role: "user"; content: Record<string, unknown>[] }> };
  response: { message_id: string; parent_message_id: string; role: "assistant"; created_at: string; completed_at: string; parts: Record<string, unknown>[]; stop_reason?: string; error?: unknown };
  tool_activity: Array<{ name: string; input: Record<string, unknown>; status: "succeeded" | "failed"; output?: string }>;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  };
  latency_ms: number;
};

// --- OpenCode 2 plugin surface (the subset Mimir uses) ---------------------

type Registration = { dispose(): Promise<void> };
type ToolContent = { type: string; text?: string };
type ToolResult = { content?: string | ReadonlyArray<ToolContent>; output?: unknown };
type ToolExecuteContext = { signal?: AbortSignal };
type ToolDefinition = {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options?: { namespace?: string };
  execute(input: unknown, context: ToolExecuteContext): Promise<ToolResult>;
};
type ToolEditor = { namespace(namespace: { name: string; description: string }): void; add(tool: ToolDefinition): void };
type ToolExecuteAfter = { tool: string; sessionID: string; status: "completed"; result: ToolResult } | { tool: string; sessionID: string; status: "error"; error: unknown };
type ModelRequest = { sessionID: string; model: { providerID: string; id: string }; headers: Record<string, string> };
type OpenCodeEvent = { type: string; created?: number; location?: { directory?: string }; data?: Record<string, unknown> };

type PluginContext = {
  location: { directory: string; project: { id: string; directory?: string; canonical: string } };
  event: { subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<OpenCodeEvent> };
  session: {
    get(input: { sessionID: string }): Promise<unknown>;
    context(input: { sessionID: string }): Promise<unknown>;
    hook(name: "model.request", callback: (event: ModelRequest) => void | Promise<void>, options?: { providerID?: string }): Promise<Registration>;
  };
  tool: {
    transform(callback: (editor: ToolEditor) => void): Promise<Registration>;
    hook(name: "execute.after", callback: (event: ToolExecuteAfter) => void | Promise<void>): Promise<Registration>;
  };
  vcs?: { get(): Promise<unknown> };
};

// OpenCode stores step completion on the event; the message carries model and content.
type StepEnded = {
  sessionID: string;
  assistantMessageID: string;
  finish?: string;
  tokens?: Record<string, unknown>;
  completedAt: number;
};

type Message = Record<string, unknown>;

// --- Connection and local configuration ------------------------------------

function parseMimirConfig(text: string): { url?: string; executable?: string } {
  const out: { url?: string; executable?: string } = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_]+)\s*=\s*"?([^"]*)"?\s*$/);
    if (!match?.[2]) continue;
    if (match[1] === "url") out.url = match[2].replace(/\/+$/, "");
    else if (match[1] === "executable") out.executable = match[2];
  }
  return out;
}

function readLocalFile(path: string): string | null {
  try { return existsSync(path) ? readFileSync(path, "utf8") : null; } catch { return null; }
}

function homeDirectory(): string | undefined {
  try { return homedir(); } catch { return undefined; }
}

function mimirHome(env: Record<string, string | undefined>, home: string | undefined): string | null {
  return env.MIMIR_HOME?.trim() || (home ? join(home, ".mimir") : null);
}

function resolveConnection(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string | null,
  home: string | undefined,
): Connection | null {
  const envUrl = env.MIMIR_URL?.trim();
  const envToken = env.MIMIR_TOKEN?.trim();
  if (envUrl && envToken) return { url: envUrl.replace(/\/+$/, ""), token: envToken };
  const dir = mimirHome(env, home);
  if (!dir) return null;
  const config = readFile(join(dir, "config"));
  const token = readFile(join(dir, "token"))?.trim();
  const url = config ? parseMimirConfig(config).url : undefined;
  return url && token ? { url, token } : null;
}

function loadConnection(): Connection | null {
  return resolveConnection(process.env, readLocalFile, homeDirectory());
}

function mimirExecutable(env: Record<string, string | undefined>, readFile: (path: string) => string | null, home: string | undefined): string {
  const explicit = env.MIMIR_BIN?.trim();
  if (explicit) return explicit;
  const dir = mimirHome(env, home);
  const config = dir ? readFile(join(dir, "config")) : null;
  return (config ? parseMimirConfig(config).executable : undefined) || "mimir";
}

// --- Commit capture ---------------------------------------------------------

// Commit capture runs in the Mimir CLI; a slow or missing binary must never reach OpenCode.
function runGitHook(input: GitHookInput): void {
  try {
    const child = spawn(mimirExecutable(process.env, readLocalFile, homeDirectory()), ["_hook", "git"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    const timer = setTimeout(() => child.kill(), GIT_HOOK_TIMEOUT_MS);
    timer.unref?.();
    child.once("error", () => clearTimeout(timer));
    child.once("exit", () => clearTimeout(timer));
    child.stdin?.once("error", () => {});
    child.stdin?.end(JSON.stringify(input));
    child.unref();
  } catch {
    // Commit capture is best-effort.
  }
}

// Returns only the `[branch sha] subject` lines of a shell tool's output.
function commitConfirmations(output: unknown): string | null {
  if (typeof output !== "string") return null;
  const lines = output.split(/\r?\n/).filter((line) => COMMIT_CONFIRMATION.test(line));
  return lines.length ? lines.join("\n") : null;
}

// Flattens OpenCode 2 tool content (a string or text/file items) to text.
function toolText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content.flatMap((item) => item && typeof item === "object" && (item as ToolContent).type === "text" && typeof (item as ToolContent).text === "string" ? [(item as ToolContent).text!] : []);
  return text.length ? text.join("\n") : undefined;
}

// --- Mimir query tools ------------------------------------------------------

const TIME = "RFC3339 time, YYYY-MM-DD (UTC day), or relative age such as 24h or 7d";

type JsonProperty = Record<string, unknown>;
type ToolSpec = { description: string; properties: Record<string, JsonProperty>; required: string[] };

const str = (description: string, extra: JsonProperty = {}): JsonProperty => ({ type: "string", description, ...extra });
const int = (description: string, minimum: number, maximum?: number): JsonProperty => ({ type: "integer", description, minimum, ...(maximum === undefined ? {} : { maximum }) });
const oneOf = (values: string[], description?: string): JsonProperty => ({ type: "string", enum: values, ...(description ? { description } : {}) });

const mimirToolSpecs: Record<string, ToolSpec> = {
  search: {
    description: "Full-text search past agent conversations and return the best-matching sessions with snippets.",
    properties: {
      query: str("Text to search for", { minLength: 1 }),
      repo: str("Repository name filter"),
      from: str(`Earliest activity: ${TIME}`),
      to: str(`Latest activity: ${TIME}`),
      limit: int("Maximum sessions (default 10)", 1, 50),
    },
    required: ["query"],
  },
  sessions: {
    description: "List recorded agent sessions, newest activity first, filtered by text, repo, harness, device, state, git status or time.",
    properties: {
      q: str("Title, intent, repo or conversation text"),
      repo: str("Repository name filter"),
      harness: str("Harness filter, such as opencode or claude-code"),
      device: str("Device ID or name filter"),
      state: oneOf(["active", "inactive"]),
      git_status: oneOf(["none", "committed", "pushed"]),
      from: str(`Earliest activity: ${TIME}`),
      to: str(`Latest activity: ${TIME}`),
      limit: int("Maximum sessions (default 20)", 1, 100),
      cursor: str("next_cursor from a previous page"),
    },
    required: [],
  },
  session: {
    description: "Get one session with its summary, receipt, touched files, errors, commits and supporting sessions.",
    properties: { id: str("Session ID", { minLength: 1 }) },
    required: ["id"],
  },
  turns: {
    description: "Read a session's conversation turns (user, assistant, reasoning and tool calls) page by page.",
    properties: {
      id: str("Session ID", { minLength: 1 }),
      cursor: str("next_cursor from a previous page"),
      limit: int("Maximum turns (default 8)", 1, 50),
      order: oneOf(["asc", "desc"]),
    },
    required: ["id"],
  },
  stats: {
    description: "Aggregate sessions, requests, tokens and commits by repo, harness, device, model or day for charts and summaries.",
    properties: {
      group_by: oneOf(["repo", "harness", "device", "model", "day"]),
      from: str(`Range start (default 7 days ago): ${TIME}`),
      to: str(`Range end: ${TIME}`),
      tz: str("IANA time zone for day grouping"),
    },
    required: ["group_by"],
  },
  day: {
    description: "Get one calendar day's sessions grouped into workstreams with git and capture status.",
    properties: {
      date: str("YYYY-MM-DD (default today)"),
      tz: str("IANA time zone (default UTC)"),
    },
    required: [],
  },
  devices: {
    description: "List the user's devices with session counts, harnesses and tailnet status.",
    properties: {},
    required: [],
  },
  commits: {
    description: "List commits captured from agent sessions, filtered by repo, ref, text, session or time.",
    properties: {
      repo: str("Repository filter"),
      ref: str("Branch or ref filter"),
      q: str("Commit subject text"),
      session: str("Session ID filter"),
      from: str(`Earliest commit: ${TIME}`),
      to: str(`Latest commit: ${TIME}`),
      limit: int("Maximum commits (default 20)", 1, 100),
      cursor: str("next_cursor from a previous page"),
    },
    required: [],
  },
  commit_patch: {
    description: "Fetch the redacted patch of a commit captured in a session.",
    properties: {
      session_id: str("Session ID that captured the commit", { minLength: 1 }),
      sha: str("Commit SHA", { minLength: 7 }),
      max_bytes: int("Patch byte limit (default 65536)", 1),
    },
    required: ["session_id", "sha"],
  },
};

function toolInputSchema(spec: ToolSpec): Record<string, unknown> {
  return { type: "object", properties: spec.properties, required: spec.required, additionalProperties: false };
}

type McpMessage = { result?: { content?: Array<{ type?: unknown; text?: unknown }>; isError?: unknown }; error?: { message?: unknown } };

// Forwards one tool call to the Worker's MCP endpoint and returns its JSON result text.
async function callMimirTool(conn: Connection, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(MIMIR_TOOL_TIMEOUT_MS);
  const response = await fetch(`${conn.url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${conn.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Mimir ${name} failed (${response.status}): ${text.slice(0, 2_000)}`);
  let message: McpMessage;
  try {
    message = JSON.parse(text) as McpMessage;
  } catch {
    throw new Error(`Mimir ${name} failed: invalid MCP response`);
  }
  if (message.error) throw new Error(`Mimir ${name} failed: ${String(message.error.message ?? "unknown error")}`);
  const content = Array.isArray(message.result?.content) ? message.result!.content! : [];
  const output = content.flatMap((part) => part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
  if (message.result?.isError === true) throw new Error(`Mimir ${name} failed: ${output}`);
  return output;
}

function registerMimirTools(editor: ToolEditor, conn: Connection): void {
  editor.namespace({ name: "mimir", description: "Search and read the user's recorded agent sessions, commits and devices from Mimir." });
  for (const [name, spec] of Object.entries(mimirToolSpecs)) {
    editor.add({
      name,
      description: spec.description,
      input: toolInputSchema(spec),
      options: { namespace: "mimir" },
      execute: async (input, context) => ({
        content: await callMimirTool(conn, name, input && typeof input === "object" ? input as Record<string, unknown> : {}, context?.signal),
      }),
    });
  }
}

// --- Load identity ----------------------------------------------------------

function buildHarnessLoad(source: string, manifestText: string | null): HarnessLoad {
  const load: HarnessLoad = {
    version: 1,
    harness: "opencode",
    source_sha256: createHash("sha256").update(source).digest("hex"),
  };
  if (!manifestText) return load;
  try {
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;
    const cli = typeof manifest.cli === "object" && manifest.cli ? manifest.cli as Record<string, unknown> : {};
    if (typeof manifest.bundle_version === "string" && manifest.bundle_version) load.bundle_version = manifest.bundle_version;
    if (typeof cli.version === "string" && cli.version) load.cli_version = cli.version;
    if (typeof cli.commit === "string" && cli.commit) load.cli_commit = cli.commit;
    if (typeof manifest.installation_id === "string" && manifest.installation_id) load.installation_id = manifest.installation_id;
  } catch {
    // A missing or malformed manifest must not suppress source identity.
  }
  return load;
}

function loadHarnessLoad(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string | null,
  home: string | undefined,
  sourcePath = fileURLToPath(import.meta.url),
): HarnessLoad | null {
  const source = readFile(sourcePath);
  if (source === null) return null;
  const dir = mimirHome(env, home);
  const manifest = dir ? readFile(join(dir, "managed.json")) : null;
  return buildHarnessLoad(source, manifest);
}

async function postHarnessLoad(conn: Connection, load: HarnessLoad): Promise<boolean> {
  try {
    const response = await fetch(`${conn.url}/integrations/harness-loads`, {
      method: "POST",
      headers: { authorization: `Bearer ${conn.token}`, "content-type": "application/json" },
      body: JSON.stringify(load),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function reportHarnessLoad(
  conn: Connection,
  load: HarnessLoad,
  post: (conn: Connection, load: HarnessLoad) => Promise<boolean> = postHarnessLoad,
  schedule: (callback: () => void, delay: number) => unknown = setTimeout,
): void {
  const attempt = async (number: number) => {
    if (await post(conn, load) || number >= 4) return;
    const timer = schedule(() => { void attempt(number + 1); }, 250 * (2 ** (number - 1)));
    (timer as { unref?: () => void }).unref?.();
  };
  void attempt(1);
}

// --- Message normalization --------------------------------------------------

function boundedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= MAX_STRING_BYTES) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encoder.encode(value.slice(0, middle)).byteLength <= MAX_STRING_BYTES) low = middle;
    else high = middle - 1;
  }
  return value.slice(0, low);
}

function jsonSafe(value: unknown, depth = 0, seen = new WeakSet<object>(), budget = { remaining: MAX_JSON_ENTRIES }): unknown {
  if (budget.remaining-- <= 0) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return boundedString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object" || depth >= MAX_JSON_DEPTH || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const item of value.slice(0, MAX_JSON_ENTRIES)) {
      const safe = jsonSafe(item, depth + 1, seen, budget);
      if (safe !== undefined) result.push(safe);
      if (budget.remaining <= 0) break;
    }
    seen.delete(value);
    return result;
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, MAX_JSON_ENTRIES)) {
    const safe = jsonSafe(item, depth + 1, seen, budget);
    if (safe !== undefined) result[boundedString(key) ?? ""] = safe;
    if (budget.remaining <= 0) break;
  }
  seen.delete(value);
  return result;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function errorText(error: unknown): string | undefined {
  const value = record(error);
  return boundedString(value.message) ?? boundedString(value.type);
}

// A V2 user message is { text, files }. File bytes (base64 `data`) are never uploaded.
function normalizeUserContent(message: Message): Record<string, unknown>[] {
  const content: Record<string, unknown>[] = [];
  const text = boundedString(message.text);
  if (text) content.push({ type: "text", text });
  const files = Array.isArray(message.files) ? message.files : [];
  for (const raw of files.slice(0, MAX_PARTS - content.length)) {
    const file = record(raw);
    const part: Record<string, unknown> = { type: "file" };
    const mime = boundedString(file.mime);
    const name = boundedString(file.name);
    if (mime !== undefined) part.mime = mime;
    if (name !== undefined) part.filename = name;
    const source = record(file.source);
    if (source.type === "uri") {
      const url = boundedString(source.uri);
      if (url !== undefined) part.url = url;
    }
    const safeSource = jsonSafe(file.source);
    if (safeSource !== undefined) part.source = safeSource;
    content.push(part);
  }
  return content;
}

// A V2 assistant message carries content items: text, reasoning, and tool calls.
function normalizeAssistantContent(content: unknown): Record<string, unknown>[] {
  if (!Array.isArray(content)) return [];
  const normalized: Record<string, unknown>[] = [];
  for (const raw of content.slice(0, MAX_PARTS)) {
    const part = record(raw);
    if (part.type === "text" || part.type === "reasoning") {
      const text = boundedString(part.text);
      if (text !== undefined) normalized.push({ type: part.type, text });
      continue;
    }
    if (part.type !== "tool") continue;
    // The Worker transcript reads tool input, output, and error from `state`.
    const state = record(part.state);
    const tool: Record<string, unknown> = { type: "tool" };
    const toolState: Record<string, unknown> = {};
    const callID = boundedString(part.id);
    const toolName = boundedString(part.name);
    const status = boundedString(state.status);
    if (callID !== undefined) tool.call_id = callID;
    if (toolName !== undefined) tool.tool = toolName;
    if (status !== undefined) toolState.status = status;
    const input = jsonSafe(state.input);
    if (input !== undefined) toolState.input = input;
    const output = boundedString(toolText(state.content));
    if (output !== undefined) toolState.output = output;
    const error = errorText(state.error);
    if (error !== undefined) toolState.error = error;
    tool.state = toolState;
    normalized.push(tool);
  }
  return normalized;
}

function normalizeToolActivity(content: unknown): DirectExchange["tool_activity"] {
  if (!Array.isArray(content)) return [];
  const activities: DirectExchange["tool_activity"] = [];
  for (const raw of content.slice(0, MAX_PARTS)) {
    const part = record(raw);
    if (part.type !== "tool") continue;
    const name = boundedString(part.name) ?? "";
    if (!TOOL_NAME.test(name)) continue;
    const state = record(part.state);
    if (state.status !== "completed" && state.status !== "error") continue;
    const safeInput = jsonSafe(state.input);
    const input = safeInput && typeof safeInput === "object" && !Array.isArray(safeInput) ? safeInput as Record<string, unknown> : {};
    const failed = state.status === "error";
    const output = boundedString(failed ? errorText(state.error) ?? toolText(state.content) : toolText(state.content));
    activities.push({ name, input, status: failed ? "failed" : "succeeded", ...(output ? { output } : {}) });
  }
  return activities;
}

// ctx.session.context returns the session's message list; accept a bare array or { data }.
function messageList(result: unknown): Message[] {
  const value = result && typeof result === "object" && !Array.isArray(result) && "data" in result ? (result as { data?: unknown }).data : result;
  return Array.isArray(value) ? value.filter((item): item is Message => !!item && typeof item === "object") : [];
}

// Finds the assistant message for a step and the user prompt that preceded it.
function findStepMessages(messages: Message[], assistantID: string): { assistant: Message; user: Message | null } | null {
  const index = messages.findIndex((message) => message.id === assistantID && message.type === "assistant");
  if (index < 0) return null;
  for (let at = index - 1; at >= 0; at -= 1) {
    if (messages[at]!.type === "user") return { assistant: messages[index]!, user: messages[at]! };
  }
  return { assistant: messages[index]!, user: null };
}

function modelRef(message: Message | null): { provider?: string; model?: string } {
  const model = record(message?.model);
  return { provider: boundedString(model.providerID)?.slice(0, 256), model: boundedString(model.id)?.slice(0, 256) };
}

function stepUsage(step: StepEnded, assistant: Message | null): DirectExchange["usage"] {
  const tokens = Object.keys(record(step.tokens)).length ? record(step.tokens) : record(assistant?.tokens);
  const cache = record(tokens.cache);
  return {
    input_tokens: tokenCount(tokens.input),
    output_tokens: tokenCount(tokens.output),
    cache_read_tokens: tokenCount(cache.read),
    cache_write_tokens: tokenCount(cache.write),
  };
}

// buildTurnEvent converts a finished OpenCode step into a Mimir turn event.
// The assistant message adds model, provider, and latency when it is available.
function buildTurnEvent(step: StepEnded, assistant: Message | null, repo: string | null): SessionEvent | null {
  if (!step.sessionID || !step.assistantMessageID) return null;
  const time = record(assistant?.time);
  const created = finiteNumber(time.created);
  const completed = finiteNumber(time.completed) ?? step.completedAt;
  const { provider, model } = modelRef(assistant);
  return {
    version: 1,
    kind: "turn",
    session_id: step.sessionID,
    harness: "opencode",
    repo,
    ts: new Date(completed).toISOString(),
    turn: {
      exchange_id: step.assistantMessageID,
      model,
      provider,
      request_kind: "primary",
      usage: stepUsage(step, assistant),
      latency_ms: created !== null ? Math.max(0, Math.floor(completed - created)) : undefined,
    },
  };
}

function buildDirectExchange(step: StepEnded, messages: Message[]): DirectExchange | null {
  const found = findStepMessages(messages, step.assistantMessageID);
  if (!found?.user) return null;
  const { assistant, user } = found;
  const { provider, model } = modelRef(assistant);
  if (!provider || !model || provider === "openrouter") return null;
  const id = boundedString(assistant.id);
  const userID = boundedString(user.id);
  if (!id || !EXCHANGE_ID.test(id) || !userID) return null;
  const time = record(assistant.time);
  const created = finiteNumber(time.created);
  if (created === null) return null;
  const completed = finiteNumber(time.completed) ?? step.completedAt;
  const userCreated = finiteNumber(record(user.time).created) ?? created;

  const payload: DirectExchange = {
    exchange_id: id,
    ts: new Date(completed).toISOString(),
    provider,
    model,
    request_kind: "primary",
    request: { message_id: userID, created_at: new Date(userCreated).toISOString(), messages: [{ role: "user", content: normalizeUserContent(user) }] },
    response: { message_id: id, parent_message_id: userID, role: "assistant", created_at: new Date(created).toISOString(), completed_at: new Date(completed).toISOString(), parts: normalizeAssistantContent(assistant.content) },
    tool_activity: normalizeToolActivity(assistant.content),
    usage: stepUsage(step, assistant),
    latency_ms: Math.max(0, Math.floor(completed - created)),
  };
  const finish = boundedString(step.finish ?? assistant.finish)?.slice(0, 256);
  if (finish) payload.response.stop_reason = finish;
  const error = jsonSafe(assistant.error);
  if (error !== undefined) payload.response.error = error;
  while (new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_EXCHANGE_BYTES) {
    const requestParts = payload.request.messages[0]!.content;
    if (payload.response.parts.length >= requestParts.length && payload.response.parts.length) payload.response.parts.pop();
    else if (requestParts.length) requestParts.pop();
    else return null;
  }
  return payload;
}

function stepFromEvent(event: OpenCodeEvent, now: () => number = Date.now): StepEnded | null {
  const data = record(event.data);
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
  const assistantMessageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";
  if (!sessionID || !assistantMessageID) return null;
  return {
    sessionID,
    assistantMessageID,
    finish: typeof data.finish === "string" ? data.finish : undefined,
    tokens: record(data.tokens),
    completedAt: finiteNumber(event.created) ?? now(),
  };
}

// --- Location scoping -------------------------------------------------------

function normalizeDirectory(directory: string): string {
  const trimmed = directory.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return process.platform === "win32" || process.platform === "darwin" ? trimmed.toLowerCase() : trimmed;
}

// OpenCode runs one plugin instance per location, and every instance sees the
// server-wide event stream. Each instance reports only its own location's
// sessions, so attribution is correct and nothing is reported twice.
function ownsEvent(event: OpenCodeEvent, directory: string): boolean {
  const eventDirectory = event.location?.directory;
  if (typeof eventDirectory !== "string" || !eventDirectory) return true;
  return normalizeDirectory(eventDirectory) === normalizeDirectory(directory);
}

// Session metadata for a heartbeat: harness title and parent session.
function sessionMetadata(result: unknown): { title?: string; parentSessionID: string | null } {
  const value = record(result);
  const info = "data" in value && value.data && typeof value.data === "object" ? record(value.data) : value;
  const id = typeof info.id === "string" ? info.id : "";
  const title = typeof info.title === "string" && info.title.trim() ? info.title.trim() : undefined;
  const parent = typeof info.parentID === "string" && info.parentID && info.parentID !== id ? info.parentID : null;
  return { title, parentSessionID: parent };
}

// --- Repository attribution -------------------------------------------------

// Names the project's canonical checkout, and nothing outside version control.
function repoName(root: string | undefined): string | null {
  if (!root) return null;
  const parts = root.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

async function resolveRepo(ctx: PluginContext): Promise<string | null> {
  if (!ctx.vcs) return null;
  try {
    const info = await Promise.race([
      ctx.vcs.get(),
      new Promise<null>((resolve) => { const timer = setTimeout(() => resolve(null), REPO_LOOKUP_TIMEOUT_MS); (timer as { unref?: () => void }).unref?.(); }),
    ]);
    const value = record(info);
    const data = "data" in value ? record(value.data) : value;
    if (typeof data.provider !== "string" || !data.provider) return null;
  } catch {
    return null;
  }
  return repoName(ctx.location.project.canonical || ctx.location.project.directory);
}

// --- Delivery ---------------------------------------------------------------

function createDeliveryQueue(
  send: (event: SessionEvent) => Promise<boolean>,
  schedule: (callback: () => void, delay: number) => unknown = setTimeout,
  maxAttempts = 4,
) {
  const pending = new Map<string, { event: SessionEvent; attempts: number }>();
  const keyFor = (event: SessionEvent) => {
    const exchange = event.turn?.exchange_id;
    return typeof exchange === "string" && exchange ? `turn:${exchange}` : `${event.kind}:${event.session_id}:${event.ts}`;
  };
  const attempt = async (key: string) => {
    const item = pending.get(key);
    if (!item) return;
    item.attempts += 1;
    if (await send(item.event)) {
      pending.delete(key);
      return;
    }
    if (item.attempts >= maxAttempts) {
      pending.delete(key);
      return;
    }
    schedule(() => { void attempt(key); }, 250 * (2 ** (item.attempts - 1)));
  };
  return {
    deliver(event: SessionEvent): void {
      const key = keyFor(event);
      if (pending.has(key)) return;
      pending.set(key, { event, attempts: 0 });
      void attempt(key);
    },
    pending: () => pending.size,
  };
}

function createActivityTracker(now: () => number = Date.now) {
  let last: { sessionID: string; at: number } | null = null;
  return {
    touch(sessionID: string): void { last = { sessionID, at: now() }; },
    clear(sessionID: string): void { if (last?.sessionID === sessionID) last = null; },
    active(): string | null { return last && now() - last.at < ACTIVITY_WINDOW_MS ? last.sessionID : null; },
  };
}

async function postEvent(conn: Connection, event: SessionEvent): Promise<boolean> {
  try {
    const response = await fetch(`${conn.url}/sessions/${encodeURIComponent(event.session_id)}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${conn.token}`, "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    return response.ok;
  } catch {
    // Best-effort: capture must never interrupt the harness.
    return false;
  }
}

async function postDirectExchange(conn: Connection, sessionID: string, exchange: DirectExchange, repo: string | null): Promise<boolean> {
  try {
    const headers: Record<string, string> = { authorization: `Bearer ${conn.token}`, "content-type": "application/json", "x-mimir-harness": "opencode" };
    if (repo) headers["x-mimir-repo"] = repo;
    const response = await fetch(`${conn.url}/sessions/${encodeURIComponent(sessionID)}/exchanges`, {
      method: "POST",
      headers,
      body: JSON.stringify(exchange),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Reports each finished step once: the turn event always, plus the reconstructed
// exchange for direct providers. Message reads and uploads retry with backoff; if
// the session messages never load, the turn is still reported from the event.
function createStepReporter(
  load: (sessionID: string) => Promise<unknown>,
  sendTurn: (step: StepEnded, assistant: Message | null) => void,
  sendExchange: (sessionID: string, exchange: DirectExchange) => Promise<boolean>,
  schedule: (callback: () => void, delay: number) => unknown = setTimeout,
  maxAttempts = 4,
) {
  type Item = { step: StepEnded; attempts: number; turnSent: boolean; payload?: DirectExchange | null };
  const pending = new Map<string, Item>();
  const finish = (id: string, item: Item, assistant: Message | null) => {
    if (!item.turnSent) sendTurn(item.step, assistant);
    pending.delete(id);
  };
  const attempt = async (id: string) => {
    const item = pending.get(id);
    if (!item) return;
    item.attempts += 1;
    try {
      if (item.payload === undefined) {
        const messages = messageList(await load(item.step.sessionID));
        const found = findStepMessages(messages, item.step.assistantMessageID);
        if (found) {
          sendTurn(item.step, found.assistant);
          item.turnSent = true;
          item.payload = buildDirectExchange(item.step, messages);
        }
      }
      if (item.payload === null) return finish(id, item, null);
      if (item.payload && await sendExchange(item.step.sessionID, item.payload)) return finish(id, item, null);
    } catch {
      // OpenCode message reads and Mimir delivery are both strictly best-effort.
    }
    if (item.attempts >= maxAttempts) return finish(id, item, null);
    const timer = schedule(() => { void attempt(id); }, 250 * (2 ** (item.attempts - 1)));
    (timer as { unref?: () => void }).unref?.();
  };
  return {
    deliver(step: StepEnded): void {
      const id = step.assistantMessageID;
      if (!id || pending.has(id)) return;
      pending.set(id, { step, attempts: 0, turnSent: false });
      void attempt(id);
    },
    pending: () => pending.size,
  };
}

// --- Plugin -----------------------------------------------------------------

const EVENT_TYPES = ["session.created", "session.renamed", "session.step.ended", "session.idle", "session.deleted"];

async function setup(ctx: PluginContext): Promise<(() => void) | void> {
  const conn = loadConnection();
  if (!conn) return;
  const load = loadHarnessLoad(process.env, readLocalFile, homeDirectory());
  if (load) reportHarnessLoad(conn, load);
  const repo = await resolveRepo(ctx);
  const directory = ctx.location.directory;
  const now = () => new Date().toISOString();
  const gitHook = (sessionID: string, input: { tool_output: string } | { refresh: true }) => runGitHook({
    session_id: sessionID, cwd: directory, harness: "opencode", ...(repo ? { repo } : {}), ...input,
  });
  const delivery = createDeliveryQueue((event) => postEvent(conn, event));
  const steps = createStepReporter(
    (sessionID) => ctx.session.context({ sessionID }),
    (step, assistant) => {
      const turn = buildTurnEvent(step, assistant, repo);
      if (turn) delivery.deliver(turn);
    },
    (sessionID, exchange) => postDirectExchange(conn, sessionID, exchange, repo),
  );
  const activity = createActivityTracker();

  await ctx.tool.transform((editor) => registerMimirTools(editor, conn));

  await ctx.tool.hook("execute.after", (event) => {
    if (event.status !== "completed" || !event.sessionID || !SHELL_TOOL.test(event.tool)) return;
    const output = toolText(event.result?.content) ?? (typeof event.result?.output === "string" ? event.result.output : undefined);
    const confirmations = commitConfirmations(output);
    if (confirmations) gitHook(event.sessionID, { tool_output: confirmations });
  });

  await ctx.session.hook("model.request", (event) => {
    if (event.model?.providerID !== "openrouter" || !event.sessionID) return;
    event.headers["x-mimir-session"] = event.sessionID;
    event.headers["x-mimir-harness"] = "opencode";
    if (repo) event.headers["x-mimir-repo"] = repo;
  }, { providerID: "openrouter" });

  // Sessions already running when the plugin loaded never emit session.created
  // here, so announce each session's harness title and parent once.
  const announced = new Set<string>();
  const announce = (sessionID: string) => {
    if (announced.has(sessionID)) return;
    announced.add(sessionID);
    void ctx.session.get({ sessionID }).then((result) => {
      const { title, parentSessionID } = sessionMetadata(result);
      delivery.deliver({ version: 1, kind: "heartbeat", session_id: sessionID, parent_session_id: parentSessionID, harness: "opencode", repo, title, ts: now() });
    }, () => { announced.delete(sessionID); });
  };

  const handle = (event: OpenCodeEvent) => {
    if (!ownsEvent(event, directory)) return;
    const data = record(event.data);
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionID) return;
    switch (event.type) {
      case "session.created":
      case "session.renamed": {
        activity.touch(sessionID);
        if (event.type === "session.created") announced.add(sessionID);
        const parentSessionID = typeof data.parentID === "string" && data.parentID && data.parentID !== sessionID ? data.parentID : undefined;
        const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : undefined;
        delivery.deliver({
          version: 1, kind: "heartbeat", session_id: sessionID, harness: "opencode", repo, title, ts: now(),
          ...(event.type === "session.created" ? { parent_session_id: parentSessionID ?? null } : {}),
        });
        return;
      }
      case "session.step.ended": {
        activity.touch(sessionID);
        announce(sessionID);
        const step = stepFromEvent(event);
        if (step) steps.deliver(step);
        return;
      }
      case "session.idle":
        gitHook(sessionID, { refresh: true });
        return;
      case "session.deleted":
        activity.clear(sessionID);
        delivery.deliver({ version: 1, kind: "end", session_id: sessionID, harness: "opencode", repo, ts: now(), reason: "session deleted" });
        gitHook(sessionID, { refresh: true });
    }
  };

  const controller = new AbortController();
  void (async () => {
    while (!controller.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ types: EVENT_TYPES, signal: controller.signal })) {
          try { handle(event); } catch { /* capture never interrupts OpenCode */ }
        }
      } catch {
        // The stream ends on abort or server restart; resubscribe until unloaded.
      }
      if (controller.signal.aborted) break;
      await new Promise((resolve) => { const timer = setTimeout(resolve, RESUBSCRIBE_MS); (timer as { unref?: () => void }).unref?.(); });
    }
  })();

  const timer = setInterval(() => {
    const sessionID = activity.active();
    if (sessionID) delivery.deliver({ version: 1, kind: "heartbeat", session_id: sessionID, harness: "opencode", repo, ts: now() });
  }, HEARTBEAT_MS);
  (timer as { unref?: () => void }).unref?.();

  return () => {
    controller.abort();
    clearInterval(timer);
  };
}

const plugin = { id: "mimir", setup };
export default plugin;

// Test surface. OpenCode reads only the default export's id and setup.
export const __testing = { parseMimirConfig, resolveConnection, mimirExecutable, commitConfirmations, toolText, callMimirTool, mimirToolSpecs, toolInputSchema, buildTurnEvent, buildDirectExchange, findStepMessages, normalizeUserContent, normalizeAssistantContent, normalizeToolActivity, jsonSafe, repoName, resolveRepo, ownsEvent, sessionMetadata, stepFromEvent, createActivityTracker, createDeliveryQueue, createStepReporter, postEvent, postDirectExchange, buildHarnessLoad, loadHarnessLoad, postHarnessLoad, reportHarnessLoad };
