/**
 * End-to-end test for `freebuff ssh` against a fake Cloud HTTP server and a
 * fake `ssh` executable. The fake ssh runs the real `device-bridge --stdio`
 * on a temp folder, so the whole chain is exercised:
 *   CLI -> fake Cloud -> connectDevice -> SSH proxy -> device-bridge -> file.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

const SESSION_ID = '11111111-1111-4111-a111-111111111111'
const DEVICE_TOKEN = 'device-session-token-123'
const OPERATION_ID = '33333333-3333-4333-a333-333333333333'
const PROJECT_ID = 'proj-1'
const ACCOUNT_ID = 'acct-from-me'
const AUTH_TOKEN = 'token-only-login-token'

const repoRoot = path.resolve(import.meta.dir, '../../..')
const entryPath = path.join(repoRoot, 'cli/src/entry.ts')

const TEST_CLIENT_ENV = {
  NEXT_PUBLIC_CB_ENVIRONMENT: 'test',
  NEXT_PUBLIC_CODEBUFF_APP_URL: 'http://localhost:3000',
  NEXT_PUBLIC_SUPPORT_EMAIL: 'support@freebuff.com',
  NEXT_PUBLIC_POSTHOG_API_KEY: 'test-posthog-key',
  NEXT_PUBLIC_POSTHOG_HOST_URL: 'https://us.i.posthog.com',
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_placeholder',
  NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL:
    'https://billing.stripe.com/p/login/test_placeholder',
  NEXT_PUBLIC_WEB_PORT: '3000',
}

type ConnectBody = {
  registration: { deviceId: string; bindingId: string; context: unknown }
  project: { id: string; name: string }
}

type Captured = {
  meAuth: (string | null)[]
  connect?: ConnectBody
  results: { id: string; result: { kind: string } }[]
  authorizedTokens: (string | null)[]
  deletedSessions: string[]
}

let dir: string
let configDir: string
let remoteDir: string
let binDir: string
let sshLog: string
let server: ReturnType<typeof Bun.serve>
let captured: Captured
let resultResolve: (value: { id: string; result: { kind: string } }) => void
let resultPromise: Promise<{ id: string; result: { kind: string } }>

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freebuff-ssh-int-'))
  configDir = path.join(dir, 'config')
  remoteDir = path.join(dir, 'fake-app')
  binDir = path.join(dir, 'bin')
  sshLog = path.join(dir, 'ssh-args.log')
  fs.mkdirSync(remoteDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })

  captured = {
    meAuth: [],
    results: [],
    authorizedTokens: [],
    deletedSessions: [],
  }
  resultPromise = new Promise((resolve) => {
    resultResolve = resolve
  })

  const encoder = new TextEncoder()
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const pathname = url.pathname
      if (pathname === '/api/v1/me') {
        captured.meAuth.push(req.headers.get('authorization'))
        return Response.json({ id: ACCOUNT_ID })
      }
      if (pathname === '/api/v1/cloud/history/projects') {
        return Response.json({
          items: [
            {
              id: PROJECT_ID,
              name: 'fake-app',
              createdAt: new Date().toISOString(),
            },
          ],
          nextCursor: null,
        })
      }
      if (pathname === '/api/v1/cloud/device-execution/capabilities') {
        return Response.json({
          enabled: true,
          protocolVersion: 1,
          methods: ['read_file', 'list_directory'],
          nativeProtocolVersion: 3,
          connect: true,
        })
      }
      if (pathname === '/api/v1/cloud/device-execution/connect') {
        if (req.method !== 'POST') return new Response(null, { status: 405 })
        const body = (await req.json()) as ConnectBody
        captured.connect = body
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (value: unknown) =>
              controller.enqueue(encoder.encode(JSON.stringify(value) + '\n'))
            send({ type: 'ready' })
            setTimeout(() => {
              try {
                send({
                  type: 'operation',
                  operation: {
                    id: OPERATION_ID,
                    sessionId: SESSION_ID,
                    bindingId: body.registration.bindingId,
                    expiresAt: Date.now() + 60_000,
                    request: {
                      method: 'tool',
                      scope: {
                        workspaceId: 'w1',
                        runId: 'r1',
                        mode: 'build',
                      },
                      name: 'write_file',
                      input: {
                        type: 'file',
                        path: 'hello.txt',
                        content: 'written over ssh',
                      },
                    },
                  },
                })
              } catch {
                // The client may have closed the stream already.
              }
            }, 200)
          },
        })
        return new Response(stream, {
          headers: {
            'content-type': 'application/x-ndjson',
            'x-freebuff-device-session': SESSION_ID,
            'x-freebuff-device-token': DEVICE_TOKEN,
            'x-freebuff-device-project': PROJECT_ID,
          },
        })
      }
      const match = pathname.match(
        /^\/api\/v1\/cloud\/device-execution\/([^/]+)\/(authorize|results|connection)$/,
      )
      if (match) {
        const [, sessionId, action] = match
        if (action === 'connection' && req.method === 'DELETE') {
          captured.deletedSessions.push(sessionId!)
          return new Response(null, { status: 204 })
        }
        if (action === 'authorize') {
          captured.authorizedTokens.push(
            req.headers.get('x-freebuff-device-token'),
          )
          return new Response(null, { status: 204 })
        }
        if (action === 'results') {
          const body = (await req.json()) as {
            id: string
            result: { kind: string }
          }
          captured.results.push(body)
          resultResolve(body)
          return new Response(null, { status: 204 })
        }
      }
      return Response.json({ error: 'not found' }, { status: 404 })
    },
  })

  // Fake ssh: record its arguments, then serve the real device-bridge over stdio.
  const fakeSsh = path.join(binDir, 'ssh')
  fs.writeFileSync(
    fakeSsh,
    [
      '#!/bin/sh',
      'printf "%s\\n" "$@" > "$FAKE_SSH_LOG"',
      'exec "$FAKE_SSH_BUN" "$FAKE_SSH_ENTRY" device-bridge --stdio --cwd "$FAKE_SSH_CWD"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
})

afterEach(() => {
  server.stop(true)
  fs.rmSync(dir, { recursive: true, force: true })
})

function withTimeout<T>(promise: Promise<T>, ms: number, message: string) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(message)), ms),
    ),
  ])
}

describe('freebuff ssh end-to-end', () => {
  test('token-only login resolves the account id and forwards a Cloud operation over SSH', async () => {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...TEST_CLIENT_ENV,
      NODE_ENV: 'test',
      BUN_ENV: 'test',
      HOME: dir,
      FREEBUFF_CONFIG_DIR: configDir,
      CODEBUFF_API_KEY: AUTH_TOKEN,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      FAKE_SSH_LOG: sshLog,
      FAKE_SSH_BUN: process.execPath,
      FAKE_SSH_ENTRY: entryPath,
      FAKE_SSH_CWD: remoteDir,
    }
    delete env.CODEBUFF_LOCAL_BUILD

    const proc = Bun.spawn(
      [
        process.execPath,
        entryPath,
        'ssh',
        'fakehost',
        remoteDir,
        '--project',
        'fake-app',
        '--api-host',
        `http://127.0.0.1:${server.port}`,
        '--remote-command',
        '/opt/freebuff',
      ],
      {
        cwd: repoRoot,
        env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const stdoutPromise = new Response(proc.stdout).text()
    const stderrPromise = new Response(proc.stderr).text()

    try {
      const answer = await withTimeout(
        resultPromise,
        20_000,
        'Timed out waiting for the Cloud result',
      )
      expect(answer.id).toBe(OPERATION_ID)
      expect(answer.result.kind).toBe('value')
      expect(fs.readFileSync(path.join(remoteDir, 'hello.txt'), 'utf8')).toBe(
        'written over ssh',
      )

      // Token-only login: no credentials.json, id came from /api/v1/me.
      expect(captured.meAuth).toEqual([`Bearer ${AUTH_TOKEN}`])
      expect(fs.existsSync(path.join(configDir, 'credentials.json'))).toBe(
        false,
      )

      // Cloud registration binds the selected project and the install id.
      expect(captured.connect?.project).toEqual({
        id: PROJECT_ID,
        name: 'fake-app',
      })
      const installId = fs
        .readFileSync(path.join(configDir, 'device-install-id'), 'utf8')
        .trim()
      expect(captured.connect?.registration.deviceId).toBe(installId)
      expect(captured.connect?.registration.context).toMatchObject({
        platform: process.platform,
        nativeTools: true,
        cwd: fs.realpathSync(remoteDir),
      })

      // Device token authenticated authorize and results.
      expect(captured.authorizedTokens).toEqual([DEVICE_TOKEN])
      expect(captured.results).toHaveLength(1)

      // SSH used the hardened OpenSSH options and remote bridge command.
      const sshArgs = fs.readFileSync(sshLog, 'utf8').trim().split('\n')
      expect(sshArgs).toContain('fakehost')
      expect(sshArgs).toContain('BatchMode=yes')
      expect(sshArgs).toContain('ClearAllForwardings=yes')
      expect(sshArgs).toContain('ForwardAgent=no')
      expect(sshArgs).toContain('PermitLocalCommand=no')
      expect(sshArgs.at(-1)).toBe(
        `exec /opt/freebuff device-bridge --stdio --cwd '${remoteDir}'`,
      )

      proc.kill('SIGINT')
      const exitCode = await withTimeout(
        proc.exited,
        5_000,
        'freebuff ssh did not exit after SIGINT',
      )
      expect(exitCode).toBe(0)
      expect(captured.deletedSessions).toEqual([SESSION_ID])
    } catch (error) {
      proc.kill('SIGKILL')
      const [stdout, stderr] = await Promise.all([
        stdoutPromise,
        stderrPromise,
      ]).catch(() => ['', ''])
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n` +
          `stdout:\n${stdout}\nstderr:\n${stderr}`,
        { cause: error },
      )
    }
  }, 30_000)
})
