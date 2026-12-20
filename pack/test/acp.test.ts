import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PiAcpAgent } from "../lib/acp/agent.ts";
import { PiAcpSession, toUsageUpdate, type ClientUpdateSupport } from "../lib/acp/session.ts";
import { PiRpcProcess, PiRpcTimeoutError } from "../lib/acp/pi-rpc/process.ts";
import { API_KEY_METHOD, BROWSER_SIGN_IN, KEY_REJECTED_MESSAGE, configureAcp, forgetKeyChecks, requireApiKey } from "../lib/acp/nusacode.ts";
import { PastedRedirects, signInForAcp, type SignInClient } from "../lib/acp/sign-in.ts";
import { COST_STATUS_KEY, MODE_STATUS_KEY, costStatus, parseCostStatus } from "../lib/acp/status.ts";
import { forgetApiKey, hasApiKey, saveApiKey, savedApiKey } from "../lib/credentials.ts";

const root = join(import.meta.dirname, "..", "..");
const launcher = join(root, "bin", "nusacode.js");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

type Update = { sessionId: string; update: Record<string, unknown> };

/** The client side, recording what the server sends it. */
function fakeClient() {
  const updates: Update[] = [];
  const elicitations: Record<string, unknown>[] = [];
  const completed: string[] = [];
  let answer: (params: Record<string, unknown>) => Promise<Record<string, unknown>> = async () => ({ action: "accept" });
  return {
    updates,
    elicitations,
    completed,
    answerWith(next: typeof answer) {
      answer = next;
    },
    async sessionUpdate(params: Update) {
      updates.push(params);
    },
    async requestPermission() {
      return { outcome: { outcome: "cancelled" } };
    },
    async createElicitation(params: Record<string, unknown>) {
      elicitations.push(params);
      return answer(params);
    },
    async completeElicitation(params: { elicitationId: string }) {
      completed.push(params.elicitationId);
    },
  };
}

/**
 * Stands in for NusaGate's balance endpoint, which the server asks whether a key is good.
 * Returns the keys it was asked about, from their Authorization headers.
 */
function gateway(t: { after(fn: () => void): void }, answer: (key: string) => Response | Promise<Response> = () => Response.json({ balance: 1000 })) {
  const original = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const key = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    asked.push(key);
    return answer(key);
  }) as typeof fetch;
  forgetKeyChecks();
  t.after(() => {
    globalThis.fetch = original;
    forgetKeyChecks();
  });
  return asked;
}

/**
 * A temp NusaCode home, configured as the server's, with NUSAGATE_API_KEY out of the way.
 * NusaGate is stubbed to accept every key, so no test reaches the network.
 */
function home(t: { after(fn: () => void): void }, key?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nusacode-acp-"));
  const saved = process.env.NUSAGATE_API_KEY;
  delete process.env.NUSAGATE_API_KEY;
  if (key) process.env.NUSAGATE_API_KEY = key;
  configureAcp({ home: dir });
  gateway(t);
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.NUSAGATE_API_KEY;
    else process.env.NUSAGATE_API_KEY = saved;
  });
  return dir;
}

/** What an auth_required error from the server should look like. */
const authRequiredWith = (message: string) => (err: { code?: number; message?: string; data?: { authMethods?: { id: string }[] } }) => {
  assert.equal(err.code, -32000);
  // The SDK puts "Authentication required: " in front.
  assert.ok(err.message?.endsWith(message), err.message);
  assert.deepEqual(err.data?.authMethods?.map((m) => m.id), [BROWSER_SIGN_IN, API_KEY_METHOD]);
  return true;
};

