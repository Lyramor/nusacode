// Adapted from pi-acp src/acp/auth-required.ts (MIT, see NOTICE).
// NusaCode: the error offers NusaGate sign-in, with NusaCode's wording.
import type { RequestError } from '@agentclientprotocol/sdk/unstable'
import { authRequired } from './nusacode.ts'

/**
 * Best-effort detection of missing credentials / not-configured errors from pi/providers.
 *
 * We can't do a full provider-specific check here, so we look for common substrings.
 */
export function maybeAuthRequiredError(err: unknown): RequestError | null {
  const msg = String((err as any)?.message ?? err ?? '')
  const s = msg.toLowerCase()

  const patterns = [
    'api key',
    'apikey',
    'missing key',
    'no key',
    'not configured',
    'unauthorized',
    'authentication',
    'permission denied',
    'forbidden',
    '401',
    '403'
  ]

  const hit = patterns.some(p => s.includes(p))
  if (!hit) return null

  return authRequired()
}
