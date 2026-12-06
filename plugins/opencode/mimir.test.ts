import { afterEach, describe, expect, it, mock } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";

type SpawnCall = { command: string; args: string[]; input: unknown };
const spawned: SpawnCall[] = [];
mock.module("node:child_process", () => ({
  ...childProcess,
  spawn: (command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        end: (data: string) => { spawned.push({ command, args, input: JSON.parse(data) }); },
      }),
      kill: () => true,
      unref: () => {},
    });
    // A missing binary surfaces asynchronously, as real spawn reports ENOENT.
    if (command === "/missing/mimir") queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
    return child;
  },
}));
// The plugin must load after spawn is mocked, so a static import cannot be used.
const { default: plugin, __testing } = await import("./mimir");

const { parseMimirConfig, resolveConnection, mimirExecutable, commitConfirmations, toolText, mimirToolSpecs, toolInputSchema, buildTurnEvent, buildDirectExchange, findStepMessages, normalizeUserContent, repoName, resolveRepo, stepFromEvent, createActivityTracker, createDeliveryQueue, createStepReporter, postEvent, postDirectExchange, buildHarnessLoad, loadHarnessLoad, postHarnessLoad, reportHarnessLoad } = __testing;

const originalEnv = { MIMIR_URL: process.env.MIMIR_URL, MIMIR_TOKEN: process.env.MIMIR_TOKEN, MIMIR_BIN: process.env.MIMIR_BIN };
const originalFetch = globalThis.fetch;

afterEach(() => {
  spawned.length = 0;
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

type Event = { type: string; created?: number; location?: { directory: string }; data: Record<string, unknown> };
type Tool = { name: string; description: string; input: Record<string, unknown>; options?: { namespace?: string }; execute(input: unknown, context: { signal?: AbortSignal }): Promise<{ content?: unknown }> };

// A fake OpenCode 2 plugin context: records registrations and replays pushed events.
function fakeContext(options: { directory?: string; canonical?: string; vcs?: unknown; messages?: (sessionID: string) => unknown; session?: (sessionID: string) => unknown } = {}) {
  const tools: Tool[] = [];
  const namespaces: Array<{ name: string; description: string }> = [];
  const toolHooks: Record<string, (event: never) => unknown> = {};
  const sessionHooks: Array<{ name: string; callback: (event: never) => unknown; options?: { providerID?: string } }> = [];
  const contextCalls: unknown[] = [];
  const queue: Event[] = [];
  let wake: (() => void) | null = null;
  let subscribed: { types?: string[] } | undefined;
  const registration = { dispose: async () => {} };
  const ctx = {
    location: { directory: options.directory ?? "/work/mimir/worker", project: { id: "p1", directory: options.canonical ?? "/work/mimir", canonical: options.canonical ?? "/work/mimir" } },
    vcs: { get: async () => options.vcs ?? { data: { provider: "git", branch: { current: "main" } } } },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ namespace: (ns: { name: string; description: string }) => namespaces.push(ns), add: (tool: Tool) => tools.push(tool) });
        return registration;
      },
      hook: async (name: string, callback: (event: never) => unknown) => { toolHooks[name] = callback; return registration; },
    },
    session: {
      get: async (input: { sessionID: string }) => options.session?.(input.sessionID) ?? { id: input.sessionID },
      context: async (input: { sessionID: string }) => { contextCalls.push(input); return options.messages?.(input.sessionID) ?? []; },
      hook: async (name: string, callback: (event: never) => unknown, hookOptions?: { providerID?: string }) => { sessionHooks.push({ name, callback, options: hookOptions }); return registration; },
    },
    event: {
      subscribe(subscribeOptions?: { types?: string[]; signal?: AbortSignal }) {
        subscribed = subscribeOptions;
        return {
          async *[Symbol.asyncIterator]() {
            while (!subscribeOptions?.signal?.aborted) {
              if (!queue.length) await new Promise<void>((resolve) => { wake = resolve; subscribeOptions?.signal?.addEventListener("abort", () => resolve(), { once: true }); });
              while (queue.length) yield queue.shift()!;
            }
          },
        };
      },
    },
  };
  return {
    ctx,
    tools,
    namespaces,
    toolHooks,
    sessionHooks,
    contextCalls,
    subscribed: () => subscribed,
    async emit(event: Event) {
      queue.push(event);
      wake?.();
      await Bun.sleep(5);
    },
  };
}

async function startPlugin(respond: (request: Request) => Response | Promise<Response> = () => new Response("{}"), options: Parameters<typeof fakeContext>[0] = {}) {
  process.env.MIMIR_URL = "https://mimir.example";
  process.env.MIMIR_TOKEN = "tok";
  process.env.MIMIR_BIN = "/opt/mimir/bin/mimir";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => respond(new Request(input, init))) as typeof fetch;
  const fake = fakeContext(options);
  const cleanup = await plugin.setup(fake.ctx as never);
  return { ...fake, cleanup: cleanup ?? (() => {}) };
}

const toolCall = { signal: new AbortController().signal };