/** A session's pi process, answering RPC calls from canned data. */
function fakeProc(opts: { models?: unknown[]; model?: unknown } = {}) {
  const handlers: Array<(ev: Record<string, unknown>) => void> = [];
  const calls: unknown[][] = [];
  let model = opts.model ?? { provider: "nusagate", id: "deepseek-v4.1-flash", name: "DeepSeek" };
  const proc = {
    calls,
    emit(ev: Record<string, unknown>) {
      for (const handler of handlers) handler(ev);
    },
    onEvent(handler: (ev: Record<string, unknown>) => void) {
      handlers.push(handler);
      return () => {};
    },
    onExit() {
      return () => {};
    },
    async getState() {
      return { sessionId: "s1", thinkingLevel: "medium", model };
    },
    async getAvailableModels() {
      return { models: opts.models ?? [model] };
    },
    async getAvailableThinkingLevels() {
      return ["off", "medium"];
    },
    async setModel(provider: string, id: string) {
      calls.push(["setModel", provider, id]);
      model = { provider, id, name: id };
    },
    async prompt(message: string) {
      calls.push(["prompt", message]);
      return "handled";
    },
    async getSessionStats() {
      return { contextUsage: { tokens: 100, contextWindow: 1000 }, cost: 0 };
    },
    async getCommands() {
      return { commands: [] };
    },
    async sendExtensionUiResponse() {},
    dispose() {},
  };
  return proc;
}

function agentWith(client: ReturnType<typeof fakeClient>, proc: ReturnType<typeof fakeProc>) {
  const agent = new PiAcpAgent(client as never);
  const created: string[] = [];
  (agent as unknown as { sessions: unknown }).sessions = {
    async create(params: { cwd: string; clientUpdates?: ClientUpdateSupport }) {
      created.push(params.cwd);
      return new PiAcpSession({
        sessionId: "s1",
        cwd: params.cwd,
        mcpServers: [],
        proc: proc as never,
        conn: client as never,
        announced: false,
        clientUpdates: params.clientUpdates,
      });
    },
    close() {},
    maybeGet() {
      return undefined;
    },
    disposeAll() {},
  };
  return { agent, created };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("initialize names NusaCode and offers NusaGate sign-in and the API key variable", async (t) => {
  home(t);
  const { agent } = agentWith(fakeClient(), fakeProc());
  const init = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as never);
  assert.deepEqual(init.agentInfo, { name: "nusacode", title: "NusaCode", version });
  assert.deepEqual(
    init.authMethods?.map((method) => method.id),
    [BROWSER_SIGN_IN, API_KEY_METHOD],
  );
  const env = init.authMethods?.[1] as unknown as { type: string; vars: { name: string; secret: boolean }[] };
  assert.equal(env.type, "env_var");
  assert.deepEqual(env.vars.map((v) => [v.name, v.secret]), [["NUSAGATE_API_KEY", true]]);
  assert.deepEqual(init.agentCapabilities?.auth, { logout: {} });
});

test("session/new without a key fails with auth_required before starting NusaCode", async (t) => {
  home(t);
  const { agent, created } = agentWith(fakeClient(), fakeProc());
  await assert.rejects(agent.newSession({ cwd: root, mcpServers: [] }), (err: { code?: number; data?: { authMethods?: { id: string }[] } }) => {
    assert.equal(err.code, -32000);
    assert.deepEqual(err.data?.authMethods?.map((m) => m.id), [BROWSER_SIGN_IN, API_KEY_METHOD]);
    return true;
  });
  assert.deepEqual(created, [], "no process was started");
});

test("a key from the environment or auth.json lets a session start", async (t) => {
  home(t, "nsk_env");
  const { agent, created } = agentWith(fakeClient(), fakeProc());
  const session = await agent.newSession({ cwd: root, mcpServers: [] });
  assert.equal(session.sessionId, "s1");
  assert.deepEqual(created, [root]);

  const dir = mkdtempSync(join(tmpdir(), "nusacode-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(hasApiKey(dir, {}), false);
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ nusagate: { type: "oauth", access: "nsk_login", refresh: "x", expires: 1 } }));
  assert.equal(savedApiKey(dir), "nsk_login", "pi's /login shape counts");
  assert.equal(hasApiKey(dir, {}), true);
});

