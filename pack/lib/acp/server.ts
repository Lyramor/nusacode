// Adapted from pi-acp src/index.ts (MIT, see NOTICE).
// NusaCode: a function the launcher calls (`nusacode acp`) instead of a script that runs on import,
// told where NusaCode lives; pi-acp's `--terminal-login` entry point is gone, since NusaCode signs
// in through `authenticate` (see sign-in.ts).
import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { connectPiAcpAgent } from './connection.ts'
import { configureAcp, type AcpOptions } from './nusacode.ts'

export function runAcpServer(options: Partial<AcpOptions> = {}): void {
  const { home } = configureAcp(options)
  // NusaCode: the protocol owns stdout, so anything that logs goes to stderr, where hosts keep
  // the agent's log. Session processes get the home explicitly, so they agree with this one.
  console.log = console.error
  console.info = console.error
  console.warn = console.error
  process.env.NUSACODE_HOME = home
  process.env.PI_SKIP_VERSION_CHECK = '1'

  const input = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>(resolve => {
        if ((process.stdout as any).destroyed || !process.stdout.writable) return resolve()

        try {
          process.stdout.write(chunk, err => {
            void err
            resolve()
          })
        } catch {
          // Common: ERR_STREAM_DESTROYED ("Cannot call write after a stream was destroyed").
          resolve()
        }
      })
    }
  })

  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      process.stdin.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
      process.stdin.on('end', () => controller.close())
      process.stdin.on('error', err => controller.error(err))
    }
  })

  // The SDK drops the connection on messages over 32 MiB by default, which a prompt with several
  // embedded images can exceed. The peer is the local client that launched us, so don't cap it.
  const stream = ndJsonStream(input, output, { maxMessageBytes: Number.MAX_SAFE_INTEGER })

  const { agent, connection } = connectPiAcpAgent(stream)

  function shutdown() {
    try {
      // Best-effort: dispose session subprocesses when the client disconnects.
      agent.dispose()
    } catch {
      // ignore
    }
    try {
      process.exit(0)
    } catch {
      // ignore
    }
  }

  void connection.closed.then(shutdown)

  process.stdin.on('end', shutdown)
  process.stdin.on('close', shutdown)

  process.stdin.resume()
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  // Avoid crashing if the client closes stdout early.
  process.stdout.on('error', shutdown)
}