describe("plugin definition", () => {
  it("default-exports an OpenCode 2 definition with an id and setup", () => {
    expect(plugin.id).toBe("mimir");
    expect(typeof plugin.setup).toBe("function");
    expect(Object.keys(plugin).sort()).toEqual(["id", "setup"]);
  });

  it("is inert without a Mimir connection", async () => {
    delete process.env.MIMIR_URL;
    delete process.env.MIMIR_TOKEN;
    process.env.MIMIR_HOME = "/nonexistent-mimir-home";
    try {
      const fake = fakeContext();
      expect(await plugin.setup(fake.ctx as never)).toBeUndefined();
      expect(fake.tools).toHaveLength(0);
      expect(fake.subscribed()).toBeUndefined();
    } finally {
      delete process.env.MIMIR_HOME;
    }
  });

  it("subscribes to session lifecycle events and stops on cleanup", async () => {
    const plugin = await startPlugin();
    await Bun.sleep(5);
    expect(plugin.subscribed()?.types).toEqual(["session.created", "session.renamed", "session.step.ended", "session.idle", "session.deleted"]);
    plugin.cleanup();
  });
});

describe("commit capture through mimir _hook git", () => {
  it("resolves the Mimir binary from MIMIR_BIN, then config executable, then PATH", () => {
    const files: Record<string, string> = { "/home/u/.mimir/config": 'url = "https://mimir.example"\nexecutable=/usr/local/bin/mimir\n' };
    const read = (path: string) => files[path.replace(/\\/g, "/")] ?? null;
    expect(mimirExecutable({ MIMIR_BIN: " /opt/mimir " }, read, "/home/u")).toBe("/opt/mimir");
    expect(mimirExecutable({}, read, "/home/u")).toBe("/usr/local/bin/mimir");
    files["/custom/config"] = 'executable = "C:\\Tools\\mimir.exe"\r\n';
    expect(mimirExecutable({ MIMIR_HOME: "/custom" }, read, "/home/u")).toBe("C:\\Tools\\mimir.exe");
    expect(mimirExecutable({}, () => null, "/home/u")).toBe("mimir");
  });

  it("extracts only commit confirmation lines", () => {
    expect(commitConfirmations("lint ok\n[main 1a2b3c4] fix\n 1 file changed")).toBe("[main 1a2b3c4] fix");
    expect(commitConfirmations("[main (root-commit) 1a2b3c4] first")).toBe("[main (root-commit) 1a2b3c4] first");
    expect(commitConfirmations("nothing to commit, working tree clean")).toBeNull();
    expect(commitConfirmations(undefined)).toBeNull();
  });

  it("flattens structured tool content to text", () => {
    expect(toolText("plain")).toBe("plain");
    expect(toolText([{ type: "text", text: "a" }, { type: "file", uri: "file:///x", mime: "text/plain" }, { type: "text", text: "b" }])).toBe("a\nb");
    expect(toolText([{ type: "file", uri: "file:///x" }])).toBeUndefined();
    expect(toolText(undefined)).toBeUndefined();
  });

  it("hands shell commit output to the exact session and refreshes on idle and deletion", async () => {
    const plugin = await startPlugin();
    const after = plugin.toolHooks["execute.after"]!;
    await after({ tool: "shell", sessionID: "ses_1", status: "completed", result: { content: [{ type: "text", text: "[main 1a2b3c4] fix\n 1 file changed" }] } } as never);
    await after({ tool: "read", sessionID: "ses_1", status: "completed", result: { content: "[main 1a2b3c4] fix" } } as never);
    await after({ tool: "shell", sessionID: "", status: "completed", result: { content: "[main 1a2b3c4] fix" } } as never);
    await after({ tool: "shell", sessionID: "ses_1", status: "completed", result: { content: "nothing to commit" } } as never);
    await after({ tool: "shell", sessionID: "ses_1", status: "error", error: { message: "[main 1a2b3c4] fix" } } as never);
    expect(spawned).toEqual([{
      command: "/opt/mimir/bin/mimir",
      args: ["_hook", "git"],
      input: { session_id: "ses_1", cwd: "/work/mimir/worker", harness: "opencode", repo: "mimir", tool_output: "[main 1a2b3c4] fix" },
    }]);
    await plugin.emit({ type: "session.idle", data: { sessionID: "ses_1" } });
    await plugin.emit({ type: "session.deleted", data: { sessionID: "ses_2" } });
    expect(spawned.slice(1).map((call) => call.input)).toEqual([
      { session_id: "ses_1", cwd: "/work/mimir/worker", harness: "opencode", repo: "mimir", refresh: true },
      { session_id: "ses_2", cwd: "/work/mimir/worker", harness: "opencode", repo: "mimir", refresh: true },
    ]);
    plugin.cleanup();
  });

  it("a failed Mimir binary never interrupts the tool", async () => {
    const plugin = await startPlugin();
    process.env.MIMIR_BIN = "/missing/mimir";
    await plugin.toolHooks["execute.after"]!({ tool: "bash", sessionID: "ses_1", status: "completed", result: { content: "[main 1a2b3c4] fix" } } as never);
    expect(spawned.map((call) => call.command)).toEqual(["/missing/mimir"]);
    plugin.cleanup();
  });
});