test("a key NusaGate accepts opens a session, and is only asked about once", async (t) => {
  home(t, "nsk_good");
  const asked = gateway(t);
  const { agent, created } = agentWith(fakeClient(), fakeProc());
  await agent.newSession({ cwd: root, mcpServers: [] });
  await agent.newSession({ cwd: root, mcpServers: [] });
  await agent.authenticate({ methodId: API_KEY_METHOD });
  assert.deepEqual(asked, ["nsk_good"], "the second session and authenticate used the cached answer");
  assert.equal(created.length, 2);
});

test("a key NusaGate rejects gets auth_required on session/new and authenticate, before any process starts", async (t) => {
  home(t, "ngk_definitely_not_valid");
  const asked = gateway(t, () => new Response("{}", { status: 401 }));
  const { agent, created } = agentWith(fakeClient(), fakeProc());
  await assert.rejects(agent.newSession({ cwd: root, mcpServers: [] }), authRequiredWith(KEY_REJECTED_MESSAGE));
  await assert.rejects(agent.authenticate({ methodId: API_KEY_METHOD }), authRequiredWith(KEY_REJECTED_MESSAGE));
  assert.deepEqual(created, [], "no process was started");
  assert.equal(asked.length, 1, "the rejection is remembered for a while");
});

test("a rejected key is asked about again after 30 seconds", async (t) => {
  home(t, "nsk_new");
  let status = 403;
  const asked = gateway(t, () => new Response("{}", { status }));
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  await assert.rejects(requireApiKey(), { code: -32000 });
  status = 200;
  t.mock.timers.tick(29_000);
  await assert.rejects(requireApiKey(), { code: -32000 });
  t.mock.timers.tick(2_000);
  await requireApiKey();
  assert.equal(asked.length, 2);
});

test("when NusaGate can't be reached the session starts anyway, and the next one asks again", async (t) => {
  home(t, "nsk_offline");
  const logged: string[] = [];
  const asked = gateway(t, () => {
    throw new TypeError("fetch failed");
  });
  await requireApiKey(process.env, (line) => logged.push(line));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /couldn't reach NusaGate/);

  gateway(t, () => new Response("bad gateway", { status: 502 }));
  await requireApiKey(process.env, (line) => logged.push(line));
  assert.equal(logged.length, 2, "a 5xx is NusaGate's problem, not the key's");
  assert.deepEqual(asked, ["nsk_offline"]);
});

test("the key pi will send is the one checked: auth.json before the environment", async (t) => {
  const dir = home(t, "nsk_env");
  saveApiKey(dir, "nsk_saved");
  const asked = gateway(t);
  await requireApiKey();
  assert.deepEqual(asked, ["nsk_saved"]);
});

test("a key from browser sign-in is trusted without asking NusaGate again", async (t) => {
  const dir = home(t);
  const asked = gateway(t, () => new Response("{}", { status: 401 }));
  await signInForAcp({
    client: fakeClient() as unknown as SignInClient,
    requestId: 1,
    elicitation: { url: false, form: false },
    pasted: new PastedRedirects(),
    home: dir,
    open: () => {},
    log: () => {},
    signIn: async () => "nsk_fresh",
  });
  await requireApiKey();
  assert.deepEqual(asked, []);
});

test("only NusaGate models are offered, and a session on another provider moves to the default", async (t) => {
  const dir = home(t, "nsk_env");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "nusagate", defaultModel: "kimi-k3" }));
  const proc = fakeProc({
    model: { provider: "anthropic", id: "claude", name: "Claude" },
    models: [
      { provider: "nusagate", id: "deepseek-v4.1-flash", name: "DeepSeek" },
      { provider: "anthropic", id: "claude", name: "Claude" },
      { provider: "nusagate", id: "kimi-k3", name: "Kimi" },
      { provider: "nusagate", id: "unknown", name: "unknown" },
      { provider: "nusagate", id: "solar-embedding-2-large", name: "Solar Embedding" },
    ],
  });
  const { agent } = agentWith(fakeClient(), proc);
  const session = await agent.newSession({ cwd: root, mcpServers: [] });
  assert.deepEqual(proc.calls[0], ["setModel", "nusagate", "kimi-k3"]);
  assert.deepEqual(
    session.models?.availableModels.map((m) => m.modelId),
    ["nusagate/deepseek-v4.1-flash", "nusagate/kimi-k3"],
  );
  assert.equal(session.models?.currentModelId, "nusagate/kimi-k3");

  (agent as unknown as { restoreSession: () => Promise<unknown> }).restoreSession = async () => ({ proc, sessionId: "s1" });
  await assert.rejects(
    agent.setSessionConfigOption({ sessionId: "s1", configId: "model", value: "anthropic/claude" } as never),
    (err: { code?: number; data?: unknown }) => err.code === -32602 && /Unknown modelId/.test(String(err.data)),
  );
});

