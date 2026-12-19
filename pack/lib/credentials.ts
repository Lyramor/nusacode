/**
 * The NusaGate key in auth.json, where pi reads credentials. /setup and `nusacode acp`
 * write it here, and pi's own /login writes the same entry in its OAuth shape, so a key
 * saved by any of them works for all of them.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROVIDER = "nusagate";
export const API_KEY_ENV = "NUSAGATE_API_KEY";
/** The cheapest call that needs a valid key, so it doubles as the key check. */
export const BALANCE_URL = "https://api.nusagate.com/v1/balance";
const CHECK_TIMEOUT_MS = 5_000;

export type KeyCheck = { status: "ok" | "rejected" | "unreachable"; balanceIdr?: number };

type Auth = Record<string, unknown>;

/** auth.json as an object; null when it exists but can't be parsed, so nobody overwrites it. */
function readAuth(home: string): Auth | null {
  const target = join(home, "auth.json");
  if (!existsSync(target)) return {};
  try {
    const auth = JSON.parse(readFileSync(target, "utf8"));
    return typeof auth === "object" && auth !== null && !Array.isArray(auth) ? auth : null;
  } catch {
    return null;
  }
}

function writeAuth(home: string, auth: Auth): void {
  mkdirSync(home, { recursive: true });
  const target = join(home, "auth.json");
  const temp = `${target}.tmp`;
  writeFileSync(temp, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, target);
}

/** Stores the key where pi reads credentials. Returns false rather than replace a file it can't parse. */
export function saveApiKey(home: string, key: string): boolean {
  const auth = readAuth(home);
  if (!auth) return false;
  writeAuth(home, { ...auth, [PROVIDER]: { type: "api_key", key } });
  return true;
}

/**
 * The saved NusaGate key, from either shape: `api_key` (written by /setup and `nusacode acp`)
 * or `oauth` (written by pi's /login, which keeps the key as the access token).
 */
export function savedApiKey(home: string): string | null {
  const entry = readAuth(home)?.[PROVIDER] as { type?: unknown; key?: unknown; access?: unknown } | undefined;
  const key = entry?.type === "oauth" ? entry.access : entry?.key;
  return typeof key === "string" && key.trim() ? key : null;
}

/**
 * The key pi will actually send. A key stored in auth.json owns the provider in pi, and the
 * environment is only consulted when nothing is stored, so check them in that order.
 */
export function activeApiKey(home: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return savedApiKey(home) ?? (env[API_KEY_ENV]?.trim() || null);
}

/** Whether NusaCode has a key to start with, from the environment or auth.json. */
export function hasApiKey(home: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[API_KEY_ENV]?.trim()) || savedApiKey(home) !== null;
}

/** Removes the saved key and nothing else. False when auth.json can't be parsed. */
export function forgetApiKey(home: string): boolean {
  const auth = readAuth(home);
  if (!auth) return false;
  if (!(PROVIDER in auth)) return true;
  const { [PROVIDER]: _removed, ...rest } = auth;
  writeAuth(home, rest);
  return true;
}

/**
 * Asks the balance endpoint about a key; the balance comes back too when it is there. Only a
 * 401 or 403 means the key is bad: anything else is NusaGate or the network having a moment.
 */
export async function verifyApiKey(key: string): Promise<KeyCheck> {
  try {
    const res = await fetch(process.env.NUSAGATE_BALANCE_URL || BALANCE_URL, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) return { status: "rejected" };
    if (!res.ok) return { status: "unreachable" };
    const body = (await res.json().catch(() => null)) as { balance?: unknown } | null;
    const balance = body?.balance;
    return typeof balance === "number" && Number.isFinite(balance) ? { status: "ok", balanceIdr: balance } : { status: "ok" };
  } catch {
    return { status: "unreachable" };
  }
}