describe("Mimir MCP tools", () => {
  it("registers exactly the forwarding query tools in the mimir namespace", async () => {
    const plugin = await startPlugin();
    expect(plugin.namespaces.map((ns) => ns.name)).toEqual(["mimir"]);
    expect(plugin.tools.map((tool) => tool.name).sort()).toEqual(["commit_patch", "commits", "day", "devices", "search", "session", "sessions", "stats", "turns"]);
    expect(plugin.tools.every((tool) => tool.options?.namespace === "mimir")).toBe(true);
    plugin.cleanup();
  });

  it("declares the MCP argument contract as JSON Schema", () => {
    const shape = (name: string) => {
      const schema = toolInputSchema(mimirToolSpecs[name]!) as { properties: Record<string, unknown>; required: string[] };
      return Object.fromEntries(Object.keys(schema.properties).map((key) => [key, schema.required.includes(key) ? "required" : "optional"]));
    };
    expect(shape("search")).toEqual({ query: "required", repo: "optional", from: "optional", to: "optional", limit: "optional" });
    expect(Object.keys(mimirToolSpecs.sessions!.properties)).toEqual(["q", "repo", "harness", "device", "state", "git_status", "from", "to", "limit", "cursor"]);
    expect(shape("session")).toEqual({ id: "required" });
    expect(shape("turns")).toEqual({ id: "required", cursor: "optional", limit: "optional", order: "optional" });
    expect(shape("stats")).toEqual({ group_by: "required", from: "optional", to: "optional", tz: "optional" });
    expect(shape("day")).toEqual({ date: "optional", tz: "optional" });
    expect(mimirToolSpecs.devices!.properties).toEqual({});
    expect(Object.keys(mimirToolSpecs.commits!.properties)).toEqual(["repo", "ref", "q", "session", "from", "to", "limit", "cursor"]);
    expect(shape("commit_patch")).toEqual({ session_id: "required", sha: "required", max_bytes: "optional" });
    expect(toolInputSchema(mimirToolSpecs.search!)).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("forwards tools/call with the machine token and returns the result JSON text", async () => {
    const requests: Request[] = [];
    const result = { sessions: [], next_cursor: null };
    const plugin = await startPlugin((request) => {
      if (request.url.endsWith("/mcp")) requests.push(request);
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result } });
    });
    const sessions = plugin.tools.find((tool) => tool.name === "sessions")!;
    expect(await sessions.execute({ repo: "mimir", limit: 5 }, toolCall)).toEqual({ content: JSON.stringify(result) });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://mimir.example/mcp");
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer tok");
    expect(await requests[0]!.json()).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sessions", arguments: { repo: "mimir", limit: 5 } } });
    plugin.cleanup();
  });

  it("surfaces tool errors, JSON-RPC errors and HTTP failures", async () => {
    let reply = () => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "query is required" }], isError: true } });
    const plugin = await startPlugin(() => reply());
    const tool = (name: string) => plugin.tools.find((candidate) => candidate.name === name)!;
    await expect(tool("search").execute({ query: "x" }, toolCall)).rejects.toThrow("Mimir search failed: query is required");
    reply = () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
    await expect(tool("devices").execute({}, toolCall)).rejects.toThrow("Mimir devices failed: Method not found");
    reply = () => new Response("unauthorized", { status: 401 });
    await expect(tool("stats").execute({ group_by: "repo" }, toolCall)).rejects.toThrow("Mimir stats failed (401): unauthorized");
    reply = () => new Response("not json", { status: 200 });
    await expect(tool("day").execute({}, toolCall)).rejects.toThrow("Mimir day failed: invalid MCP response");
    plugin.cleanup();
  });
});

describe("model.request hook", () => {
  it("binds OpenRouter requests to the exact session", async () => {
    const plugin = await startPlugin(undefined, { directory: "C:\\repo\\mimir\\worker", canonical: "C:\\repo\\mimir" });
    const hook = plugin.sessionHooks.find((entry) => entry.name === "model.request")!;
    expect(hook.options).toEqual({ providerID: "openrouter" });
    const request = { sessionID: "ses_test", model: { providerID: "openrouter", id: "openai/gpt-5" }, headers: {} as Record<string, string> };
    await hook.callback(request as never);
    expect(request.headers).toEqual({ "x-mimir-session": "ses_test", "x-mimir-harness": "opencode", "x-mimir-repo": "mimir" });
    const other = { sessionID: "ses_test", model: { providerID: "anthropic", id: "claude" }, headers: {} as Record<string, string> };
    await hook.callback(other as never);
    expect(other.headers).toEqual({});
    const missing = { sessionID: "", model: { providerID: "openrouter", id: "x" }, headers: {} as Record<string, string> };
    await hook.callback(missing as never);
    expect(missing.headers).toEqual({});
    plugin.cleanup();

    const outside = await startPlugin(undefined, { directory: "C:\\Users\\johns", canonical: "C:\\Users\\johns", vcs: { data: { branch: {} } } });
    const unattributed = { sessionID: "ses_home", model: { providerID: "openrouter", id: "x" }, headers: {} as Record<string, string> };
    await outside.sessionHooks.find((entry) => entry.name === "model.request")!.callback(unattributed as never);
    expect(unattributed.headers).toEqual({ "x-mimir-session": "ses_home", "x-mimir-harness": "opencode" });
    outside.cleanup();
  });
});