test("session/new with no NusaGate model at all asks for sign-in", async (t) => {
  home(t, "nsk_env");
  const { agent } = agentWith(fakeClient(), fakeProc({ models: [{ provider: "anthropic", id: "claude" }], model: null }));
  await assert.rejects(agent.newSession({ cwd: root, mcpServers: [] }), { code: -32000 });
});

test("usage_update carries the meter's rupiah, and only once there is some", () => {
  const stats = { contextUsage: { tokens: 5000, contextWindow: 1_000_000 }, cost: 0.5 };
  assert.deepEqual(toUsageUpdate(stats), { sessionUpdate: "usage_update", used: 5000, size: 1_000_000 }, "pi's dollars are ignored");
  assert.deepEqual(toUsageUpdate(stats, { idr: 0, minimum: false }), { sessionUpdate: "usage_update", used: 5000, size: 1_000_000 });
  assert.deepEqual(toUsageUpdate(stats, { idr: 1234, minimum: false }), {
    sessionUpdate: "usage_update",
    used: 5000,
    size: 1_000_000,
    cost: { amount: 1234, currency: "IDR" },
  });
  assert.deepEqual(toUsageUpdate(stats, { idr: 6, minimum: true })?.cost, {
    amount: 6,
    currency: "IDR",
    _meta: { nusacode: { minimum: true } },
  });
  assert.equal(toUsageUpdate({ contextUsage: { tokens: null, contextWindow: 10 } }, { idr: 5, minimum: false }), null);
  // The balance shows even before anything was spent.
  assert.deepEqual(toUsageUpdate(stats, { idr: 0, minimum: false, balanceIdr: 250_000 }), {
    sessionUpdate: "usage_update",
    used: 5000,
    size: 1_000_000,
    _meta: { nusacode: { balance: { amount: 250_000, currency: "IDR" } } },
  });

  assert.deepEqual(parseCostStatus(costStatus({ idr: 1234.4, minimum: true })), { idr: 1234, minimum: true });
  assert.deepEqual(parseCostStatus(costStatus({ idr: 0, minimum: false, balanceIdr: 250_000.4 })), {
    idr: 0,
    minimum: false,
    balanceIdr: 250_000,
  });
  assert.equal(parseCostStatus("Rp 1.234"), null);
  assert.equal(parseCostStatus(undefined), null);
});

test("a session reports the meter's cost status as usage_update, and plan.ts's mode as its mode", async () => {
  const client = fakeClient();
  const proc = fakeProc();
  const session = new PiAcpSession({ sessionId: "s1", cwd: root, mcpServers: [], proc: proc as never, conn: client as never });
  proc.emit({ type: "extension_ui_request", id: "1", method: "setStatus", statusKey: COST_STATUS_KEY, statusText: costStatus({ idr: 42, minimum: false }) });
  proc.emit({ type: "extension_ui_request", id: "2", method: "setStatus", statusKey: "nusa-meter", statusText: "nusa · Rp 42" });
  proc.emit({ type: "extension_ui_request", id: "3", method: "setStatus", statusKey: MODE_STATUS_KEY, statusText: "ask" });
  await settle();
  const kinds = client.updates.map((u) => u.update);
  assert.deepEqual(kinds.find((u) => u.sessionUpdate === "usage_update")?.cost, { amount: 42, currency: "IDR" });
  assert.deepEqual(kinds.filter((u) => u.sessionUpdate === "current_mode_update"), [{ sessionUpdate: "current_mode_update", currentModeId: "ask" }]);
  assert.equal(session.planMode, "ask");
});

