// Adapted from pi-acp src/acp/agent.ts (MIT, see NOTICE).
// NusaCode changes, each marked "NusaCode:" below: agentInfo; NusaGate sign-in and logout;
// sessions refuse to start without a key; only NusaGate models are offered; ACP session modes are
// NusaCode's plan modes (thinking stays a config option); the startup info and /changelog are
// NusaCode's, and pi's npm update check is gone; retry and compaction notices go to clients that
// advertised `session.notices` / `session.compaction` as those updates.
import {
  RequestError,
  type AuthenticateRequest,
  type CancelNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ContentBlock,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type DeleteSessionRequest,
  type DeleteSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse
} from '@agentclientprotocol/sdk/unstable'
import { getAuthMethods } from './auth.ts'
import type { AcpClient } from './connection.ts'
import {
  SessionManager,
  toToolCallLocations,
  toToolKind,
  type ClientUpdateSupport,
  type PiAcpSession
} from './session.ts'
import { SessionStore } from './session-store.ts'
import type { FormElicitationSupport } from './extension-ui-form.ts'
import { PiRpcProcess, PiRpcSpawnError } from './pi-rpc/process.ts'
import { listPiSessions, findPiSession, readPiSessionTitle } from './pi-sessions.ts'
import { displayedCustomMessageText, piAssistantReplayChunks, normalizePiMessageText } from './translate/pi-messages.ts'
import { toolResultToText } from './translate/pi-tools.ts'
import {
  bashCommand,
  bashExitCode,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool
} from './translate/bash.ts'
import { promptToPiMessage, promptToSessionTitle } from './translate/prompt.ts'
import { parseCommandArgs } from './slash-commands.ts'
import { getAgentDir, getEnableSkillCommands, getQuietStartup } from './pi-settings.ts'
import { parsePiCommands, toAvailableCommands, type PiCommand } from './pi-commands.ts'
import { maybeAuthRequiredError } from './auth-required.ts'
import { toPromptError } from './prompt-error.ts'
import { isAbsolute } from 'node:path'
import { existsSync, readFileSync, realpathSync, readdirSync, unlinkSync } from 'node:fs'
import type { AvailableCommand } from '@agentclientprotocol/sdk/unstable'
import { join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  PROVIDER,
  acpOptions,
  agentInfo,
  API_KEY_METHOD,
  BROWSER_SIGN_IN,
  authRequired,
  defaultModelId,
  isNusagateModel,
  preferredModel,
  requireApiKey
} from './nusacode.ts'
import { PASTE_METHOD, PastedRedirects, signInForAcp } from './sign-in.ts'
import { SESSION_MODES, modeId, planArgument } from './status.ts'
import { forgetApiKey } from '../credentials.ts'

type AdvertisedModel = {
  modelId: string
  name: string
  description?: string | null
}

const MODEL_CONFIG_ID = 'model'
const THOUGHT_LEVEL_CONFIG_ID = 'thought_level'

// pi's terminal trims input before looking for a command; its RPC prompt and steer do not.
function commandText(message: string): string {
  const trimmed = message.trimStart()
  return trimmed.startsWith('/') ? trimmed : message
}

function builtinAvailableCommands(): AvailableCommand[] {
  return [
    {
      name: 'compact',
      description: 'Manually compact the session context',
      input: { hint: 'optional custom instructions' }
    },
    {
      name: 'autocompact',
      description: 'Toggle automatic context compaction',
      input: { hint: 'on|off|toggle' }
    },
    {
      name: 'export',
      description: 'Export session to an HTML file in the session cwd'
    },
    {
      name: 'session',
      description: 'Show session stats (messages, tokens, cost, session file)'
    },
    {
      name: 'name',
      description: 'Set session display name',
      input: { hint: '<name>' }
    },
    {
      name: 'steering',
      description: 'Get/set pi steering message delivery mode (how queued steering messages are delivered)',
      input: { hint: '(no args to show) all | one-at-a-time' }
    },
    {
      name: 'follow-up',
      description: 'Get/set pi follow-up message delivery mode (how queued follow-up messages are delivered)',
      input: { hint: '(no args to show) all | one-at-a-time' }
    },
    {
      name: 'changelog',
      description: 'Show the NusaCode changelog'
    }
  ]
}

/** session/new waits for the command list, so a stalled reply must not hang it. */
const PI_COMMANDS_TIMEOUT_MS = 5_000

/** Lists pi's extension commands, prompt templates and skills; null if pi can't. */
async function listPiCommands(proc: PiRpcProcess): Promise<PiCommand[] | null> {
  try {
    return parsePiCommands(await proc.getCommands(PI_COMMANDS_TIMEOUT_MS))
  } catch {
    return null
  }
}

function mergeCommands(a: AvailableCommand[], b: AvailableCommand[]): AvailableCommand[] {
  // Preserve order, de-dupe by name (first wins).
  const out: AvailableCommand[] = []
  const seen = new Set<string>()

  for (const c of [...a, ...b]) {
    if (seen.has(c.name)) continue
    seen.add(c.name)
    out.push(c)
  }

  return out
}
// NusaCode: ACP session modes are NusaCode's plan modes. pi-acp used them for thinking levels,
// which stay available as the `thought_level` config option.
function sessionModeState(session: PiAcpSession) {
  return {
    currentModeId: modeId(session.planMode),
    availableModes: SESSION_MODES.map(mode => ({ ...mode }))
  }
}

export class PiAcpAgent {
  private readonly conn: AcpClient
  private readonly sessions = new SessionManager()
  private readonly store = new SessionStore()
  private readonly restoringSessions = new Map<string, Promise<PiAcpSession>>()
  private readonly freshForks = new Set<string>()

  dispose(): void {
    this.sessions.disposeAll()
    this.freshForks.clear()
  }

  // Remember recent session cwd and use it as the default filter.
  private lastSessionCwd: string | null = null

  // Whether the client advertised form elicitation at initialize.
  private readonly clientFormElicitation: FormElicitationSupport = { enabled: false }
  // NusaCode: whether it can open a URL for us (browser sign-in), and pasted sign-in redirects.
  private clientUrlElicitation = false
  // NusaCode: whether it shows `notice` and `compaction_update`, so retries stay out of the answer.
  private readonly clientUpdates: ClientUpdateSupport = { notices: false, compaction: false, plans: false }
  private readonly pastedRedirects = new PastedRedirects()

  constructor(conn: AcpClient, _config?: unknown) {
    this.conn = conn
    void _config
  }

