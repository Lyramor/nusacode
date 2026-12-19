// Adapted from pi-acp src/acp/paths.ts (MIT, see NOTICE).
// NusaCode: the adapter's files live in the NusaCode home, not ~/.pi/pi-acp.
import { join } from 'node:path'
import { acpOptions } from './nusacode.ts'

/**
 * Storage owned by the ACP adapter.
 *
 * We intentionally keep this separate from the sessions NusaCode itself writes.
 */
export function getPiAcpDir(): string {
  return join(acpOptions().home, 'acp')
}

export function getPiAcpSessionMapPath(): string {
  return join(getPiAcpDir(), 'session-map.json')
}