test("a sub-agent's queued update reaches the client as rawOutput, before any child output", async () => {
  const client = fakeClient();
  const proc = fakeProc();
  new PiAcpSession({ sessionId: "s1", cwd: root, mcpServers: [], proc: proc as never, conn: client as never });
  const details = { agent: "explorer", model: "nusagate/deepseek-v4.1-flash", tools: ["read", "grep"], state: "queued" };
  proc.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "task", args: { prompt: "x" } });
  proc.emit({
    type: "tool_execution_update",
    toolCallId: "call-1",
    toolName: "task",
    partialResult: { content: [{ type: "text", text: "explorer: waiting for a free slot" }], details },
  });
  await settle();
  const update = client.updates.map((u) => u.update).find((u) => u.sessionUpdate === "tool_call_update");
  assert.equal(update?.status, "in_progress");
  assert.deepEqual((update?.rawOutput as { details?: unknown } | undefined)?.details, details);
  assert.deepEqual(update?.content, [{ type: "content", content: { type: "text", text: "explorer: waiting for a free slot" } }]);
});

test("session/set_mode runs /plan quietly and rejects modes NusaCode doesn't have", async (t) => {
  home(t, "nsk_env");
  const client = fakeClient();
  const proc = fakeProc();
  const session = new PiAcpSession({ sessionId: "s1", cwd: root, mcpServers: [], proc: proc as never, conn: client as never });
  // plan.ts answers /plan with a notice, which must not show up as a reply.
  proc.prompt = async (message: string) => {
    proc.calls.push(["prompt", message]);
    proc.emit({ type: "extension_ui_request", id: "n", method: "notify", message: "Plan mode is on" });
    return "handled";
  };
  const { agent } = agentWith(client, proc);
  (agent as unknown as { restoreSession: () => Promise<unknown> }).restoreSession = async () => session;

  await agent.setSessionMode({ sessionId: "s1", modeId: "plan" });
  await settle();
  assert.deepEqual(proc.calls, [["prompt", "/plan plan"]]);
  assert.equal(session.planMode, "plan");
  assert.deepEqual(
    client.updates.map((u) => u.update.sessionUpdate),
    ["current_mode_update"],
  );

  await agent.setSessionMode({ sessionId: "s1", modeId: "default" });
  assert.deepEqual(proc.calls.at(-1), ["prompt", "/plan off"]);
  await assert.rejects(
    agent.setSessionMode({ sessionId: "s1", modeId: "medium" }),
    (err: { code?: number; data?: unknown }) => err.code === -32602 && /Unknown modeId/.test(String(err.data)),
  );
});

test("browser sign-in shows the consent page through the client and saves the key like /setup", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nusacode-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ other: { type: "api_key", key: "keep" } }));
  const client = fakeClient();
  const opened: string[] = [];
  await signInForAcp({
    client: client as unknown as SignInClient,
    requestId: 7,
    elicitation: { url: true, form: false },
    pasted: new PastedRedirects(),
    home: dir,
    open: (url) => opened.push(url),
    log: () => {},
    signIn: async (show) => {
      show("https://nusagate.com/dashboard/connect?x=1");
      await settle();
      return "nsk_signed_in";
    },
  });
  assert.equal(client.elicitations.length, 1);
  assert.equal(client.elicitations[0].mode, "url");
  assert.equal(client.elicitations[0].requestId, 7);
  assert.equal(client.elicitations[0].url, "https://nusagate.com/dashboard/connect?x=1");
  assert.deepEqual(client.completed, [client.elicitations[0].elicitationId]);
  assert.deepEqual(opened, [], "the client opened it, not us");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")), {
    other: { type: "api_key", key: "keep" },
    nusagate: { type: "api_key", key: "nsk_signed_in" },
  });
});

