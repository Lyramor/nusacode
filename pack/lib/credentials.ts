/**
 * The NusaGate key in auth.json, where pi reads credentials. /setup and `nusacode acp`
 * write it here, and pi's own /login writes the same entry in its OAuth shape, so a key
 * saved by any of them works for all of them.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROVIDER = "nusagate";
export const API_KEY_ENV = "NUSAGATE_API_KEY";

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
