import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { serveSshDeviceBridge } from './ssh-bridge'
import { buildSshArgs, connectSshDevice, shellQuote } from './ssh'

import type { SshSpawn } from './ssh'
import type { SshDeviceBridgeServerFrame } from '@codebuff/common/desktop-cloud/ssh-device-bridge'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

type FakeOperationFrame = {
  type: 'operation'
  operation: { id: string; request: Record<string, unknown> }
}

const SESSION = '11111111-1111-4111-a111-111111111111'
const BINDING = '22222222-2222-4222-a222-222222222222'
const scope = { workspaceId: 'w1', runId: 'r1', mode: 'build' as const }

let dir: string
let root: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ssh-device-bridge-'))
  root = join(dir, 'project')
  await Bun.write(join(root, '.keep'), '')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

type FakeChild = ChildProcessWithoutNullStreams & {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
}

type FakeSsh = {
  spawn: SshSpawn
  child: () => FakeChild
  spawns: { command: string; args: string[] }[]
  cancels: string[]
  received: string[]
}

function fakeSsh(
  handlers: {
    onOperation?: (
      frame: FakeOperationFrame,
      send: (frame: SshDeviceBridgeServerFrame) => void,
    ) => void
    beforeReady?: (
      send: (frame: SshDeviceBridgeServerFrame) => void,
      child: FakeChild,
    ) => void
  } = {},
): FakeSsh {
  const spawns: { command: string; args: string[] }[] = []
  const cancels: string[] = []
  const received: string[] = []
  let lastChild: FakeChild | undefined

  const spawn: SshSpawn = (command, args) => {
    spawns.push({ command, args })
    const child = new EventEmitter() as unknown as FakeChild
    const input = new PassThrough()
    const output = new PassThrough()
    const errors = new PassThrough()
    let killed = false
    Object.assign(child, {
      stdin: input,
      stdout: output,
      stderr: errors,
      kill: () => {
        if (!killed) {
          killed = true
          queueMicrotask(() => child.emit('close', 0, 'SIGTERM'))
        }
        return true
      },
    })
    Object.defineProperty(child, 'killed', { get: () => killed })
    lastChild = child
    const send = (frame: SshDeviceBridgeServerFrame) => {
      output.write(JSON.stringify(frame) + '\n')
    }
    let buffer = ''
    input.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      for (
        let end = buffer.indexOf('\n');
        end >= 0;
        end = buffer.indexOf('\n')
      ) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        received.push(line)
        const frame = JSON.parse(line) as
          | {
              type: 'operation'
              operation: { id: string; request: Record<string, unknown> }
            }
          | { type: 'cancel'; id: string }
        if (frame.type === 'cancel') {
          cancels.push(frame.id)
          continue
        }
        if (handlers.onOperation) {
          handlers.onOperation(frame, send)
        } else if (frame.operation.request.method === 'manifest') {
          send({
            type: 'reply',
            id: frame.operation.id,
            result: { kind: 'value', value: [] },
          })
        } else {
          send({
            type: 'reply',
            id: frame.operation.id,
            result: { kind: 'exec', stdout: 'ok', stderr: '', statusCode: 0 },
          })
        }
      }
    })
    queueMicrotask(() => {
      if (handlers.beforeReady) {
        handlers.beforeReady(send, child)
        return
      }
      send({
        type: 'ready',
        protocolVersion: 1,
        context: {
          platform: 'linux',
          nativeTools: true,
          cwd: '/srv/app',
          rg: 'rg',
        },
      })
    })
    return child
  }

  return {
    spawn,
    child: () => {
      if (!lastChild) throw new Error('No ssh process was spawned')
      return lastChild
    },
    spawns,
    cancels,
    received,
  }
}

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(10)
  }
  throw new Error('Timed out waiting for test value')
}

describe('buildSshArgs', () => {
  test('uses OpenSSH config, disables forwards and quotes the remote folder', () => {
    const { command, args } = buildSshArgs({
      host: 'devbox',
      cwd: "/srv/my app/it's here",
      port: 2222,
      identityFile: '/tmp/key',
      sshArgs: ['-J', 'jump'],
      remoteCommand: '/opt/freebuff/bin/freebuff',
    })
    expect(command).toBe('ssh')
    expect(args).toContain('-T')
    expect(args).toContain('BatchMode=yes')
    expect(args).toContain('ClearAllForwardings=yes')
    expect(args).toContain('ForwardAgent=no')
    expect(args).toContain('PermitLocalCommand=no')
    expect(args).toContain('ConnectTimeout=15')
    expect(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2)).toEqual([
      '-p',
      '2222',
    ])
    expect(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2)).toEqual([
      '-i',
      '/tmp/key',
    ])
    expect(args).toContain('devbox')
    expect(args.at(-1)).toBe(
      `exec /opt/freebuff/bin/freebuff device-bridge --stdio --cwd ${shellQuote("/srv/my app/it's here")}`,
    )
    expect(args.at(-1)).toContain(`'/srv/my app/it'\\''s here'`)
  })

  test('rejects option-like hosts and shell characters in the remote command', () => {
    expect(() =>
      buildSshArgs({ host: '-oProxyCommand=x', cwd: '/srv/app' }),
    ).toThrow('SSH host is invalid')
    expect(() =>
      buildSshArgs({
        host: 'devbox',
        cwd: '/srv/app',
        remoteCommand: 'freebuff;rm',
      }),
    ).toThrow('SSH remote command must be')
    expect(() =>
      buildSshArgs({ host: 'devbox', cwd: '/srv/app', port: 0 }),
    ).toThrow('SSH port is invalid')
  })
})