test("without URL elicitation the browser is opened here, and a pasted redirect can finish the sign-in", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nusacode-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const client = fakeClient();
  const pasted = new PastedRedirects();
  const opened: string[] = [];
  let manualGot: string | undefined;
  await signInForAcp({
    client: client as unknown as SignInClient,
    requestId: 1,
    elicitation: { url: false, form: false },
    pasted,
    home: dir,
    open: (url) => opened.push(url),
    log: () => {},
    signIn: async (show, opts) => {
      show("https://nusagate.com/dashboard/connect");
      const manual = opts?.manual?.();
      assert.equal(pasted.give("http://127.0.0.1:9/callback?code=c&state=s"), true);
      manualGot = await manual;
      return "nsk_pasted";
    },
  });
  assert.deepEqual(opened, ["https://nusagate.com/dashboard/connect"]);
  assert.equal(manualGot, "http://127.0.0.1:9/callback?code=c&state=s");
  assert.equal(savedApiKey(dir), "nsk_pasted");
  assert.equal(pasted.give("late"), false, "nobody is waiting any more");
});

test("a declined consent page cancels the sign-in with auth_required", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nusacode-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const client = fakeClient();
  client.answerWith(async () => ({ action: "decline" }));
  await assert.rejects(
    signInForAcp({
      client: client as unknown as SignInClient,
      requestId: 1,
      elicitation: { url: true, form: false },
      pasted: new PastedRedirects(),
      home: dir,
      log: () => {},
      signIn: (show, opts) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("Sign-in cancelled")));
          show("https://nusagate.com/dashboard/connect");
        }),
    }),
    (err: { code?: number; message?: string }) => err.code === -32000 && /cancelled/.test(err.message ?? ""),
  );
  assert.equal(savedApiKey(dir), null);
});

test("logout forgets the saved key and nothing else", async (t) => {
  const dir = home(t);
  saveApiKey(dir, "nsk_saved");
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")), other: { type: "api_key", key: "keep" } }));
  const { agent } = agentWith(fakeClient(), fakeProc());
  await agent.logout();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")), { other: { type: "api_key", key: "keep" } });
  assert.equal(forgetApiKey(dir), true, "forgetting twice is fine");
});

test("`nusacode acp` speaks ACP on stdio and asks for sign-in when there is no key", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nusacode-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { NUSAGATE_API_KEY: _key, ...env } = process.env;
  const child = spawn(process.execPath, [launcher, "acp"], { env: { ...env, NUSACODE_HOME: dir }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const replies = new Map<number, (msg: Record<string, unknown>) => void>();
  const stray: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      replies.get(msg.id)?.(msg);
    } catch {
      stray.push(line);
    }
  });
  const call = (id: number, method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      replies.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const init = await call(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.deepEqual((init.result as { agentInfo: unknown }).agentInfo, { name: "nusacode", title: "NusaCode", version });
  const created = await call(2, "session/new", { cwd: root, mcpServers: [] });
  assert.equal((created.error as { code: number }).code, -32000);
  assert.deepEqual(stray, [], "nothing but protocol on stdout");
});

/** pi's events for an attempt that timed out, was retried, and then answered "ok". */
function retriedReply(proc: ReturnType<typeof fakeProc>) {
  proc.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "Request timed out." });
  proc.emit({ type: "message_start", message: { role: "assistant" } });
  proc.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
  proc.emit({ type: "auto_retry_end", success: true, attempt: 1 });
}

const answerText = (client: ReturnType<typeof fakeClient>) =>
  client.updates
    .filter((u) => u.update.sessionUpdate === "agent_message_chunk")
    .map((u) => (u.update.content as { text: string }).text)
    .join("");

test("retry notices never end up in the answer, even for a client without notices", async () => {
  const client = fakeClient();
  const proc = fakeProc();
  new PiAcpSession({ sessionId: "s1", cwd: root, mcpServers: [], proc: proc as never, conn: client as never });
  retriedReply(proc);
  await settle();
  assert.equal(answerText(client), "ok");
  const thoughts = client.updates.filter((u) => u.update.sessionUpdate === "agent_thought_chunk").map((u) => u.update);
  assert.deepEqual(
    thoughts.map((u) => (u.content as { text: string }).text.trim()),
    ["Retrying (attempt 1/3, waiting 2s)... Request timed out.", "Retry finished, resuming."],
  );
  assert.deepEqual(thoughts[0]._meta, { nusacode: { notice: "retry" } });
});

