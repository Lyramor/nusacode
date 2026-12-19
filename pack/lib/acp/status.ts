/**
 * What the extensions tell `nusacode acp` about a session: its rupiah cost and its plan mode.
 *
 * The ACP server runs each session as a separate NusaCode in RPC mode and only sees what comes
 * over that pipe. pi forwards every `ctx.ui.setStatus` there as an `extension_ui_request`, so
 * meter.ts and plan.ts publish these values as statuses under their own keys, in a shape meant
 * for a program rather than a status bar. They do it only when the server asked for it with
 * NUSACODE_ACP=1, so the terminal never shows them.
 *
 * This file must not import the ACP SDK: the extensions load it in every session.
 */
export const ACP_ENV = "NUSACODE_ACP";
export const COST_STATUS_KEY = "nusacode-acp-cost";
export const MODE_STATUS_KEY = "nusacode-acp-mode";

export function forAcp(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ACP_ENV] === "1";
}

/**
 * The session's cost so far. `minimum` when some responses had no price, as the meter's "≥".
 * `balanceIdr` is the NusaGate wallet as the meter last fetched it, when it has; it rides along
 * because the meter already fetches it, so the ACP server needs no request of its own.
 */
export type SessionCost = { idr: number; minimum: boolean; balanceIdr?: number };

export function costStatus(cost: SessionCost): string {
  return JSON.stringify({
    idr: Math.round(cost.idr),
    minimum: cost.minimum,
    ...(cost.balanceIdr === undefined ? {} : { balanceIdr: Math.round(cost.balanceIdr) }),
  });
}

export function parseCostStatus(text: unknown): SessionCost | null {
  if (typeof text !== "string") return null;
  try {
    const value = JSON.parse(text) as { idr?: unknown; minimum?: unknown; balanceIdr?: unknown };
    if (typeof value.idr !== "number" || !Number.isFinite(value.idr) || value.idr < 0) return null;
    const balance = value.balanceIdr;
    // A wallet in debt is still a balance worth showing, so only a non-number is dropped.
    const balanceIdr = typeof balance === "number" && Number.isFinite(balance) ? balance : undefined;
    return { idr: value.idr, minimum: value.minimum === true, ...(balanceIdr === undefined ? {} : { balanceIdr }) };
  } catch {
    return null;
  }
}

/**
 * The cost as ACP's `usage_update.cost`. ISO 4217 code IDR, in whole rupiah, which is what
 * NusaGate bills in; a client that only knows USD still shows the right currency code.
 */
export function acpCost(cost: SessionCost): { amount: number; currency: string; _meta?: Record<string, unknown> } {
  return {
    amount: cost.idr,
    currency: "IDR",
    ...(cost.minimum ? { _meta: { nusacode: { minimum: true } } } : {}),
  };
}

/**
 * The wallet for `usage_update._meta.nusacode.balance`, in the same shape as the cost. ACP has no
 * field for it, so it goes under NusaCode's own `_meta` key, where a client that knows it can show it.
 */
export function acpBalance(cost: SessionCost | null): { amount: number; currency: string } | null {
  return cost?.balanceIdr === undefined ? null : { amount: cost.balanceIdr, currency: "IDR" };
}

/** plan.ts's modes, as ACP session modes. "off" is shown as the default mode. */
export type PlanMode = "off" | "plan" | "ask";

export const SESSION_MODES = [
  { id: "default", name: "Default", description: "The agent can change files and run commands" },
  { id: "plan", name: "Plan", description: "Read and search only; nothing is changed" },
  { id: "ask", name: "Ask", description: "You approve every change and command first" },
] as const;

export function modeId(mode: PlanMode): string {
  return mode === "off" ? "default" : mode;
}

/** The `/plan` argument for an ACP mode id; null for an id NusaCode doesn't have. */
export function planArgument(id: string): "off" | "plan" | "ask" | null {
  if (id === "default") return "off";
  return id === "plan" || id === "ask" ? id : null;
}

export function parseModeStatus(text: unknown): PlanMode | null {
  return text === "off" || text === "plan" || text === "ask" ? text : null;
}