describe("session lifecycle", () => {
  it("reports parent sessions and titles on creation and renames", async () => {
    const bodies: Record<string, unknown>[] = [];
    const plugin = await startPlugin(async (request) => {
      if (request.url.endsWith("/events")) bodies.push(await request.json() as Record<string, unknown>);
      return new Response("{}");
    });
    await plugin.emit({ type: "session.created", data: { sessionID: "child", parentID: "root", title: "Fix session titles", slug: "x", projectID: "p", version: "2" } });
    await plugin.emit({ type: "session.renamed", data: { sessionID: "child", title: "Renamed" } });
    await plugin.emit({ type: "session.deleted", data: { sessionID: "child" } });
    expect(bodies[0]).toMatchObject({ kind: "heartbeat", session_id: "child", parent_session_id: "root", title: "Fix session titles", harness: "opencode", repo: "mimir" });
    expect(bodies[1]).toMatchObject({ kind: "heartbeat", session_id: "child", title: "Renamed" });
    expect(bodies[1]).not.toHaveProperty("parent_session_id");
    expect(bodies[2]).toMatchObject({ kind: "end", session_id: "child", reason: "session deleted" });
    plugin.cleanup();
  });

  it("reports only sessions in its own location", async () => {
    const bodies: Record<string, unknown>[] = [];
    const plugin = await startPlugin(async (request) => {
      if (request.url.endsWith("/events")) bodies.push(await request.json() as Record<string, unknown>);
      return new Response("{}");
    }, { directory: "C:\\Users\\u\\Mimir", canonical: "C:\\Users\\u\\Mimir" });
    await plugin.emit({ type: "session.created", location: { directory: "C:\\Users\\u\\compi" }, data: { sessionID: "foreign" } });
    await plugin.emit({ type: "session.step.ended", location: { directory: "C:\\Users\\u\\compi" }, data: { sessionID: "foreign", assistantMessageID: "a", finish: "stop", tokens: {} } });
    await plugin.emit({ type: "session.idle", location: { directory: "C:\\Users\\u\\compi" }, data: { sessionID: "foreign" } });
    await Bun.sleep(10);
    expect(bodies).toEqual([]);
    expect(plugin.contextCalls).toEqual([]);
    expect(spawned).toEqual([]);
    // Separators and trailing slashes never matter; case matters only on case-sensitive platforms.
    const sameDirectory = process.platform === "win32" || process.platform === "darwin" ? "c:/users/u/mimir/" : "C:/Users/u/Mimir/";
    await plugin.emit({ type: "session.created", location: { directory: sameDirectory }, data: { sessionID: "own" } });
    expect(bodies.map((body) => body.session_id)).toEqual(["own"]);
    plugin.cleanup();
  });

  it("announces the harness title of a session that was running before load", async () => {
    const bodies: Record<string, unknown>[] = [];
    const plugin = await startPlugin(async (request) => {
      if (request.url.endsWith("/events")) bodies.push(await request.json() as Record<string, unknown>);
      return new Response("{}");
    }, { session: (id) => ({ data: { id, title: "Pull latest changes", parentID: "root" } }) });
    await plugin.emit({ type: "session.step.ended", data: { sessionID: "running", assistantMessageID: "a1", finish: "stop", tokens: {} } });
    await plugin.emit({ type: "session.step.ended", data: { sessionID: "running", assistantMessageID: "a2", finish: "stop", tokens: {} } });
    await Bun.sleep(10);
    const heartbeats = bodies.filter((body) => body.kind === "heartbeat");
    expect(heartbeats).toHaveLength(1);
    expect(heartbeats[0]).toMatchObject({ session_id: "running", title: "Pull latest changes", parent_session_id: "root" });
    plugin.cleanup();
  });

  it("reads session metadata from wrapped or bare session info", () => {
    expect(__testing.sessionMetadata({ data: { id: "s", title: " T ", parentID: "p" } })).toEqual({ title: "T", parentSessionID: "p" });
    expect(__testing.sessionMetadata({ id: "s", parentID: "s" })).toEqual({ title: undefined, parentSessionID: null });
    expect(__testing.sessionMetadata(null)).toEqual({ title: undefined, parentSessionID: null });
  });

  it("matches event locations across path spellings", () => {
    const own = (directory?: string) => __testing.ownsEvent({ type: "x", ...(directory ? { location: { directory } } : {}) }, "/work/mimir");
    expect(own("/work/mimir")).toBe(true);
    expect(own("/work/mimir/")).toBe(true);
    expect(own("/work/other")).toBe(false);
    expect(own()).toBe(true);
  });

  it("reports a root session with a null parent", async () => {
    const bodies: Record<string, unknown>[] = [];
    const plugin = await startPlugin(async (request) => {
      if (request.url.endsWith("/events")) bodies.push(await request.json() as Record<string, unknown>);
      return new Response("{}");
    });
    await plugin.emit({ type: "session.created", data: { sessionID: "root" } });
    expect(bodies[0]).toMatchObject({ kind: "heartbeat", session_id: "root", parent_session_id: null });
    plugin.cleanup();
  });
});

