/**
 * Device connection to a CLI on another computer over SSH.
 *
 * Like Codex's desktop SSH connections, this starts the CLI through the
 * computer's OpenSSH client:
 *   ssh <host> freebuff device-bridge --stdio --cwd <folder>
 * and then speaks the same device-operation protocol the Cloud bridge uses
 * (common/src/desktop-cloud/ssh-device-bridge.ts). SSH authenticates and
 * encrypts the connection. Agent forwarding, local commands and all port
 * forwarding are off, even if ~/.ssh/config turns them on.
 *
 * Operations are never retried automatically: a changing operation may have
 * run before the SSH stream broke. A caller that needs a retry passes the same
 * `id` again; the remote executor's journal answers the saved result or fails
 * closed.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import {
  SSH_DEVICE_BRIDGE_COMMAND,
  SSH_DEVICE_BRIDGE_MAX_FRAME_BYTES,
  SSH_DEVICE_BRIDGE_PROTOCOL_VERSION,
  SSH_DEVICE_BRIDGE_STDIO_FLAG,
  sshDeviceBridgeServerFrame,
  type SshDeviceBridgeClientFrame,
  type SshDeviceBridgeContext,
} from '@codebuff/common/desktop-cloud/ssh-device-bridge'
import {
  deviceOperationMs,
  type DeviceExecutionTarget,
  type DeviceOperation,
  type DeviceRequest,
  type DeviceResult,
} from '@codebuff/common/desktop-cloud/device-execution'

import { DeviceConnectionError, type DeviceConnectionState } from './connection'

import type { ChildProcessWithoutNullStreams } from 'node:child_process'

const DEFAULT_RECONNECT_DELAYS_MS = [250, 1000, 3000, 10_000, 30_000]
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 15
const DEFAULT_READY_TIMEOUT_MS = 20_000
const STDERR_LIMIT = 8 * 1024

export type SshSpawn = (
  command: string,
  args: string[],
  options: {
    stdio: ['pipe', 'pipe', 'pipe']
    env: NodeJS.ProcessEnv
    windowsHide: boolean
  },
) => ChildProcessWithoutNullStreams

export type SshDeviceOptions = {
  /** A host alias from ~/.ssh/config, or user@hostname. */
  host: string
  /** Folder on the SSH host where the CLI runs its tools. */
  cwd: string
  port?: number
  identityFile?: string
  /** Extra OpenSSH options placed before the destination, e.g. `-J`, `jump`. */
  sshArgs?: string[]
  /** CLI executable on the remote host (default: `freebuff`). */
  remoteCommand?: string
  /** Disable password and host-key prompts (default: true). */
  batchMode?: boolean
  connectTimeoutSeconds?: number
  readyTimeoutMs?: number
  reconnectDelaysMs?: number[]
  spawn?: SshSpawn
  /** Transport failures that are being retried, never shown to the model. */
  onError?: (error: unknown) => void
}

export type SshDeviceExecuteOptions = {
  id?: string
  expiresAt?: number
  signal?: AbortSignal
}

export type SshDeviceConnection = {
  /** Identifies this connection's operations to the remote journal. */
  target: DeviceExecutionTarget
  /** The remote CLI's executor context from its `ready` frame. */
  context: SshDeviceBridgeContext
  state(): DeviceConnectionState
  /** Run one device request; the same id reuses the remote journal receipt. */
  execute(
    request: DeviceRequest,
    options?: SshDeviceExecuteOptions,
  ): Promise<DeviceResult>
  /** Send an already-built operation, e.g. one that Cloud queued. */
  sendOperation(
    operation: DeviceOperation,
    options?: { signal?: AbortSignal },
  ): Promise<DeviceResult>
  /** Ask the remote executor to abort a running operation. */
  cancel(id: string): void
  stop(): Promise<void>
}