describe('serveSshDeviceBridge', () => {
  test('sends ready, runs an operation and returns a reply', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const frames: SshDeviceBridgeServerFrame[] = []
    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) frames.push(JSON.parse(line))
      }
    })
    const serving = serveSshDeviceBridge({
      root,
      journal: join(dir, 'journal'),
      input,
      output,
    })

    const ready = await waitFor(() =>
      frames.find((frame) => frame.type === 'ready'),
    )
    expect(ready).toMatchObject({
      type: 'ready',
      protocolVersion: 1,
      context: { nativeTools: true },
    })
    if (ready?.type !== 'ready') throw new Error('Missing ready frame')
    expect(ready.context.cwd.endsWith('/project')).toBe(true)

    const id = '33333333-3333-4333-a333-333333333333'
    input.write(
      JSON.stringify({
        type: 'operation',
        operation: {
          id,
          sessionId: SESSION,
          bindingId: BINDING,
          expiresAt: Date.now() + 60_000,
          request: {
            method: 'tool',
            scope,
            name: 'write_file',
            input: { type: 'file', path: 'a.txt', content: 'over ssh' },
          },
        },
      }) + '\n',
    )
    const reply = await waitFor(() =>
      frames.find((frame) => frame.type === 'reply'),
    )
    expect(reply).toMatchObject({
      type: 'reply',
      id,
      result: { kind: 'value' },
    })
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('over ssh')

    input.end()
    await serving
  })

  test('cancels a running operation without replying to it', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const frames: SshDeviceBridgeServerFrame[] = []
    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) frames.push(JSON.parse(line))
      }
    })
    const serving = serveSshDeviceBridge({
      root,
      journal: join(dir, 'journal'),
      input,
      output,
    })
    await waitFor(() => frames.find((frame) => frame.type === 'ready'))

    const id = '44444444-4444-4444-a444-444444444444'
    input.write(
      JSON.stringify({
        type: 'operation',
        operation: {
          id,
          sessionId: SESSION,
          bindingId: BINDING,
          expiresAt: Date.now() + 60_000,
          request: {
            method: 'tool',
            scope,
            name: 'run_terminal_command',
            input: { command: 'sleep 30' },
          },
        },
      }) + '\n',
    )
    await Bun.sleep(100)
    input.write(JSON.stringify({ type: 'cancel', id }) + '\n')
    await Bun.sleep(100)
    expect(frames.find((frame) => frame.type === 'reply')).toBeUndefined()

    input.end()
    await serving
  })
})

describe('connectSshDevice', () => {
  test('starts ssh, waits for ready, and executes an operation', async () => {
    const ssh = fakeSsh()
    const device = await connectSshDevice({
      host: 'devbox',
      cwd: '/srv/app',
      spawn: ssh.spawn,
      readyTimeoutMs: 1000,
    })
    expect(device.state()).toBe('connected')
    expect(device.context).toMatchObject({ platform: 'linux', cwd: '/srv/app' })
    expect(ssh.spawns).toHaveLength(1)
    expect(ssh.spawns[0]!.args).toContain('devbox')

    const result = await device.execute({ method: 'manifest', scope })
    expect(result).toEqual({ kind: 'value', value: [] })
    expect(ssh.received).toHaveLength(1)
    const sent = JSON.parse(ssh.received[0]!) as {
      type: string
      operation: { sessionId: string; bindingId: string; request: unknown }
    }
    expect(sent.type).toBe('operation')
    expect(sent.operation.sessionId).toBe(device.target.sessionId)
    expect(sent.operation.bindingId).toBe(device.target.bindingId)
    expect(sent.operation.request).toEqual({ method: 'manifest', scope })

    await device.stop()
    expect(device.state()).toBe('stopped')
  })

  test('sends a cancel frame when the caller aborts', async () => {
    const ssh = fakeSsh({
      onOperation: () => {
        // Never answer: the caller must cancel.
      },
    })
    const device = await connectSshDevice({
      host: 'devbox',
      cwd: '/srv/app',
      spawn: ssh.spawn,
      readyTimeoutMs: 1000,
    })
    const id = '55555555-5555-4555-a555-555555555555'
    const caller = new AbortController()
    const pending = device.execute(
      { method: 'manifest', scope },
      { id, signal: caller.signal },
    )
    await waitFor(() => (ssh.received.length > 0 ? true : undefined))
    caller.abort()
    await expect(pending).rejects.toThrow('SSH device operation was cancelled')
    const cancelledId = await waitFor(() => ssh.cancels[0])
    expect(cancelledId).toBe(id)
    await device.stop()
  })

  test('reports stderr when ssh exits before ready', async () => {
    const ssh = fakeSsh({
      beforeReady: (send, child) => {
        child.stderr.write('Permission denied (publickey).\n')
        child.stderr.end()
        setTimeout(() => child.emit('close', 255, null), 10)
      },
    })
    await expect(
      connectSshDevice({
        host: 'devbox',
        cwd: '/srv/app',
        spawn: ssh.spawn,
        readyTimeoutMs: 1000,
      }),
    ).rejects.toThrow('Permission denied (publickey)')
  })
})
