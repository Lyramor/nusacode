// Adapted from pi-acp src/pi-rpc/command.ts (MIT, see NOTICE).
// NusaCode: a session always runs NusaCode's own launcher with the node that runs this server, so
// there is no `pi` to look up on PATH, no Windows .cmd shim to quote and no PI_ACP_PI_COMMAND.
export { nusacodeCommand } from '../nusacode.ts'

export function piNotFoundMessage(cmd: string): string {
  return `Could not start NusaCode (command: ${cmd}). Reinstall it with \`npm install -g nusacode\`, then try again.`
}