/** POSIX single-quoted shell word, safe for paths with spaces or quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function checkNoNul(value: string, name: string) {
  if (value.includes('\0'))
    throw new DeviceConnectionError(`SSH ${name} is invalid`)
}

function validateHost(host: string) {
  if (
    !host ||
    host.length > 512 ||
    host.startsWith('-') ||
    /[\s\0\r\n]/.test(host)
  )
    throw new DeviceConnectionError('SSH host is invalid')
}

function validateCwd(cwd: string) {
  if (!cwd || cwd.length > 4096 || /[\0\r\n]/.test(cwd))
    throw new DeviceConnectionError('SSH working folder is invalid')
}

function validateRemoteCommand(remoteCommand: string) {
  if (
    !/^[A-Za-z0-9_./~+-]+$/.test(remoteCommand) ||
    remoteCommand.startsWith('-')
  )
    throw new DeviceConnectionError(
      'SSH remote command must be a CLI name or path without shell characters',
    )
}

export function buildSshArgs(params: {
  host: string
  cwd: string
  port?: number
  identityFile?: string
  sshArgs?: string[]
  remoteCommand?: string
  batchMode?: boolean
  connectTimeoutSeconds?: number
}): { command: string; args: string[] } {
  validateHost(params.host)
  validateCwd(params.cwd)
  if (
    params.port !== undefined &&
    (!Number.isInteger(params.port) || params.port < 1 || params.port > 65535)
  )
    throw new DeviceConnectionError('SSH port is invalid')
  const remoteCommand = params.remoteCommand ?? 'freebuff'
  validateRemoteCommand(remoteCommand)
  const extraArgs = params.sshArgs ?? []
  for (const arg of extraArgs) checkNoNul(arg, 'argument')
  if (params.identityFile !== undefined)
    checkNoNul(params.identityFile, 'identity file')

  const connectTimeout = Math.max(
    1,
    Math.floor(params.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT_SECONDS),
  )
  const args = [
    '-T',
    '-o',
    `BatchMode=${params.batchMode === false ? 'no' : 'yes'}`,
    // Match Claude Desktop's SSH posture: the remote shell is the whole
    // feature, so never carry agent credentials or open forwards from config.
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ForwardAgent=no',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
  ]
  if (params.port !== undefined) args.push('-p', String(params.port))
  if (params.identityFile) args.push('-i', params.identityFile)
  args.push(...extraArgs, params.host)
  args.push(
    `exec ${remoteCommand} ${SSH_DEVICE_BRIDGE_COMMAND} ${SSH_DEVICE_BRIDGE_STDIO_FLAG} --cwd ${shellQuote(params.cwd)}`,
  )
  return { command: 'ssh', args }
}

type PendingOperation = {
  resolve: (result: DeviceResult) => void
  reject: (error: Error) => void
  abort: AbortController
  timer: ReturnType<typeof setTimeout>
}

type Transport = {
  child: ChildProcessWithoutNullStreams
  ready: Promise<SshDeviceBridgeContext>
  closed: Promise<void>
  write(frame: SshDeviceBridgeClientFrame): Promise<void>
  kill(): void
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function connectSshDevice(
  params: SshDeviceOptions,
): Promise<SshDeviceConnection> {
  const { command, args } = buildSshArgs(params)
  const reconnectDelays =
    params.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS
  const spawnProcess: SshSpawn =
    params.spawn ??
    ((binary, argv, options) =>
      spawn(binary, argv, options) as ChildProcessWithoutNullStreams)
  const target: DeviceExecutionTarget = {
    sessionId: randomUUID(),
    bindingId: randomUUID(),
  }
  const life = new AbortController()
  const pending = new Map<string, PendingOperation>()
  let state: DeviceConnectionState = 'connecting'
  let active: Transport | undefined

  function rejectPending(error: Error) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      entry.abort.abort()
      pending.delete(id)
      entry.reject(error)
    }
  }

  function openTransport(): Transport {
    const child = spawnProcess(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
      windowsHide: true,
    })
    let nextStderr = ''
    let closedResolve: () => void = () => {}
    const closed = new Promise<void>((resolve) => {
      closedResolve = resolve
    })
    let readyResolve: (value: SshDeviceBridgeContext) => void = () => {}
    let readyReject: (error: Error) => void = () => {}
    const ready = new Promise<SshDeviceBridgeContext>((resolve, reject) => {
      readyResolve = resolve
      readyReject = reject
    })
    let settledReady = false
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    const failReady = (error: Error) => {
      if (settledReady) return
      settledReady = true
      if (readyTimer) clearTimeout(readyTimer)
      readyReject(error)
    }
    readyTimer = setTimeout(() => {
      failReady(new DeviceConnectionError('SSH device connection timed out'))
      child.kill('SIGKILL')
    }, params.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS)

    let transport: Transport | undefined
    let writeChain: Promise<void> = Promise.resolve()
    const write = (frame: SshDeviceBridgeClientFrame) => {
      const payload = JSON.stringify(frame) + '\n'
      writeChain = writeChain.then(
        () =>
          new Promise<void>((resolve, reject) => {
            if (child.stdin.destroyed || child.stdin.writableEnded) {
              reject(new DeviceConnectionError('SSH device stream is closed'))
              return
            }
            child.stdin.write(payload, (error) => {
              if (error) reject(error)
              else resolve()
            })
          }),
      )
      return writeChain
    }

    let stdoutBuffer = ''
    const decoder = new TextDecoder()
    const handleLine = (line: string) => {
      if (!line.trim()) return
      let raw: unknown
      try {
        raw = JSON.parse(line)
      } catch {
        params.onError?.(new DeviceConnectionError('Invalid SSH device frame'))
        return
      }
      const parsed = sshDeviceBridgeServerFrame.safeParse(raw)
      if (!parsed.success) {
        params.onError?.(new DeviceConnectionError('Invalid SSH device frame'))
        return
      }
      const frame = parsed.data
      if (frame.type === 'ready') {
        if (frame.protocolVersion !== SSH_DEVICE_BRIDGE_PROTOCOL_VERSION) {
          failReady(
            new DeviceConnectionError(
              'SSH device protocol version is not supported',
            ),
          )
          child.kill('SIGTERM')
          return
        }
        settledReady = true
        if (readyTimer) clearTimeout(readyTimer)
        readyResolve(frame.context)
        return
      }
      if (frame.type === 'error') {
        params.onError?.(new DeviceConnectionError(frame.message))
        return
      }
      const entry = pending.get(frame.id)
      if (!entry) return
      pending.delete(frame.id)
      clearTimeout(entry.timer)
      entry.resolve(frame.result)
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += decoder.decode(chunk, { stream: true })
      for (
        let end = stdoutBuffer.indexOf('\n');
        end >= 0;
        end = stdoutBuffer.indexOf('\n')
      ) {
        const line = stdoutBuffer.slice(0, end)
        stdoutBuffer = stdoutBuffer.slice(end + 1)
        handleLine(line)
      }
      // A complete frame is handled above; only an incomplete line is bounded here.
      if (Buffer.byteLength(stdoutBuffer) > SSH_DEVICE_BRIDGE_MAX_FRAME_BYTES) {
        params.onError?.(
          new DeviceConnectionError('SSH device frame is too large'),
        )
        child.kill('SIGKILL')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      nextStderr = (nextStderr + chunk).slice(-STDERR_LIMIT)
    })
    // Writes can race a closed SSH process; the exit handler reports the loss.
    child.stdin.on('error', () => {})
    child.on('error', (error) => {
      const failure = new DeviceConnectionError(
        `Could not start ssh: ${error.message}`,
      )
      failReady(failure)
      params.onError?.(failure)
      if (active === transport) {
        active = undefined
        rejectPending(failure)
      }
      closedResolve()
    })
    child.on('close', () => {
      if (readyTimer) clearTimeout(readyTimer)
      const detail = nextStderr.trim()
      const error = new DeviceConnectionError(
        detail
          ? `SSH device connection closed: ${detail}`
          : 'SSH device connection closed',
      )
      failReady(error)
      if (active === transport) {
        active = undefined
        rejectPending(error)
      }
      closedResolve()
    })

    transport = {
      child,
      ready,
      closed,
      write,
      kill: () => {
        try {
          child.kill('SIGTERM')
        } catch {}
      },
    }
    return transport
  }

  let resolveInitial: (value: SshDeviceBridgeContext) => void = () => {}
  let rejectInitial: (error: Error) => void = () => {}
  let initialSettled = false
  const initial = new Promise<SshDeviceBridgeContext>((resolve, reject) => {
    resolveInitial = resolve
    rejectInitial = reject
  })

  void (async () => {
    let attempt = 0
    while (!life.signal.aborted) {
      const transport = openTransport()
      active = transport
      try {
        const readyContext = await transport.ready
        if (life.signal.aborted) break
        attempt = 0
        state = 'connected'
        if (!initialSettled) {
          initialSettled = true
          resolveInitial(readyContext)
        }
        await transport.closed
      } catch (error) {
        const failure =
          error instanceof Error
            ? error
            : new DeviceConnectionError('SSH device connection failed')
        if (!initialSettled) {
          initialSettled = true
          state = 'stopped'
          rejectInitial(failure)
          transport.kill()
          return
        }
        params.onError?.(failure)
        await transport.closed
      }
      if (life.signal.aborted) return
      if (active === transport) active = undefined
      state = 'reconnecting'
      const delay =
        reconnectDelays[Math.min(attempt++, reconnectDelays.length - 1)] ?? 1000
      await sleep(delay)
    }
  })()

  let initialContext: SshDeviceBridgeContext
  try {
    initialContext = await initial
  } catch (error) {
    life.abort()
    active?.kill()
    throw error
  }

  function sendOperation(
    operation: DeviceOperation,
    options: { signal?: AbortSignal } = {},
  ): Promise<DeviceResult> {
    const transport = active
    if (state !== 'connected' || !transport || life.signal.aborted)
      return Promise.reject(
        new DeviceConnectionError('SSH device is not connected'),
      )
    if (operation.expiresAt <= Date.now())
      return Promise.reject(
        new DeviceConnectionError('SSH device operation expired'),
      )
    if (pending.has(operation.id))
      return Promise.reject(
        new DeviceConnectionError('SSH device operation is already pending'),
      )
    if (options.signal?.aborted)
      return Promise.reject(
        new DeviceConnectionError('SSH device operation was cancelled'),
      )

    const result = new Promise<DeviceResult>((resolve, reject) => {
      const abort = new AbortController()
      const remaining = Math.max(1, operation.expiresAt - Date.now())
      const timer = setTimeout(() => {
        const current = pending.get(operation.id)
        if (!current) return
        pending.delete(operation.id)
        current.abort.abort()
        void transport
          .write({ type: 'cancel', id: operation.id })
          .catch(() => {})
        current.reject(
          new DeviceConnectionError('SSH device operation timed out'),
        )
      }, remaining)
      const entry: PendingOperation = { resolve, reject, abort, timer }
      pending.set(operation.id, entry)
      abort.signal.addEventListener('abort', () => {
        const current = pending.get(operation.id)
        if (!current) return
        pending.delete(operation.id)
        clearTimeout(current.timer)
        current.reject(
          new DeviceConnectionError('SSH device operation was cancelled'),
        )
      })
    })
    const onAbort = () => {
      const current = pending.get(operation.id)
      if (!current) return
      // The abort listener removes it and rejects the result promise.
      current.abort.abort()
      void transport.write({ type: 'cancel', id: operation.id }).catch(() => {})
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    return transport
      .write({ type: 'operation', operation })
      .catch((error: unknown) => {
        const current = pending.get(operation.id)
        if (current) {
          pending.delete(operation.id)
          clearTimeout(current.timer)
          current.abort.abort()
          current.reject(
            error instanceof Error
              ? error
              : new DeviceConnectionError('SSH device write failed'),
          )
        }
      })
      .then(() => result)
      .finally(() => options.signal?.removeEventListener('abort', onAbort))
  }

  return {
    target,
    context: initialContext,
    state: () => state,
    sendOperation,
    async execute(request, options = {}) {
      const operation: DeviceOperation = {
        id: options.id ?? randomUUID(),
        sessionId: target.sessionId,
        bindingId: target.bindingId,
        expiresAt:
          options.expiresAt ??
          Date.now() + Math.max(1, deviceOperationMs(request)),
        request,
      }
      return sendOperation(operation, { signal: options.signal })
    },
    cancel(id) {
      const entry = pending.get(id)
      if (entry) entry.abort.abort()
      const transport = active
      if (transport && state === 'connected')
        void transport.write({ type: 'cancel', id }).catch(() => {})
    },
    async stop() {
      if (state === 'stopped') return
      state = 'stopped'
      life.abort()
      rejectPending(new DeviceConnectionError('SSH device connection stopped'))
      const transport = active
      active = undefined
      transport?.kill()
      if (transport) await Promise.race([transport.closed, sleep(1000)])
    },
  }
}