describe("startup build identity", () => {
  it("posts only source identity and safe manifest provenance to the authenticated integration path", async () => {
    const load = buildHarnessLoad("loaded plugin source", JSON.stringify({
      bundle_version: "v2.3.4",
      installation_id: "install-1",
      cli: { version: "2.3.4", commit: "abc123", path: "/secret/mimir", sha256: "cli-hash" },
      source: "/private/checkout",
      token: "do-not-send",
    }));
    let request: Request | undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      request = new Request(input, init);
      return new Response("{}", { status: 204 });
    }) as typeof fetch;
    expect(await postHarnessLoad({ url: "https://mimir.example", token: "tok-secret" }, load)).toBe(true);
    expect(request?.url).toBe("https://mimir.example/integrations/harness-loads");
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("authorization")).toBe("Bearer tok-secret");
    expect(await request?.json()).toEqual({
      version: 1,
      harness: "opencode",
      source_sha256: "1f276ede474cf6948a22d1f3dc41be29d345f91672da261558f922e1826aed59",
      bundle_version: "v2.3.4",
      cli_version: "2.3.4",
      cli_commit: "abc123",
      installation_id: "install-1",
    });
  });

  it("reports source identity when the managed-file manifest is missing", () => {
    const files: Record<string, string> = { "/plugin/mimir.ts": "source" };
    expect(loadHarnessLoad({ MIMIR_HOME: "/mimir" }, (path) => files[path] ?? null, undefined, "/plugin/mimir.ts"))
      .toEqual({ version: 1, harness: "opencode", source_sha256: "41cf6794ba4200b839c53531555f0f3998df4cbb01a4d5cb0b94e3ca5e23947d" });
  });

  it("reports the load on setup", async () => {
    const urls: string[] = [];
    const plugin = await startPlugin((request) => { urls.push(request.url); return new Response("{}"); });
    await Bun.sleep(5);
    expect(urls).toContain("https://mimir.example/integrations/harness-loads");
    plugin.cleanup();
  });

  it("contains network and non-2xx failures and retries asynchronously", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    const load = buildHarnessLoad("source", null);
    expect(await postHarnessLoad({ url: "https://mimir.example", token: "tok" }, load)).toBe(false);
    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await postHarnessLoad({ url: "https://mimir.example", token: "tok" }, load)).toBe(false);

    let attempts = 0;
    const scheduled: Array<() => void> = [];
    reportHarnessLoad({ url: "https://mimir.example", token: "tok" }, load, async () => ++attempts >= 2, (callback) => scheduled.push(callback));
    await Bun.sleep(0);
    expect(attempts).toBe(1);
    scheduled.shift()?.();
    await Bun.sleep(0);
    expect(attempts).toBe(2);
  });
});

describe("parseMimirConfig", () => {
  it("extracts the url and executable", () => {
    expect(parseMimirConfig('url = "https://mimir.example.workers.dev"\n')).toEqual({ url: "https://mimir.example.workers.dev" });
    expect(parseMimirConfig("url = https://mimir.example/\r\nexecutable=/usr/local/bin/mimir\r\n")).toEqual({ url: "https://mimir.example", executable: "/usr/local/bin/mimir" });
    expect(parseMimirConfig("other = 1\n")).toEqual({});
  });
});

describe("resolveConnection", () => {
  const files: Record<string, string> = {
    "/home/u/.mimir/config": 'url = "https://mimir.example"\n',
    "/home/u/.mimir/token": "tok-123\n",
  };
  const readFile = (path: string) => files[path.replace(/\\/g, "/")] ?? null;

  it("prefers environment overrides", () => {
    expect(resolveConnection({ MIMIR_URL: "https://env.example/", MIMIR_TOKEN: "env-tok" }, readFile, "/home/u"))
      .toEqual({ url: "https://env.example", token: "env-tok" });
  });

  it("reads the mimir home directory", () => {
    expect(resolveConnection({}, readFile, "/home/u")).toEqual({ url: "https://mimir.example", token: "tok-123" });
    expect(resolveConnection({ MIMIR_HOME: "/home/u/.mimir" }, readFile, undefined)).toEqual({ url: "https://mimir.example", token: "tok-123" });
  });

  it("is inert without a complete connection", () => {
    expect(resolveConnection({}, () => null, "/home/u")).toBeNull();
    expect(resolveConnection({ MIMIR_URL: "https://env.example" }, readFile, "/home/u")).toEqual({ url: "https://mimir.example", token: "tok-123" });
  });
});