  private cleanupFailedNewSession(sessionId: string, state?: any | null): void {
    this.sessions.close(sessionId)

    const sessionFile =
      typeof state?.sessionFile === 'string' && state.sessionFile.trim()
        ? state.sessionFile
        : this.store.get(sessionId)?.sessionFile

    if (typeof sessionFile === 'string' && sessionFile.trim()) {
      try {
        if (existsSync(sessionFile)) unlinkSync(sessionFile)
      } catch {
        // ignore cleanup failures; the auth/internal error is the primary result
      }
    }

    this.store.delete(sessionId)
  }

  private findStoredSession(sessionId: string): { cwd: string; sessionFile: string } | null {
    const stored = this.store.get(sessionId)
    if (stored?.cwd && stored?.sessionFile) {
      return { cwd: stored.cwd, sessionFile: stored.sessionFile }
    }

    const piSession = findPiSession(sessionId)
    if (!piSession) return null

    this.store.upsert({
      sessionId,
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile
    })

    return {
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile
    }
  }

  /** pi writes a session's file with its first reply; until then a new pi process can't resume it. */
  private canRestart(sessionId: string): boolean {
    const stored = this.findStoredSession(sessionId)
    return stored !== null && existsSync(stored.sessionFile)
  }

  /** Closes a session this request set up, unless another request has replaced it meanwhile. */
  private closeIfCurrent(session: PiAcpSession): void {
    if (this.sessions.maybeGet(session.sessionId) === session) this.sessions.close(session.sessionId)
    else session.dispose()
  }

  private async restoreSession(
    sessionId: string,
    opts?: {
      cwd?: string
      mcpServers?: LoadSessionRequest['mcpServers']
      /** session/load announces the session itself, after replaying its history. */
      announce?: boolean
    }
  ): Promise<PiAcpSession> {
    const existing = this.sessions.maybeGet(sessionId)
    if (existing && !(existing.isClosed && this.canRestart(sessionId))) return existing
    if (existing) {
      // pi exited (e.g. it crashed); a fresh process picks the session up from its file.
      this.sessions.close(sessionId)
      opts ??= { cwd: existing.cwd, mcpServers: existing.mcpServers }
    }

    const inFlight = this.restoringSessions.get(sessionId)
    if (inFlight) return inFlight

    const restorePromise = (async () => {
      const stored = this.findStoredSession(sessionId)
      if (!stored) {
        throw RequestError.invalidParams(`Unknown sessionId: ${sessionId}`)
      }

      const cwd = opts?.cwd ?? stored.cwd

      let proc: PiRpcProcess
      try {
        proc = await PiRpcProcess.spawn({
          cwd,
          sessionPath: stored.sessionFile,
          piCommand: process.env.PI_ACP_PI_COMMAND
        })
      } catch (e: any) {
        if (e?.name === 'PiRpcSpawnError') {
          throw RequestError.internalError({ code: e?.code }, String(e?.message ?? e))
        }
        throw e
      }

      const session = this.sessions.getOrCreate(sessionId, {
        cwd,
        mcpServers: opts?.mcpServers ?? [],
        conn: this.conn,
        proc,
        formElicitation: this.clientFormElicitation,
        clientUpdates: this.clientUpdates
      })
      if (opts?.announce !== false) session.announce()

      this.lastSessionCwd = cwd
      this.store.upsert({ sessionId, cwd, sessionFile: stored.sessionFile })
      const title = readPiSessionTitle(stored.sessionFile)
      if (title) await session.publishTitle(title, null)

      return session
    })()

    this.restoringSessions.set(sessionId, restorePromise)

    try {
      return await restorePromise
    } finally {
      this.restoringSessions.delete(sessionId)
    }
  }

  async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    // We currently only support ACP protocol version 1.
    const supportedVersion = 1
    const requested = params.protocolVersion
    this.clientFormElicitation.enabled = Boolean(params.clientCapabilities?.elicitation?.form)
    this.clientUrlElicitation = Boolean(params.clientCapabilities?.elicitation?.url)
    this.clientUpdates.notices = Boolean(params.clientCapabilities?.session?.notices)
    this.clientUpdates.compaction = Boolean(params.clientCapabilities?.session?.compaction)
    this.clientUpdates.plans = Boolean(params.clientCapabilities?.plan)

