/**
 * What makes the vendored pi-acp NusaCode's ACP server: where NusaCode lives, how a session's
 * process starts, how you sign in, and which models a client sees. It is kept out of the
 * vendored files so their diff against pi-acp stays small enough to read.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RequestError, type AuthMethod } from "@agentclientprotocol/sdk/unstable";
import { API_KEY_ENV, PROVIDER, activeApiKey, verifyApiKey } from "../credentials.ts";
import { ACP_ENV } from "./status.ts";

export { PROVIDER };

export type AcpOptions = {
  /** bin/nusacode.js: each session runs it in RPC mode, so it gets the same patched pi and pack. */
  launcher: string;
  /** NUSACODE_HOME, already resolved. */
  home: string;
  /** The package root, for package.json and CHANGELOG.md. */
  root: string;
  version: string;
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function defaults(): AcpOptions {
  let version = "0.0.0";
  try {
    version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? version;
  } catch {
    // Only reachable from a broken checkout; the version is cosmetic.
  }
  return {
    launcher: join(ROOT, "bin", "nusacode.js"),
    home: resolve(process.env.NUSACODE_HOME || join(homedir(), ".nusacode")),
    root: ROOT,
    version,
  };
}

let options: AcpOptions | null = null;

/** The launcher passes what it already worked out, so the server and its sessions agree on the home. */
export function configureAcp(next: Partial<AcpOptions>): AcpOptions {
  options = { ...defaults(), ...next };
  return options;
}

export function acpOptions(): AcpOptions {
  return (options ??= defaults());
}

export function agentInfo() {
  return { name: "nusacode", title: "NusaCode", version: acpOptions().version };
}

/** How a session's NusaCode is started: node plus the launcher, never a `pi` from PATH. */
export function nusacodeCommand(): { command: string; args: string[] } {
  return { command: process.execPath, args: [acpOptions().launcher] };
}

/** The environment a session's NusaCode runs with. */
export function sessionEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, NUSACODE_HOME: acpOptions().home, [ACP_ENV]: "1" };
}

export const BROWSER_SIGN_IN = "nusagate-browser";
export const API_KEY_METHOD = "nusagate-api-key";
const KEYS_URL = "https://nusagate.com/dashboard/keys";

/**
 * Browser sign-in is an ordinary ("agent") method: the client calls `authenticate` and this
 * server does the rest. The key method follows ACP's env_var auth RFD, which the schema in
 * @agentclientprotocol/sdk 2.15 doesn't have yet; T3 Code reads it, and clients that don't
 * know the type fall back to treating it as an agent method, whose `authenticate` then checks
 * the variable.
 */
export function authMethods(): AuthMethod[] {
  return [
    {
      id: BROWSER_SIGN_IN,
      name: "Sign in with NusaGate",
      description: "Opens nusagate.com in your browser. Approve NusaCode there and its API key is saved on this computer.",
    },
    {
      id: API_KEY_METHOD,
      name: "NusaGate API key",
      description: `Set ${API_KEY_ENV} to a key from ${KEYS_URL}.`,
      type: "env_var",
      vars: [{ name: API_KEY_ENV, label: "NusaGate API key", secret: true }],
      link: KEYS_URL,
    } as unknown as AuthMethod,
  ];
}

export const AUTH_REQUIRED_MESSAGE = `Sign in with NusaGate, or set ${API_KEY_ENV}.`;

export function authRequired(message = AUTH_REQUIRED_MESSAGE): RequestError {
  return RequestError.authRequired({ authMethods: authMethods() }, message);
}

export const KEY_REJECTED_MESSAGE = `NusaGate rejected this API key. Sign in again or set a valid ${API_KEY_ENV}.`;

/** A rejected key is asked about again after this long, in case it was only just created. */
const REJECTED_TTL_MS = 30_000;

// Keys NusaGate accepted stay accepted for the life of the process: a key revoked mid-session
// shows up as a failed prompt, which is no worse than before, and it saves a round trip per session.
const acceptedKeys = new Set<string>();
const rejectedKeys = new Map<string, number>();
const pendingChecks = new Map<string, Promise<boolean>>();

/** Browser sign-in hands over a key NusaGate has just issued, so there is nothing to ask about. */
export function trustApiKey(key: string): void {
  acceptedKeys.add(key);
  rejectedKeys.delete(key);
}

/** For tests: forget every verdict. */
export function forgetKeyChecks(): void {
  acceptedKeys.clear();
  rejectedKeys.clear();
  pendingChecks.clear();
}

const logLine = (line: string) => process.stderr.write(`${line}\n`);

/**
 * Whether NusaGate takes the key. Only a 401 or 403 counts as no: offline, a timeout or a 5xx
 * lets the session start, since refusing to work on a train would be worse than a prompt that
 * fails later. Those are not cached, so the next session asks again.
 */
async function keyAccepted(key: string, log: (line: string) => void): Promise<boolean> {
  if (acceptedKeys.has(key)) return true;
  const until = rejectedKeys.get(key);
  if (until !== undefined && Date.now() < until) return false;
  rejectedKeys.delete(key);

  // Several sessions opening at once (a client restoring its tabs) share one request.
  let pending = pendingChecks.get(key);
  if (!pending) {
    pending = verifyApiKey(key).then(({ status }) => {
      if (status === "ok") acceptedKeys.add(key);
      else if (status === "rejected") rejectedKeys.set(key, Date.now() + REJECTED_TTL_MS);
      else log("nusacode: couldn't reach NusaGate to check the API key, starting anyway");
      return status !== "rejected";
    });
    pendingChecks.set(key, pending);
    void pending.finally(() => pendingChecks.delete(key));
  }
  return pending;
}

/**
 * session/new and friends refuse to start without a key NusaGate accepts, so clients show their
 * sign-in button instead of "signed in" for a key that will fail on the first prompt.
 */
export async function requireApiKey(env: NodeJS.ProcessEnv = process.env, log = logLine): Promise<void> {
  const key = activeApiKey(acpOptions().home, env);
  if (!key) throw authRequired();
  if (!(await keyAccepted(key, log))) throw authRequired(KEY_REJECTED_MESSAGE);
}

type ModelRef = { provider?: unknown; id?: unknown };

/**
 * Only NusaGate's chat models are offered. The "unknown" placeholder pi starts on without a key is
 * not one, and neither are the embedding models NusaGate lists next to them: they cannot answer a
 * prompt, yet clients would put them in their model pickers.
 */
export function isNusagateModel(model: unknown): boolean {
  const ref = model as ModelRef | null;
  return (
    ref?.provider === PROVIDER &&
    typeof ref.id === "string" &&
    ref.id !== "" &&
    ref.id !== "unknown" &&
    !/embedding/i.test(ref.id)
  );
}

/** The model a session should switch to when pi started on another provider: the saved default, or the first. */
export function preferredModel(models: unknown[], defaultId: unknown): string | null {
  const ids = models.filter(isNusagateModel).map((model) => (model as { id: string }).id);
  if (typeof defaultId === "string" && ids.includes(defaultId)) return defaultId;
  return ids[0] ?? null;
}

/** settings.json's defaultModel, when it is a NusaGate model. */
export function defaultModelId(home = acpOptions().home): string | null {
  try {
    const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8")) as { defaultProvider?: unknown; defaultModel?: unknown };
    if (settings.defaultProvider !== undefined && settings.defaultProvider !== PROVIDER) return null;
    return typeof settings.defaultModel === "string" ? settings.defaultModel : null;
  } catch {
    return null;
  }
}