// OpenCode 2 session messages, as returned by ctx.session.context.
const userMessage = {
  id: "msg-user", type: "user", time: { created: 1_500 }, text: "fix the bug",
  files: [{ data: "QkFTRTY0LUJZVEVT", mime: "text/plain", name: "bug.txt", source: { type: "uri", uri: "file:///bug.txt" } }],
};
const assistantMessage = {
  id: "msg-assistant", type: "assistant", agent: "build",
  model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
  time: { created: 2_000, completed: 3_250 },
  finish: "stop",
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  content: [
    { type: "reasoning", text: "trace it" },
    { type: "text", text: "fixed" },
    { type: "tool", id: "call-1", name: "read", time: { created: 2_100 }, state: { status: "completed", input: { path: "src/auth.ts", invalid: 1n }, content: [{ type: "text", text: "loaded" }], metadata: { ignored: true } } },
    { type: "tool", id: "call-2", name: "edit", time: { created: 2_200 }, state: { status: "error", input: { path: "src/auth.ts" }, error: { type: "tool", message: "write failed" } } },
    { type: "tool", id: "call-3", name: "shell", time: { created: 2_300 }, state: { status: "running", input: { command: "ls" }, metadata: {} } },
  ],
};
const messages = [
  { id: "msg-model", type: "model-switched", time: { created: 1_000 }, model: { providerID: "anthropic", id: "claude-sonnet-4-6" } },
  userMessage,
  assistantMessage,
];
const step = {
  sessionID: "ses-direct", assistantMessageID: "msg-assistant", finish: "stop",
  tokens: { input: 10, output: 7, reasoning: 2, cache: { read: 4, write: 3 } }, completedAt: 9_999,
};

describe("step events", () => {
  it("parses a step.ended event", () => {
    expect(stepFromEvent({ type: "session.step.ended", created: 4_000, data: { sessionID: "s", assistantMessageID: "a", finish: "stop", tokens: { input: 1 }, cost: 0 } }))
      .toEqual({ sessionID: "s", assistantMessageID: "a", finish: "stop", tokens: { input: 1 }, completedAt: 4_000 });
    expect(stepFromEvent({ type: "session.step.ended", data: { sessionID: "s" } })).toBeNull();
    expect(stepFromEvent({ type: "session.step.ended", data: { sessionID: "s", assistantMessageID: "a" } }, () => 7)).toMatchObject({ completedAt: 7 });
  });

  it("finds the step's assistant message and the prompt before it", () => {
    expect(findStepMessages(messages, "msg-assistant")).toEqual({ assistant: assistantMessage, user: userMessage });
    expect(findStepMessages([assistantMessage], "msg-assistant")).toEqual({ assistant: assistantMessage, user: null });
    expect(findStepMessages(messages, "missing")).toBeNull();
  });
});

describe("buildTurnEvent", () => {
  it("builds a turn from the step and its assistant message", () => {
    expect(buildTurnEvent(step, assistantMessage, "mimir")).toEqual({
      version: 1,
      kind: "turn",
      session_id: "ses-direct",
      harness: "opencode",
      repo: "mimir",
      ts: new Date(3_250).toISOString(),
      turn: { exchange_id: "msg-assistant", model: "claude-sonnet-4-6", provider: "anthropic", request_kind: "primary", usage: { input_tokens: 10, output_tokens: 7, cache_read_tokens: 4, cache_write_tokens: 3 }, latency_ms: 1_250 },
    });
  });

  it("falls back to the step alone when the message is unavailable", () => {
    expect(buildTurnEvent(step, null, null)).toMatchObject({
      ts: new Date(9_999).toISOString(),
      turn: { exchange_id: "msg-assistant", model: undefined, provider: undefined, usage: { input_tokens: 10 }, latency_ms: undefined },
    });
    expect(buildTurnEvent({ ...step, sessionID: "" }, null, null)).toBeNull();
  });
});