    return {
      protocolVersion: requested === supportedVersion ? requested : supportedVersion,
      // NusaCode
      agentInfo: agentInfo(),
      authMethods: getAuthMethods(),
      _meta: { steering: { supported: true } },
      agentCapabilities: {
        // NusaCode: logout forgets the saved NusaGate key.
        auth: { logout: {} },
        loadSession: true,
        mcpCapabilities: { http: false, sse: false },
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: process.env.PI_ACP_ENABLE_EMBEDDED_CONTEXT === 'true'
        },
        sessionCapabilities: {
          // **UNSTABLE** ACP capability used by Zed's codex-acp adapter.
          // Enables a native session picker in clients that support it.
          list: {},
          close: {},
          delete: {},
          fork: {},
          // Reopens a session like `session/load`, but without replaying its history.
          resume: {}
        }
      }
    }
  }

  async newSession(params: NewSessionRequest) {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`)
    }

    // NusaCode: without a NusaGate key nothing can run, so say so before starting a process.
    await requireApiKey()

    this.lastSessionCwd = params.cwd

    const enableSkillCommands = getEnableSkillCommands(params.cwd)
    const quietStartup = getQuietStartup(params.cwd)
    const checkForUpdates = isUpdateCheckEnabled()
    // Skip `pi --version` when nothing will show it. The probes run while pi starts up.
    const piVersionPromise =
      !quietStartup || checkForUpdates ? getInstalledPiVersion(params.cwd) : Promise.resolve(null)
    const updateNoticePromise = piVersionPromise.then(version =>
      checkForUpdates && version ? buildUpdateNotice(version) : null
    )

    // Pi doesn't support mcpServers, but we accept and store.
    const session = await this.sessions.create({
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      conn: this.conn,
      piCommand: process.env.PI_ACP_PI_COMMAND,
      formElicitation: this.clientFormElicitation,
      clientUpdates: this.clientUpdates
    })

    // Fetch state + models once (parallel) to reduce startup latency.
    let state: any = null
    let availableModels: any = null
    let stateErr: unknown = null
    let availableModelsErr: unknown = null
    // null when pi can't list its commands: the startup info then omits skills and prompts.
    const piCommandsPromise = listPiCommands(session.proc)

    await Promise.all([
      piCommandsPromise,
      session.proc
        .getState()
        .then(s => {
          state = s as any
        })
        .catch(err => {
          stateErr = err
          state = null
        }),
      session.proc
        .getAvailableModels()
        .then(m => {
          availableModels = m as any
        })
        .catch(err => {
          availableModelsErr = err
          availableModels = null
        })
    ])

    const availableModelsAuthErr = maybeAuthRequiredError(availableModelsErr)

    if (availableModelsAuthErr) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw availableModelsAuthErr
    }

    if (availableModelsErr) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw RequestError.internalError({}, String((availableModelsErr as Error)?.message ?? availableModelsErr))
    }

    // If pi has no models available after spawning, it's effectively unauthenticated.
    // NusaCode: only NusaGate models count.
    const rawModelsCount = Array.isArray(availableModels?.models)
      ? availableModels.models.filter(isNusagateModel).length
      : 0

    if (rawModelsCount === 0) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw authRequired()
    }

    if (stateErr && maybeAuthRequiredError(stateErr)) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw authRequired()
    }

    // NusaCode: a session that pi started on another provider's model moves to NusaGate's default.
    if (state && !isNusagateModel(state.model)) {
      const target = preferredModel(availableModels.models, defaultModelId())
      if (target) {
        try {
          await session.proc.setModel(PROVIDER, target)
          state = await session.proc.getState()
        } catch {
          // The model list still shows NusaGate's models; the user can pick one.
        }
      }
    }

    let configuration: Awaited<ReturnType<typeof getSessionConfiguration>>
    try {
      if (stateErr) throw stateErr
      configuration = await getSessionConfiguration(session.proc, { state, availableModels })
    } catch (err) {
      this.cleanupFailedNewSession(session.sessionId, state)
      throw maybeAuthRequiredError(err) ?? RequestError.internalError({}, String((err as Error)?.message ?? err))
    }
    const { configOptions, models } = configuration
    const piCommands = await piCommandsPromise

    const piVersion = await piVersionPromise
    const updateNotice = await updateNoticePromise

    // If quietStartup is enabled, suppress the full "startup info" prelude, but still surface
    // the "New version available" notice (if any) since it's high-signal and actionable.
    const preludeText = quietStartup
      ? updateNotice
        ? updateNotice + '\n'
        : ''
      : buildStartupInfo({
          cwd: params.cwd,
          piCommands,
          piVersion,
          updateNotice
        })

    if (preludeText) session.setStartupInfo(preludeText)

    const response = {
      sessionId: session.sessionId,
      configOptions,
      models,
      modes: sessionModeState(session),
      _meta: {
        piAcp: {
          startupInfo: preludeText || null
        }
      }
    }

    // Send the startup info and held output once session/new has returned.
    setTimeout(() => session.announce(), 0)

    // Advertise slash commands (ACP: available_commands_update)
    // Important: some clients (e.g. Zed) will ignore notifications for an unknown sessionId.
    // So we must send this *after* the session/new response has been delivered.
    setTimeout(() => {
      void (async () => {
        // Publish real context usage now that the client knows the sessionId (clients ignore
        // notifications for unknown sessions), so the window size is correct before the first prompt.
        await session.publishContextUsage()
        await this.publishAvailableCommands(session.sessionId, piCommands, enableSkillCommands)
      })()
    }, 0)

    return response
  }

  /** Built-in commands come first: the adapter handles them before pi sees the prompt. */
  private async publishAvailableCommands(
    sessionId: string,
    piCommands: PiCommand[] | null,
    enableSkillCommands: boolean
  ): Promise<void> {
    // Sent from a timer after the response, so a client that already left must not crash pi-acp.
    await this.conn
      .sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: mergeCommands(
            builtinAvailableCommands(),
            toAvailableCommands(piCommands ?? [], { enableSkillCommands })
          )
        }
      })
      .catch(() => {})
  }

  // NusaCode: browser sign-in runs here; the key method checks that the variable is set and NusaGate takes it.
  async authenticate(
    params: AuthenticateRequest,
    request: { requestId?: string | number | null; signal?: AbortSignal } = {}
  ): Promise<Record<string, never>> {
    if (params.methodId === API_KEY_METHOD) {
      await requireApiKey()
      return {}
    }
    if (params.methodId !== BROWSER_SIGN_IN) {
      throw RequestError.invalidParams(`Unknown authentication method: ${params.methodId}`)
    }
    await signInForAcp({
      client: this.conn,
      requestId: request.requestId ?? null,
      signal: request.signal,
      elicitation: { url: this.clientUrlElicitation, form: this.clientFormElicitation.enabled },
      pasted: this.pastedRedirects,
      home: acpOptions().home
    })
    return {}
  }

  // NusaCode: forgets the saved key. A NUSAGATE_API_KEY in the environment is the client's to remove.
  async logout(): Promise<Record<string, never>> {
    if (!forgetApiKey(acpOptions().home)) {
      throw RequestError.internalError(undefined, 'auth.json could not be read, so the key was not removed.')
    }
    return {}
  }

  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method === '_session/steering') {
      return this.steering(params)
    }
    // NusaCode: the address a remote browser ended on, for the sign-in waiting in `authenticate`.
    if (method === PASTE_METHOD) {
      if (typeof params.url !== 'string' || !params.url.trim()) throw RequestError.invalidParams('url is required')
      return { accepted: this.pastedRedirects.give(params.url) }
    }
    throw RequestError.methodNotFound(method)
  }

  private async steering(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params.sessionId
    if (typeof sessionId !== 'string' || !Array.isArray(params.prompt)) {
      throw RequestError.invalidParams('sessionId and prompt are required')
    }

    const prompt = params.prompt as ContentBlock[]
    const session = await this.restoreSession(sessionId)

    if (session.isRunning) {
      const { message, images } = promptToPiMessage(prompt)
      try {
        await session.steer(commandText(message), images)
        return { outcome: 'injected' }
      } catch {
        return { outcome: 'failed' }
      }
    }

    const meta = params._meta as { steering?: { idleBehavior?: unknown } } | undefined
    if (meta?.steering?.idleBehavior === 'promptRequired') {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' }
    }
    if (session.isClosed) return { outcome: 'failed' }

    // Idle: run it as an ordinary prompt. No prompt response is owed, so errors are shown as text.
    void this.runPrompt({ sessionId, prompt }).catch(error =>
      this.conn
        .sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Error: ${toPromptError(error).message}` }
          }
        })
        .catch(() => {})
    )
    return { outcome: 'startedNewTurn', detached: true }
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    try {
      return await this.runPrompt(params)
    } catch (error) {
      throw toPromptError(error)
    }
  }

  private async runPrompt(params: PromptRequest): Promise<PromptResponse> {
    const session = await this.restoreSession(params.sessionId)
    this.freshForks.delete(params.sessionId)

    const { message, images } = promptToPiMessage(params.prompt)

    // Built-in ACP slash command handling (headless-friendly subset).
    // Anything else starting with / goes to pi, which expands templates and skills and runs extension commands.
    if (images.length === 0 && message.trimStart().startsWith('/')) {
      const trimmed = message.trim()
      const space = trimmed.indexOf(' ')
      const cmd = space === -1 ? trimmed.slice(1) : trimmed.slice(1, space)
      const argsString = space === -1 ? '' : trimmed.slice(space + 1)
      const args = parseCommandArgs(argsString)

      if (cmd === 'compact') {
        const customInstructions = args.join(' ').trim() || undefined
        const res = await session.proc.compact(customInstructions)

        const r: any = res && typeof res === 'object' ? (res as any) : null
        const tokensBefore = typeof r?.tokensBefore === 'number' ? r.tokensBefore : null
        const summary = typeof r?.summary === 'string' ? r.summary : null

        const headerLines = [
          `Compaction completed.${customInstructions ? ' (custom instructions applied)' : ''}`,
          tokensBefore !== null ? `Tokens before: ${tokensBefore}` : null
        ].filter(Boolean)

        const text = headerLines.join('\n') + (summary ? `\n\n${summary}` : '')

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'session') {
        const stats = await session.proc.getSessionStats()

        const lines: string[] = []
        if (stats?.sessionId) lines.push(`Session: ${stats.sessionId}`)
        if (stats?.sessionFile) lines.push(`Session file: ${stats.sessionFile}`)
        if (typeof stats?.totalMessages === 'number') lines.push(`Messages: ${stats.totalMessages}`)

        if (typeof stats?.cost === 'number') lines.push(`Cost: ${stats.cost}`)

        const t = stats?.tokens
        if (t && typeof t === 'object') {
          const parts: string[] = []
          if (typeof t.input === 'number') parts.push(`in ${t.input}`)
          if (typeof t.output === 'number') parts.push(`out ${t.output}`)
          if (typeof t.cacheRead === 'number') parts.push(`cache read ${t.cacheRead}`)
          if (typeof t.cacheWrite === 'number') parts.push(`cache write ${t.cacheWrite}`)
          if (typeof t.total === 'number') parts.push(`total ${t.total}`)
          if (parts.length) lines.push(`Tokens: ${parts.join(', ')}`)
        }

        // Fallback if stats shape changes.
        const text = lines.length ? lines.join('\n') : `Session stats:\n${JSON.stringify(stats, null, 2)}`

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'name') {
        const name = args.join(' ').trim()
        if (!name) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Usage: /name <name>' }
            }
          })
          return { stopReason: 'end_turn' }
        }

        try {
          await session.setSessionName(name)
        } catch (e: any) {
          const msg = String(e?.message ?? e)
          const hint = /set_session_name/i.test(msg)
            ? ' This requires a newer pi version that supports `set_session_name` in RPC mode.'
            : ''

          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Failed to set session name: ${msg}${hint}` }
            }
          })
          return { stopReason: 'end_turn' }
        }

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Session name set: ${name}` }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'steering') {
        const modeRaw = String(args[0] ?? '').toLowerCase()
        const state = (await session.proc.getState()) as any
        const current = String(state?.steeringMode ?? '')

        // If no arg, just report current.
        if (!modeRaw) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: `Steering mode: ${current || 'unknown'}`
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        if (modeRaw !== 'all' && modeRaw !== 'one-at-a-time') {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Usage: /steering all | /steering one-at-a-time'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        await session.proc.setSteeringMode(modeRaw as 'all' | 'one-at-a-time')

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Steering mode set to: ${modeRaw}` }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'follow-up') {
        const modeRaw = String(args[0] ?? '').toLowerCase()
        const state = (await session.proc.getState()) as any
        const current = String(state?.followUpMode ?? '')

        // If no arg, just report current.
        if (!modeRaw) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: `Follow-up mode: ${current || 'unknown'}`
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        if (modeRaw !== 'all' && modeRaw !== 'one-at-a-time') {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Usage: /follow-up all | /follow-up one-at-a-time'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        await session.proc.setFollowUpMode(modeRaw as 'all' | 'one-at-a-time')

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Follow-up mode set to: ${modeRaw}` }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'changelog') {
        // NusaCode: its own CHANGELOG.md, shipped in the package. Adapter-side, no model call.
        const findChangelog = (): string | null => {
          const p = join(acpOptions().root, 'CHANGELOG.md')
          return existsSync(p) ? p : null
        }

        const changelogPath = findChangelog()
        if (!changelogPath) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: "Changelog not found (couldn't locate the NusaCode installation)." }
            }
          })
          return { stopReason: 'end_turn' }
        }

        let text = ''
        try {
          text = readFileSync(changelogPath, 'utf-8')
        } catch (e: any) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Failed to read changelog: ${String(e?.message ?? e)}` }
            }
          })
          return { stopReason: 'end_turn' }
        }

        // Keep it reasonably sized in chat.
        const maxChars = 20_000
        if (text.length > maxChars) text = text.slice(0, maxChars) + '\n\n...(truncated)...'

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'export') {
        // For now we always export into the session cwd and do not accept a user-provided path.
        // IMPORTANT: pi's export_html reads the session JSONL file. If it doesn't exist yet
        // (no messages) or is empty, pi throws and RPC mode emits an uncorrelated parse error
        // (no id), which would otherwise hang our request. So we guard here.
        const state = (await session.proc.getState()) as any
        const sessionFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null
        const messageCount = typeof state?.messageCount === 'number' ? state.messageCount : 0

        if (!sessionFile || messageCount === 0 || !existsSync(sessionFile)) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Nothing to export yet (no session messages). Send a prompt first.'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        try {
          const raw = readFileSync(sessionFile, 'utf-8')
          if (raw.trim().length === 0) {
            await this.conn.sessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: 'Nothing to export yet (empty session file). Send a prompt first.'
                }
              }
            })
            return { stopReason: 'end_turn' }
          }
        } catch {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: "Couldn't read session file for export. Try sending a prompt first."
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        const safeSessionId = session.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
        const outputPath = join(session.cwd, `pi-session-${safeSessionId}.html`)

        let resultPath = ''
        try {
          const result = await session.proc.exportHtml(outputPath)
          resultPath = result.path
        } catch (e: any) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: `Export failed: ${String(e?.message ?? e)}`
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        if (!resultPath) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Export failed: no output path returned by pi.'
              }
            }
          })
          return { stopReason: 'end_turn' }
        }

        const uri = `file://${resultPath}`

        // Emit a short prefix + a resource link. Many clients concatenate chunks into a single
        // assistant message, so this avoids the "link + duplicate plain text" look.
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Session exported: '
            }
          }
        })

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'resource_link',
              name: `pi-session-${safeSessionId}.html`,
              uri,
              mimeType: 'text/html',
              title: 'Session exported'
            }
          }
        })

        return { stopReason: 'end_turn' }
      }

      if (cmd === 'autocompact') {
        const mode = (args[0] ?? 'toggle').toLowerCase()
        let enabled: boolean | null = null
        if (mode === 'on' || mode === 'true' || mode === 'enable' || mode === 'enabled') enabled = true
        else if (mode === 'off' || mode === 'false' || mode === 'disable' || mode === 'disabled') enabled = false

        if (enabled === null) {
          // toggle: read current state and invert.
          const state = (await session.proc.getState()) as any
          const current = Boolean(state?.autoCompactionEnabled)
          enabled = !current
        }

        await session.proc.setAutoCompaction(enabled)

        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `Auto-compaction ${enabled ? 'enabled' : 'disabled'}.`
            }
          }
        })

        return { stopReason: 'end_turn' }
      }
    }

    return {
      stopReason: await session.prompt(commandText(message), images, promptToSessionTitle(params.prompt) ?? undefined)
    }
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    this.freshForks.delete(params.sessionId)
    this.sessions.close(params.sessionId)
    return {}
  }

  async cancel(params: CancelNotification): Promise<void> {
    const session = this.sessions.maybeGet(params.sessionId)
    if (!session || session.isClosed) return
    await session.cancel()
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    // ACP: filter by cwd if provided.
    // Zed currently sends `{}` (no cwd), so we default to the last session cwd to
    // emulate pi's `/resume` picker (project-scoped).
    const all = listPiSessions()

    const effectiveCwd = (params as any).cwd ?? this.lastSessionCwd
    const filtered = effectiveCwd ? all.filter(s => s.cwd === effectiveCwd) : all

    // Cursor-based pagination (opaque cursor). For MVP, we use a simple numeric offset.
    // If cursor is invalid, treat as 0.
    const offset = params.cursor ? Number.parseInt(params.cursor, 10) : 0
    const start = Number.isFinite(offset) && offset > 0 ? offset : 0

    const PAGE_SIZE = 50
    const page = filtered.slice(start, start + PAGE_SIZE)

    const sessions: SessionInfo[] = page.map(s => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      title: s.title,
      updatedAt: s.updatedAt
    }))

    const nextCursor = start + PAGE_SIZE < filtered.length ? String(start + PAGE_SIZE) : null

    return { sessions, nextCursor, _meta: {} }
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    return this.reopenSession(params, { replayHistory: true })
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    return this.reopenSession(params, { replayHistory: false })
  }

  private async reopenSession(
    params: LoadSessionRequest | ResumeSessionRequest,
    opts: { replayHistory: boolean }
  ): Promise<LoadSessionResponse> {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`)
    }

    // NusaCode: as for session/new, a session can't run without a key.
    await requireApiKey()

    // A restore already under way (e.g. after pi crashed) was started with another request's
    // options; let it finish so this request's apply.
    await this.restoringSessions.get(params.sessionId)?.catch(() => {})

    // Resuming a session whose pi is still running reattaches to it, keeping any turn in progress,
    // and so does the first load of a just-forked session, whose pi already runs on the new file.
    // Otherwise tear down the existing pi subprocess so we can start fresh and re-advertise
    // commands reliably. (Some clients may call session/load when restoring from history.)
    const freshFork = this.freshForks.delete(params.sessionId)
    const live = this.sessions.maybeGet(params.sessionId)
    const reattach =
      (!opts.replayHistory || freshFork) && live !== undefined && !live.isClosed && live.cwd === params.cwd
    if (!reattach) this.sessions.close(params.sessionId)

    this.lastSessionCwd = params.cwd

    const stored = this.findStoredSession(params.sessionId)
    if (!stored) {
      throw RequestError.invalidParams(`Unknown sessionId: ${params.sessionId}`)
    }

    const enableSkillCommands = getEnableSkillCommands(params.cwd)
    const session =
      reattach && live
        ? live
        : await this.restoreSession(params.sessionId, {
            cwd: params.cwd,
            mcpServers: params.mcpServers,
            announce: false
          })
    const proc = session.proc
    let configuration: Awaited<ReturnType<typeof getSessionConfiguration>>
    try {
      configuration = await getSessionConfiguration(proc)
    } catch (err) {
      if (!reattach) this.closeIfCurrent(session)
      throw err
    }
    const { configOptions, models } = configuration

    // Replay full conversation history (session/load only). A session left unannounced would never
    // show output, so a failure here closes it.
    try {
      this.store.upsert({
        sessionId: params.sessionId,
        cwd: params.cwd,
        sessionFile: stored.sessionFile
      })

      // `session/load` replays the full conversation history; `session/resume` must not.
      const data = opts.replayHistory ? ((await proc.getMessages()) as any) : null
      const messages = Array.isArray(data?.messages) ? data.messages : []
      // A toolResult message carries only the output; the call's arguments live on the assistant
      // message's toolCall block with the same id. Keep them so replayed tool calls show what ran.
      const toolInputs = new Map<string, unknown>()

      for (const m of messages) {
        const role = String(m?.role ?? '')

        if (role === 'user') {
          const text = normalizePiMessageText(m?.content)
          if (text) {
            await this.conn.sessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text }
              }
            })
          }
        }

        const customText = displayedCustomMessageText(m)
        if (customText) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: customText } }
          })
        }

        if (role === 'assistant') {
          for (const block of Array.isArray(m?.content) ? m.content : []) {
            if (block?.type === 'toolCall' && typeof block.id === 'string') {
              toolInputs.set(block.id, block.arguments)
            }
          }
          for (const { sessionUpdate, text } of piAssistantReplayChunks(m?.content)) {
            await this.conn.sessionUpdate({
              sessionId: session.sessionId,
              update: { sessionUpdate, content: { type: 'text', text } }
            })
          }
        }

        if (role === 'toolResult') {
          const toolName = String((m as any)?.toolName ?? 'tool')
          const toolCallId = String((m as any)?.toolCallId ?? crypto.randomUUID())
          const toolInput = toolInputs.get(toolCallId)
          const isError = Boolean((m as any)?.isError)
          const isBash = isBashTool(toolName)

          if (isBash) {
            const text = bashResultText(m)
            await this.conn.sessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId,
                title: bashCommand(toolInput) ?? bashCommand(m) ?? toolName,
                kind: 'execute',
                status: isError ? 'failed' : 'completed',
                rawInput: toolInput ?? null,
                content: bashTerminalContent(toolCallId),
                _meta: bashTerminalInfoMeta(toolCallId, params.cwd)
              }
            })

            await this.conn.sessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: isError ? 'failed' : 'completed',
                _meta: {
                  ...(text ? bashTerminalOutputMeta(toolCallId, text) : {}),
                  ...bashTerminalExitMeta(toolCallId, bashExitCode(m, isError))
                }
              }
            })
            continue
          }

          // Create a synthetic ACP tool call to render historic tool usage.
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: toolName,
              kind: toToolKind(toolName),
              status: isError ? 'failed' : 'completed',
              locations: toToolCallLocations(toolName, toolInput, params.cwd),
              rawInput: toolInput ?? null,
              rawOutput: m
            }
          })

          const text = toolResultToText(m)
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: isError ? 'failed' : 'completed',
              content: text ? [{ type: 'content', content: { type: 'text', text } }] : null,
              rawOutput: m
            }
          })
        }
      }

      // pi's own output since the restore, e.g. an extension's session_start message, follows the
      // history; messages the history already showed are not repeated.
      session.announce(messages)
    } catch (err) {
      this.closeIfCurrent(session)
      throw err
    }

    const response = {
      configOptions,
      models,
      modes: sessionModeState(session),
      _meta: {
        piAcp: {
          startupInfo: null
        }
      }
    }

    // Advertise slash commands after the response so the client knows the session exists.
    setTimeout(() => {
      void (async () => {
        await session.publishContextUsage()
        await this.publishAvailableCommands(session.sessionId, await listPiCommands(proc), enableSkillCommands)
      })()
    }, 0)

    return response
  }

  async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(`cwd must be an absolute path: ${params.cwd}`)
    }
    await requireApiKey() // NusaCode
    const source = this.findStoredSession(params.sessionId)
    if (!source) throw RequestError.invalidParams(`Unknown sessionId: ${params.sessionId}`)
    const sourceDir = realpathOrNull(source.cwd)
    if (!sourceDir || sourceDir !== realpathOrNull(params.cwd)) {
      throw RequestError.invalidParams('A session can only be forked within its own project directory')
    }
    // pi writes a session's file with its first reply.
    if (!existsSync(source.sessionFile)) {
      throw RequestError.invalidParams('This session has nothing to fork yet; send a prompt first')
    }

    // pi copies the file itself before it loads extensions, so the source session is
    // never opened by a second process. The new process then serves the fork.
    const before = readFileSync(source.sessionFile)
    const forkId = crypto.randomUUID()
    let proc: PiRpcProcess | null = null
    let forkFile: string | null = null
    try {
      proc = await PiRpcProcess.spawn({
        cwd: params.cwd,
        fork: { sessionPath: source.sessionFile, sessionId: forkId },
        piCommand: process.env.PI_ACP_PI_COMMAND
      })
      const state = (await proc.getState()) as { sessionId?: unknown; sessionFile?: unknown } | null
      forkFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null
      if (state?.sessionId !== forkId || !forkFile || forkFile === source.sessionFile) {
        throw new Error('pi did not create the forked session')
      }
      const availableModels = (await proc.getAvailableModels()) as { models?: unknown } | null
      // As in session/new, pi without models is effectively unauthenticated.
      if (!Array.isArray(availableModels?.models) || !availableModels.models.some(isNusagateModel)) {
        throw authRequired() // NusaCode
      }
      const configuration = await getSessionConfiguration(proc, { state, availableModels })
      if (!readFileSync(source.sessionFile).equals(before)) {
        throw new Error('The session changed while it was being forked; try again once it is idle')
      }

      // The fork is registered under the client's cwd so its first session/load reattaches.
      this.store.upsert({ sessionId: forkId, cwd: params.cwd, sessionFile: forkFile })
      const session = this.sessions.getOrCreate(forkId, {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        conn: this.conn,
        proc,
        formElicitation: this.clientFormElicitation,
        clientUpdates: this.clientUpdates
      })
      this.freshForks.add(forkId)
      this.lastSessionCwd = params.cwd

      // As for session/new, the client knows the session once the response is sent. A client that
      // loads the fork next gets its history then; one that prompts right away still sees output.
      const enableSkillCommands = getEnableSkillCommands(params.cwd)
      setTimeout(() => {
        session.announce()
        void (async () => {
          await session.publishContextUsage()
          await this.publishAvailableCommands(forkId, await listPiCommands(session.proc), enableSkillCommands)
        })()
      }, 0)
      return { sessionId: forkId, ...configuration, modes: sessionModeState(session) } // NusaCode
    } catch (e: unknown) {
      proc?.dispose()
      // pi may have written the fork before the step that failed reported its file.
      const written = forkFile ?? findPiSession(forkId)?.sessionFile
      if (written && written !== source.sessionFile) {
        try {
          unlinkSync(written)
        } catch {
          // the fork may not have been written yet
        }
      }
      this.store.delete(forkId)
      if (e instanceof RequestError) throw e
      const authRequired = maybeAuthRequiredError(e)
      if (authRequired) throw authRequired
      const message = e instanceof Error ? e.message : String(e)
      if (e instanceof PiRpcSpawnError) throw RequestError.internalError({ code: e.code }, message)
      throw RequestError.internalError({}, message)
    }
  }

  async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
    await this.restoringSessions.get(params.sessionId)?.catch(() => {})
    this.freshForks.delete(params.sessionId)
    this.sessions.close(params.sessionId)
    const stored = this.store.get(params.sessionId)
    const piSession = findPiSession(params.sessionId)

    // Per ACP session/delete semantics, deleting a session that does not
    // exist (or is already gone) should succeed idempotently.
    // https://agentclientprotocol.com/protocol/v2/session-delete#semantics
    if (!stored && !piSession) {
      return {}
    }

    const sessionFile = stored?.sessionFile ?? piSession?.sessionFile

    if (sessionFile) {
      try {
        if (existsSync(sessionFile)) unlinkSync(sessionFile)
      } catch {
        // best-effort cleanup
      }
    }

    this.store.delete(params.sessionId)

    return {}
  }

  async unstable_setSessionModel(params: { sessionId: string; modelId: string }): Promise<void> {
    const session = await this.restoreSession(params.sessionId)
    await setSessionModel(session.proc, params.modelId)
    await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc)
    await session.publishContextUsage()
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = await this.restoreSession(params.sessionId)

    const mode = params.modeId
    if (typeof mode !== 'string' || mode.length === 0) {
      throw RequestError.invalidParams('Expected nonempty string modeId')
    }

    // NusaCode: modes are plan.ts's; the session announces the change with current_mode_update.
    const planMode = planArgument(mode)
    if (!planMode) throw RequestError.invalidParams(`Unknown modeId: ${mode}`)
    await session.setPlanMode(planMode)

    return {}
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    const session = await this.restoreSession(params.sessionId)
    const configId = String(params.configId)
    let modelChanged = false

    if (typeof params.value !== 'string') {
      throw RequestError.invalidParams(`Expected string value for config option: ${configId}`)
    }

    if (configId === MODEL_CONFIG_ID) {
      await setSessionModel(session.proc, params.value)
      modelChanged = true
    } else if (configId === THOUGHT_LEVEL_CONFIG_ID) {
      if (params.value.length === 0) {
        throw RequestError.invalidParams('Expected nonempty thinking level')
      }

      await session.proc.setThinkingLevel(params.value)
    } else {
      throw RequestError.invalidParams(`Unknown config option: ${configId}`)
    }

    const configOptions = await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc)
    // A different model can mean a different context window; refresh it immediately.
    if (modelChanged) await session.publishContextUsage()
    return { configOptions }
  }
}

async function getThinkingState(
  proc: PiRpcProcess,
  pre?: { state?: any | null }
): Promise<{
  availableModes: Array<{
    id: string
    name: string
    description?: string | null
  }>
  currentModeId: string
}> {
  const state = pre?.state ?? (await proc.getState())
  const available = await proc.getAvailableThinkingLevels()
  const current: unknown =
    state && typeof state === 'object' && 'thinkingLevel' in state ? state.thinkingLevel : undefined
  if (typeof current !== 'string' || current.length === 0 || !available.includes(current)) {
    throw new Error('pi returned a thinking level absent from available levels')
  }

  return {
    currentModeId: current,
    availableModes: available.map(id => ({
      id,
      name: `Thinking: ${id}`,
      description: null
    }))
  }
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

async function getSessionConfiguration(
  proc: PiRpcProcess,
  pre?: { state?: any | null; availableModels?: any | null }
): Promise<{
  configOptions: SessionConfigOption[]
  models: {
    availableModels: AdvertisedModel[]
    currentModelId: string
  } | null
  modes: {
    availableModes: Array<{
      id: string
      name: string
      description?: string | null
    }>
    currentModeId: string
  }
}> {
  const state = pre?.state ?? (await proc.getState())
  const [models, modes] = await Promise.all([getModelState(proc, { ...pre, state }), getThinkingState(proc, { state })])

  return {
    configOptions: buildConfigOptions({ models, modes }),
    models,
    modes
  }
}

function buildConfigOptions(state: {
  models: {
    availableModels: AdvertisedModel[]
    currentModelId: string
  } | null
  modes: {
    availableModes: Array<{
      id: string
      name: string
      description?: string | null
    }>
    currentModeId: string
  }
}): SessionConfigOption[] {
  const configOptions: SessionConfigOption[] = [
    {
      type: 'select',
      id: THOUGHT_LEVEL_CONFIG_ID,
      category: 'thought_level',
      name: 'Thinking',
      description: 'Set the reasoning effort for this session',
      currentValue: state.modes.currentModeId,
      options: state.modes.availableModes.map(mode => ({
        value: mode.id,
        name: mode.name,
        description: mode.description ?? null
      }))
    }
  ]

  if (state.models?.availableModels.length) {
    configOptions.unshift({
      type: 'select',
      id: MODEL_CONFIG_ID,
      category: 'model',
      name: 'Model',
      description: 'Select the model for this session',
      currentValue: state.models.currentModelId,
      options: state.models.availableModels.map(model => ({
        value: model.modelId,
        name: model.name,
        description: model.description ?? null
      }))
    })
  }

  return configOptions
}

// Clients may reject a model whose display name is blank or equal to its id
// (JetBrains IDEs drop the whole selector in that case), so always derive a distinct one.
function advertisedModel(provider: string, id: string, rawName: unknown): AdvertisedModel {
  const name = String(rawName ?? '').trim() || id
  return {
    modelId: `${provider}/${id}`,
    name: name === id ? `${id} (${provider})` : `${provider}/${name}`,
    description: null
  }
}

async function getModelState(
  proc: PiRpcProcess,
  pre?: { state?: any | null; availableModels?: any | null }
): Promise<{
  availableModels: AdvertisedModel[]
  currentModelId: string
} | null> {
  // Ask pi for available models.
  let availableModels: AdvertisedModel[] = []

  const data =
    pre?.availableModels ??
    (await (async () => {
      try {
        return (await proc.getAvailableModels()) as any
      } catch {
        return null
      }
    })())

  // NusaCode: NusaGate's models only.
  const models: any[] = Array.isArray(data?.models) ? data.models.filter(isNusagateModel) : []
  availableModels = models
    .map(m => {
      const provider = String(m?.provider ?? '').trim()
      const id = String(m?.id ?? '').trim()
      if (!provider || !id) return null
      return advertisedModel(provider, id, m?.name)
    })
    .filter(Boolean) as AdvertisedModel[]

  // Ask pi what model is currently active.
  let currentModelId: string | null = null

  const state =
    pre?.state ??
    (await (async () => {
      try {
        return (await proc.getState()) as any
      } catch {
        return null
      }
    })())

  const model = state?.model
  // NusaCode: a current model from another provider is not advertised either.
  if (model && typeof model === 'object' && isNusagateModel(model)) {
    const provider = String((model as any).provider ?? '').trim()
    const id = String((model as any).id ?? '').trim()
    if (provider && id) {
      currentModelId = `${provider}/${id}`
      if (!availableModels.some(m => m.modelId === currentModelId)) {
        availableModels.push(advertisedModel(provider, id, (model as any).name))
      }
    }
  }

  if (!availableModels.length && !currentModelId) return null

  // Fallback if current model is unknown: use first in list.
  if (!currentModelId) currentModelId = availableModels[0]?.modelId ?? 'default'

  return {
    availableModels,
    currentModelId: currentModelId ?? availableModels[0]?.modelId ?? 'default'
  }
}

async function emitConfigOptionsUpdate(
  conn: AcpClient,
  sessionId: string,
  proc: PiRpcProcess
): Promise<SessionConfigOption[]> {
  // NusaCode: no current_mode_update here; ACP modes are plan modes, which thinking doesn't change.
  const { configOptions } = await getSessionConfiguration(proc)

  await conn.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: 'config_option_update',
      configOptions
    }
  })

  return configOptions
}

interface PiModelRef {
  provider?: unknown
  id?: unknown
}

/** Accepts the "provider/id" values we advertise, or a bare model id. */
async function setSessionModel(proc: PiRpcProcess, requestedModelId: string): Promise<void> {
  const requested = requestedModelId.trim()

  // Provider and model ids may both contain slashes, so match whole advertised values
  // (trimmed as getModelState advertises them) instead of guessing where to split.
  const key = (v: unknown) => String(v ?? '').trim()
  const match = (models: Array<PiModelRef | null>): PiModelRef | undefined =>
    models.find(m => m && `${key(m.provider)}/${key(m.id)}` === requested) ??
    // A provider/model value must not resolve to another provider's model with the same id.
    (requested.includes('/') ? undefined : models.find(m => m && key(m.id) === requested)) ??
    undefined

  let catalogError: unknown
  let found: PiModelRef | undefined
  try {
    const data = (await proc.getAvailableModels()) as { models?: unknown } | null
    // NusaCode: NusaGate's models only.
    found = match(Array.isArray(data?.models) ? data.models.filter(isNusagateModel) : [])
  } catch (err) {
    catalogError = err
  }

  if (!found) {
    // getModelState also advertises the current model when the catalog lacks it.
    const state = (await proc.getState().catch(() => null)) as { model?: PiModelRef | null } | null
    if (state?.model && typeof state.model === 'object' && isNusagateModel(state.model)) found = match([state.model])
  }

  if (found) {
    await proc.setModel(String(found.provider), String(found.id))
    return
  }

  if (catalogError && !requested.includes('/')) throw catalogError

  // Not advertised by pi: let pi accept or reject a NusaGate model id.
  // NusaCode: any other provider is refused, so a client can't switch a session off NusaGate.
  const id = requested.startsWith(`${PROVIDER}/`) ? requested.slice(PROVIDER.length + 1) : requested
  if (!id || (requested.includes('/') && !requested.startsWith(`${PROVIDER}/`))) {
    throw RequestError.invalidParams(`Unknown modelId: ${requestedModelId}`)
  }

  await proc.setModel(PROVIDER, id)
}

function isSemver(v: string): boolean {
  return /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(v)
}

function compareSemver(a: string, b: string): number {
  // Very small comparator for x.y.z (ignores pre-release/build beyond making them "not greater" unless base differs)
  const pa = a
    .split(/[.-]/)
    .slice(0, 3)
    .map(n => Number(n))
  const pb = b
    .split(/[.-]/)
    .slice(0, 3)
    .map(n => Number(n))
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da > db) return 1
    if (da < db) return -1
  }
  return 0
}

/**
 * Whether to look up the latest pi on npm during session/new. Uses pi's own switches for its
 * version check, with pi's rules: any PI_SKIP_VERSION_CHECK, or PI_OFFLINE set to 1/true/yes.
 */
export function isUpdateCheckEnabled(_env: NodeJS.ProcessEnv = process.env): boolean {
  // NusaCode: pi's version is pinned by the package, and NusaCode checks for its own updates in
  // the session, so pi-acp's `npm view @earendil-works/pi-coding-agent` check never runs.
  return false
}

/**
 * Run a short command without blocking the event loop, which other sessions share.
 * Resolves with its output once it exits successfully, or null if it fails or times out.
 */
function runProbe(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number }
): Promise<{ stdout: string; stderr: string } | null> {
  return new Promise(resolve => {
    let child: ChildProcess
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch {
      resolve(null)
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf-8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr?.setEncoding('utf-8').on('data', (chunk: string) => (stderr += chunk))
    // Resolve on the timer rather than waiting for 'close': a killed cmd launcher can leave its
    // child holding the pipes open.
    const timer = setTimeout(() => {
      child.kill()
      resolve(null)
    }, opts.timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolve(code === 0 ? { stdout, stderr } : null)
    })
  })
}

/** NusaCode: the startup info names NusaCode's version, which needs no process to find out. */
async function getInstalledPiVersion(_cwd: string): Promise<string | null> {
  return acpOptions().version
}

async function buildUpdateNotice(installed: string): Promise<string | null> {
  // Best-effort update check against npm registry.
  // Important: keep it fast to not slow down session/new.
  try {
    if (!isSemver(installed)) return null

    const latestRes = await runProbe('npm', ['view', '@earendil-works/pi-coding-agent', 'version'], {
      timeoutMs: 800
    })
    const latest = (latestRes?.stdout ?? '').trim().replace(/^v/i, '')

    if (!latest || !isSemver(latest)) return null
    if (compareSemver(latest, installed) <= 0) return null

    return `New version available: v${latest} (installed v${installed}). Run: \`npm i -g @earendil-works/pi-coding-agent\``
  } catch {
    return null
  }
}