test("a client that advertises notices and compaction gets those updates instead", async (t) => {
  home(t, "nsk_env");
  const client = fakeClient();
  const proc = fakeProc();
  const { agent } = agentWith(client, proc);
  await agent.initialize({ protocolVersion: 1, clientCapabilities: { session: { notices: {}, compaction: {} } } } as never);
  await agent.newSession({ cwd: root, mcpServers: [] });
  await settle();
  client.updates.length = 0;

  retriedReply(proc);
  proc.emit({ type: "compaction_start", reason: "threshold" });
  proc.emit({ type: "compaction_end", reason: "threshold", result: { summary: "Fixed the login bug." }, aborted: false, willRetry: false });
  proc.emit({ type: "compaction_start", reason: "overflow" });
  proc.emit({ type: "compaction_end", reason: "overflow", result: undefined, aborted: false, willRetry: false, errorMessage: "boom" });
  await settle();

  assert.equal(answerText(client), "ok");
  assert.equal(client.updates.filter((u) => u.update.sessionUpdate === "agent_thought_chunk").length, 0);
  assert.deepEqual(
    client.updates.filter((u) => u.update.sessionUpdate === "notice").map((u) => u.update),
    [
      {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Retrying (attempt 1/3, waiting 2s)...",
        description: "Request timed out.",
        _meta: { nusacode: { notice: "retry" } },
      },
      { sessionUpdate: "notice", severity: "info", title: "Retry finished, resuming.", _meta: { nusacode: { notice: "retry" } } },
    ],
  );
  assert.deepEqual(
    client.updates.filter((u) => u.update.sessionUpdate === "compaction_update").map((u) => u.update),
    [
      { sessionUpdate: "compaction_update", compactionId: "compaction-1", status: "in_progress" },
      {
        sessionUpdate: "compaction_update",
        compactionId: "compaction-1",
        status: "completed",
        summary: [{ type: "text", text: "Fixed the login bug." }],
      },
      { sessionUpdate: "compaction_update", compactionId: "compaction-2", status: "in_progress" },
      { sessionUpdate: "compaction_update", compactionId: "compaction-2", status: "failed", error: "boom" },
    ],
  );
});

/** One prompt turn whose final assistant message says `answer`, settled the way pi settles it. */
async function answeredTurn(session: PiAcpSession, proc: ReturnType<typeof fakeProc>, answer: string) {
  proc.prompt = async (message: string) => {
    proc.calls.push(["prompt", message]);
    proc.emit({ type: "agent_start" });
    return "started";
  };
  const done = session.prompt("Add a sub-agent panel");
  await settle();
  proc.emit({ type: "message_start", message: { role: "assistant" } });
  if (answer) proc.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: answer } });
  proc.emit({ type: "message_end", message: { role: "assistant", content: answer ? [{ type: "text", text: answer }] : [], stopReason: "stop" } });
  proc.emit({ type: "agent_settled" });
  return done;
}