describe("direct-provider exchanges", () => {
  it("builds a normalized payload without file bytes", () => {
    const exchange = buildDirectExchange(step, messages);
    expect(exchange).toEqual({
      exchange_id: "msg-assistant",
      ts: new Date(3_250).toISOString(),
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      request_kind: "primary",
      request: {
        message_id: "msg-user",
        created_at: new Date(1_500).toISOString(),
        messages: [{ role: "user", content: [
          { type: "text", text: "fix the bug" },
          { type: "file", mime: "text/plain", filename: "bug.txt", url: "file:///bug.txt", source: { type: "uri", uri: "file:///bug.txt" } },
        ] }],
      },
      response: {
        message_id: "msg-assistant",
        parent_message_id: "msg-user",
        role: "assistant",
        created_at: new Date(2_000).toISOString(),
        completed_at: new Date(3_250).toISOString(),
        parts: [
          { type: "reasoning", text: "trace it" },
          { type: "text", text: "fixed" },
          { type: "tool", call_id: "call-1", tool: "read", state: { status: "completed", input: { path: "src/auth.ts", invalid: "1" }, output: "loaded" } },
          { type: "tool", call_id: "call-2", tool: "edit", state: { status: "error", input: { path: "src/auth.ts" }, error: "write failed" } },
          { type: "tool", call_id: "call-3", tool: "shell", state: { status: "running", input: { command: "ls" } } },
        ],
        stop_reason: "stop",
      },
      tool_activity: [
        { name: "read", input: { path: "src/auth.ts", invalid: "1" }, status: "succeeded", output: "loaded" },
        { name: "edit", input: { path: "src/auth.ts" }, status: "failed", output: "write failed" },
      ],
      usage: { input_tokens: 10, output_tokens: 7, cache_read_tokens: 4, cache_write_tokens: 3 },
      latency_ms: 1_250,
    });
    expect(JSON.stringify(exchange)).not.toContain("QkFTRTY0");
  });

  it("skips OpenRouter, missing prompts, and unknown messages", () => {
    expect(buildDirectExchange(step, [userMessage, { ...assistantMessage, model: { providerID: "openrouter", id: "openai/gpt-5" } }])).toBeNull();
    expect(buildDirectExchange(step, [assistantMessage])).toBeNull();
    expect(buildDirectExchange({ ...step, assistantMessageID: "other" }, messages)).toBeNull();
  });

  it("uses the step completion time while the message is still open", () => {
    const open = { ...assistantMessage, time: { created: 2_000 } };
    expect(buildDirectExchange(step, [userMessage, open])).toMatchObject({ ts: new Date(9_999).toISOString(), latency_ms: 7_999 });
  });

  it("bounds strings, part counts, and cyclic tool values", () => {
    const cyclic: Record<string, unknown> = { keep: true };
    cyclic.self = cyclic;
    const huge = "x".repeat(100_000);
    const bounded = buildDirectExchange(step, [
      { ...userMessage, text: huge, files: Array.from({ length: 300 }, () => ({ data: "", mime: "text/plain", name: huge, source: { type: "inline" } })) },
      { ...assistantMessage, content: [{ type: "tool", id: "c", name: "test", state: { status: "completed", input: cyclic, content: [{ type: "text", text: "ok" }] } }] },
    ]);
    expect(bounded).not.toBeNull();
    expect(bounded!.request.messages[0]!.content.length).toBeLessThanOrEqual(256);
    expect(JSON.stringify(bounded)).not.toContain('"self"');
    expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBeLessThanOrEqual(512 * 1024);
  });

  it("normalizes user content without base64 data", () => {
    expect(normalizeUserContent({ text: "", files: [{ data: "AAAA", mime: "image/png", source: { type: "inline" } }] })).toEqual([{ type: "file", mime: "image/png", source: { type: "inline" } }]);
  });

  it("loads session messages and uploads turn and exchange for a finished step", async () => {
    const events: Record<string, unknown>[] = [];
    const exchanges: Array<{ url: string; authorization: string | null; harness: string | null; repo: string | null; body: unknown }> = [];
    const plugin = await startPlugin(async (request) => {
      if (request.url.endsWith("/events")) events.push(await request.json() as Record<string, unknown>);
      if (request.url.endsWith("/exchanges")) exchanges.push({ url: request.url, authorization: request.headers.get("authorization"), harness: request.headers.get("x-mimir-harness"), repo: request.headers.get("x-mimir-repo"), body: await request.json() });
      return new Response("{}");
    }, { messages: () => messages });
    await plugin.emit({ type: "session.step.ended", created: 9_999, data: { sessionID: "ses-direct", assistantMessageID: "msg-assistant", finish: "stop", tokens: step.tokens, cost: 0.01 } });
    await Bun.sleep(10);
    expect(plugin.contextCalls).toEqual([{ sessionID: "ses-direct" }]);
    expect(events.filter((event) => event.kind === "turn")).toEqual([buildTurnEvent(step, assistantMessage, "mimir") as unknown as Record<string, unknown>]);
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({ url: "https://mimir.example/sessions/ses-direct/exchanges", authorization: "Bearer tok", harness: "opencode", repo: "mimir" });
    expect(exchanges[0]!.body).toEqual(buildDirectExchange(step, messages));
    plugin.cleanup();
  });
});