type StartupItem = { text: string; children?: string[] }

// Paths and package names can contain any character, so escape every ASCII punctuation character
// (CommonMark allows a backslash escape for all of them) to keep them from rendering as Markdown.
function escapeMarkdownText(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, '\\$&')
}

function buildStartupInfo(opts: {
  cwd: string
  piCommands: PiCommand[] | null
  piVersion: string | null
  updateNotice: string | null
}): string {
  const md: string[] = []

  if (opts.piVersion) {
    md.push(`NusaCode v${opts.piVersion}`) // NusaCode
    md.push('---')
    md.push('')
  }

  const addSection = (title: string, items: Array<string | StartupItem>) => {
    const cleaned = items
      .map(item => (typeof item === 'string' ? { text: item } : item))
      .map(item => ({ ...item, text: item.text.trim() }))
      .filter(item => item.text)
    if (!cleaned.length) return

    md.push(`## ${title}`)
    for (const item of cleaned) {
      md.push(`- ${escapeMarkdownText(item.text)}`)
      for (const child of item.children ?? []) md.push(`  - ${escapeMarkdownText(child)}`)
    }
    md.push('')
  }

  // Context
  const contextItems: string[] = []
  const contextPath = join(opts.cwd, 'AGENTS.md')
  if (existsSync(contextPath)) contextItems.push(contextPath)
  addSection('Context', contextItems)

  // pi reports the skills and prompt templates it actually loaded, so trust, settings and packages
  // are already applied.
  const piCommands = opts.piCommands ?? []
  addSection(
    'Skills',
    piCommands.filter(c => c.source === 'skill').map(c => c.path ?? c.name)
  )
  addSection(
    'Prompts',
    piCommands.filter(c => c.source === 'prompt').map(c => `/${c.name}`)
  )

  // Extensions
  const extItems: Array<string | StartupItem> = []
  const extDir = join(getAgentDir(), 'extensions')
  try {
    const exts = readdirSync(extDir).filter(f => f.endsWith('.ts') || f.endsWith('.js'))
    for (const f of exts) extItems.push(join(extDir, f))
  } catch {
    // ignore
  }

  // Also show npm packages from pi settings (global + project)
  const settingsPaths = [join(getAgentDir(), 'settings.json'), join(opts.cwd, '.pi', 'settings.json')]
  for (const settingsPath of settingsPaths) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as any
      const pkgs: string[] = Array.isArray(settings?.packages) ? settings.packages : []
      for (const pkg of pkgs) {
        const s = String(pkg)
        if (s.startsWith('npm:')) {
          extItems.push({ text: s, children: ['index.ts'] })
        } else {
          extItems.push(s)
        }
      }
    } catch {
      // ignore
    }
  }

  addSection('Extensions', extItems)

  if (opts.updateNotice) {
    md.push('---')
    md.push(opts.updateNotice)
    md.push('')
  }

  // Do NOT include themes (per request).
  return md.join('\n').trim() + '\n'
}
