// Adapted from pi-acp src/acp/auth.ts (MIT, see NOTICE).
// NusaCode: pi-acp offered one terminal method that started `pi` for its /login. NusaCode offers
// browser sign-in and an API key variable instead; both are defined in nusacode.ts.
import type { AuthMethod } from '@agentclientprotocol/sdk/unstable'
import { authMethods } from './nusacode.ts'

export function getAuthMethods(_opts?: { supportsTerminalAuthMeta?: boolean }): AuthMethod[] {
  return authMethods()
}