describe("createStepReporter", () => {
  it("reports OpenRouter steps as turns without fetching a full exchange upload", async () => {
    const turns: unknown[] = [];
    let posted = 0;
    const reporter = createStepReporter(
      async () => [userMessage, { ...assistantMessage, model: { providerID: "openrouter", id: "openai/gpt-5" } }],
      (_step, assistant) => turns.push(assistant?.id ?? null),
      async () => { posted += 1; return true; },
    );
    reporter.deliver(step);
    await Bun.sleep(0);
    expect(turns).toEqual(["msg-assistant"]);
    expect(posted).toBe(0);
    expect(reporter.pending()).toBe(0);
  });

  it("contains read and post failures and retries without duplicate in-flight delivery", async () => {
    let loads = 0;
    let posts = 0;
    const turns: unknown[] = [];
    const scheduled: Array<() => void> = [];
    const reporter = createStepReporter(
      async () => { if (++loads === 1) throw new Error("session unavailable"); return messages; },
      (_step, assistant) => turns.push(assistant?.id ?? null),
      async () => ++posts >= 2,
      (callback) => scheduled.push(callback),
    );
    expect(() => reporter.deliver(step)).not.toThrow();
    reporter.deliver(step);
    await Bun.sleep(0);
    expect([loads, posts]).toEqual([1, 0]);
    scheduled.shift()?.();
    await Bun.sleep(0);
    expect([loads, posts]).toEqual([2, 1]);
    expect(turns).toEqual(["msg-assistant"]);
    scheduled.shift()?.();
    await Bun.sleep(0);
    expect([loads, posts]).toEqual([2, 2]);
    expect(turns).toEqual(["msg-assistant"]);
    expect(reporter.pending()).toBe(0);
  });

  it("still reports the turn when the message never loads", async () => {
    const turns: unknown[] = [];
    const scheduled: Array<() => void> = [];
    const reporter = createStepReporter(async () => [], (_step, assistant) => turns.push(assistant), async () => true, (callback) => scheduled.push(callback), 2);
    reporter.deliver(step);
    await Bun.sleep(0);
    expect(turns).toEqual([]);
    scheduled.shift()?.();
    await Bun.sleep(0);
    expect(turns).toEqual([null]);
    expect(reporter.pending()).toBe(0);
  });
});

describe("repository attribution", () => {
  it("names the canonical checkout", () => {
    expect(repoName("/home/u/projects/mimir")).toBe("mimir");
    expect(repoName("C:\\Users\\u\\projects\\mimir\\")).toBe("mimir");
    expect(repoName("/")).toBeNull();
    expect(repoName("")).toBeNull();
    expect(repoName(undefined)).toBeNull();
  });

  it("attributes only locations under version control", async () => {
    const at = (vcs: unknown) => ({ location: { directory: "/w/mimir/src", project: { id: "p", canonical: "/w/mimir" } }, vcs: { get: async () => vcs } }) as never;
    expect(await resolveRepo(at({ data: { provider: "git", branch: {} } }))).toBe("mimir");
    expect(await resolveRepo(at({ provider: "git", branch: {} }))).toBe("mimir");
    expect(await resolveRepo(at({ data: { branch: {} } }))).toBeNull();
    expect(await resolveRepo({ location: { directory: "/", project: { id: "p", canonical: "/w/mimir" } }, vcs: { get: async () => { throw new Error("no vcs"); } } } as never)).toBeNull();
    expect(await resolveRepo({ location: { directory: "/", project: { id: "p", canonical: "/w/mimir" } } } as never)).toBeNull();
  });
});

describe("createDeliveryQueue", () => {
  it("retries failed delivery and suppresses the same pending exchange", async () => {
    let attempts = 0;
    const scheduled: Array<() => void> = [];
    const queue = createDeliveryQueue(async () => ++attempts >= 2, (callback) => scheduled.push(callback));
    const event = { version: 1 as const, kind: "turn" as const, session_id: "ses-1", harness: "opencode", ts: new Date().toISOString(), turn: { exchange_id: "msg-1" } };
    queue.deliver(event);
    queue.deliver(event);
    await Bun.sleep(0);
    expect(attempts).toBe(1);
    expect(queue.pending()).toBe(1);
    scheduled.shift()?.();
    await Bun.sleep(0);
    expect(attempts).toBe(2);
    expect(queue.pending()).toBe(0);
  });
});

describe("createActivityTracker", () => {
  it("stops heartbeats when the active session is deleted", () => {
    let now = 1_000;
    const activity = createActivityTracker(() => now);
    activity.touch("ses-1");
    expect(activity.active()).toBe("ses-1");
    activity.clear("ses-1");
    expect(activity.active()).toBeNull();
    activity.touch("ses-2");
    now += 5 * 60_000;
    expect(activity.active()).toBeNull();
  });
});

describe("postEvent", () => {
  it("treats non-2xx responses and transport failures as unsuccessful", async () => {
    const event = { version: 1 as const, kind: "heartbeat" as const, session_id: "ses-1", harness: "opencode", ts: new Date().toISOString() };
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    expect(await postEvent({ url: "https://mimir.example", token: "tok" }, event)).toBe(false);
    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await postEvent({ url: "https://mimir.example", token: "tok" }, event)).toBe(false);
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    expect(await postEvent({ url: "https://mimir.example", token: "tok" }, event)).toBe(true);
  });
});

describe("postDirectExchange", () => {
  it("contains non-2xx and transport failures", async () => {
    const exchange = buildDirectExchange(step, messages)!;
    globalThis.fetch = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    expect(await postDirectExchange({ url: "https://mimir.example", token: "tok" }, "s", exchange, null)).toBe(false);
    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await postDirectExchange({ url: "https://mimir.example", token: "tok" }, "s", exchange, null)).toBe(false);
  });
});