test("a plan-mode answer also goes out as a markdown plan_update, once per turn, to a client that shows plans", async () => {
  const plan = "Here is the plan.\n\n1. Add the tab\n2. Read the events";
  const planUpdates = (client: ReturnType<typeof fakeClient>) =>
    client.updates.filter((u) => u.update.sessionUpdate === "plan_update").map((u) => u.update);
  const sessionIn = (mode: string, plans: boolean) => {
    const client = fakeClient();
    const proc = fakeProc();
    const session = new PiAcpSession({
      sessionId: "s1",
      cwd: root,
      mcpServers: [],
      proc: proc as never,
      conn: client as never,
      clientUpdates: { notices: false, compaction: false, plans },
    });
    proc.emit({ type: "extension_ui_request", id: "m", method: "setStatus", statusKey: MODE_STATUS_KEY, statusText: mode });
    return { client, proc, session };
  };

  const planning = sessionIn("plan", true);
  assert.equal(await answeredTurn(planning.session, planning.proc, plan), "end_turn");
  const [update, ...rest] = planUpdates(planning.client);
  assert.deepEqual(rest, []);
  assert.equal((update?.plan as { type: string }).type, "markdown");
  assert.equal((update?.plan as { content: string }).content, plan);
  assert.match((update?.plan as { planId: string }).planId, /^plan-/);
  // The answer still streams as usual, for clients that show only messages.
  assert.equal(answerText(planning.client), plan);
  // A revised plan in the next turn is a plan of its own.
  await answeredTurn(planning.session, planning.proc, "1. Add the tab first");
  const ids = planUpdates(planning.client).map((u) => (u.plan as { planId: string }).planId);
  assert.equal(new Set(ids).size, 2);

  const silent = [sessionIn("off", true), sessionIn("ask", true), sessionIn("plan", false)];
  for (const { client, proc, session } of silent) {
    await answeredTurn(session, proc, plan);
    assert.deepEqual(planUpdates(client), []);
  }
  const empty = sessionIn("plan", true);
  await answeredTurn(empty.session, empty.proc, "");
  assert.deepEqual(planUpdates(empty.client), []);
});

test("initialize remembers whether the client shows plans", async (t) => {
  home(t, "nsk_env");
  const client = fakeClient();
  const { agent } = agentWith(client, fakeProc());
  await agent.initialize({ protocolVersion: 1, clientCapabilities: { plan: {} } } as never);
  assert.equal((agent as unknown as { clientUpdates: ClientUpdateSupport }).clientUpdates.plans, true);
  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as never);
  assert.equal((agent as unknown as { clientUpdates: ClientUpdateSupport }).clientUpdates.plans, false);
});

test("session/set_mode gives up with a clear error when pi never answers /plan", async () => {
  const client = fakeClient();
  const proc = fakeProc();
  const session = new PiAcpSession({ sessionId: "s1", cwd: root, mcpServers: [], proc: proc as never, conn: client as never });
  // The reply is lost, as when /plan lands while pi emits agent_settled: only the timeout ends the wait.
  let reportMode = false;
  proc.prompt = (async (message: string, _images: unknown[], opts?: { timeoutMs?: number }) => {
    proc.calls.push(["prompt", message, opts?.timeoutMs]);
    if (reportMode) proc.emit({ type: "extension_ui_request", id: "m", method: "setStatus", statusKey: MODE_STATUS_KEY, statusText: "plan" });
    await new Promise((resolve) => setTimeout(resolve, opts?.timeoutMs ?? 0));
    throw new PiRpcTimeoutError(`pi prompt timed out after ${opts?.timeoutMs}ms`);
  }) as never;

  await assert.rejects(session.setPlanMode("plan", 20), (err: { code?: number; message?: string }) => {
    assert.equal(err.code, -32603);
    assert.match(err.message ?? "", /did not confirm the switch to plan mode/);
    return true;
  });
  assert.equal(session.planMode, "off");
  assert.deepEqual(proc.calls.at(-1), ["prompt", "/plan plan", 20]);

  // When plan.ts did report the new mode, the switch went through and only the reply was lost.
  reportMode = true;
  await session.setPlanMode("plan", 20);
  assert.equal(session.planMode, "plan");
});

test("a pi RPC request with a timeout rejects with PiRpcTimeoutError and forgets the request", async (t) => {
  // A pi that reads commands and never answers.
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  const Ctor = PiRpcProcess as unknown as new (child: unknown) => PiRpcProcess;
  const proc = new Ctor(child);
  await assert.rejects(proc.prompt("/plan plan", [], { timeoutMs: 20 }), PiRpcTimeoutError);
  assert.equal((proc as unknown as { pending: Map<string, unknown> }).pending.size, 0);
});
