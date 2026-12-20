import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { createCloudHistoryClient } from '@codebuff/common/desktop-cloud/history'
import {
  connectDevice,
  connectSshDevice,
  createSshProxyExecutor,
  type DeviceConnection,
  type DeviceExecutor,
  type SshDeviceConnection,
} from '@codebuff/sdk'

import { FREEBUFF_WEB_URL } from '../login/constants'
import {
  getAuthToken,
  getUserCredentials,
  loadStoredAuthToken,
} from '../utils/auth'
import { getConfigDir, tightenConfigDirMode } from '../utils/config-dir'
import {
  parseSshProxyArgs,
  selectCloudProject,
  sshProxyArgsIndex,
} from './ssh-proxy-args'

import type { CloudHistoryProject } from '@codebuff/common/desktop-cloud/history'

const USAGE = `Usage: freebuff ssh <host> <remote-folder> [options]

Binds an existing Cloud project to a folder on an SSH host. The local CLI keeps
its normal Cloud connection; each operation from Desktop or iOS is forwarded
over SSH to \`freebuff device-bridge\` on the host.

Options:
  --project <id-or-name>   Cloud project to bind (default: project named like the folder)
  --port <port>            SSH port
  --identity <file>        SSH private key
  --remote-command <path>  Freebuff executable on the host (default: freebuff)
  --api-host <url>         Freebuff web origin (default: the configured web app)
  --no-batch-mode          Allow an interactive SSH password prompt
  -h, --help               Show this help`

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  tightenConfigDirMode()
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      // Best effort; the files inside are also owner-only.
    }
  }
}

function getOrCreateInstallId(): string {
  const dir = getConfigDir()
  ensurePrivateDir(dir)
  const file = path.join(dir, 'device-install-id')
  try {
    const current = fs.readFileSync(file, 'utf8').trim()
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        current,
      )
    ) {
      return current
    }
  } catch {
    // First run: create the stable id below.
  }
  const id = randomUUID()
  fs.writeFileSync(file, id, { mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600)
    } catch {}
  }
  return id
}

function bindingRoot(key: string): string {
  const dir = path.join(
    getConfigDir(),
    'ssh-bindings',
    createHash('sha256').update(key).digest('hex').slice(0, 32),
  )
  ensurePrivateDir(dir)
  return dir
}

/**
 * The account id binds the folder to the Cloud project. It comes from the
 * stored profile when that profile holds this token, and from `/api/v1/me`
 * for token-only login (for example CODEBUFF_API_KEY or a profile without id).
 */
async function resolveAccountId(params: {
  apiHost: string
  token: string
  credentialsId?: string
}): Promise<string> {
  if (params.credentialsId) return params.credentialsId
  const response = await fetch(`${params.apiHost}/api/v1/me?fields=id`, {
    headers: { Authorization: `Bearer ${params.token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    throw new Error(`Account lookup answered ${response.status}`)
  }
  const body = (await response.json().catch(() => null)) as {
    id?: unknown
  } | null
  if (typeof body?.id !== 'string' || !body.id) {
    throw new Error('Account lookup returned no id')
  }
  return body.id
}

async function listAllProjects(
  apiHost: string,
  token: string,
): Promise<CloudHistoryProject[]> {
  const client = createCloudHistoryClient({
    baseUrl: `${apiHost}/api/v1/cloud/history`,
    getToken: () => token,
  })
  const projects: CloudHistoryProject[] = []
  let cursor: string | null | undefined
  for (let page = 0; page < 100; page++) {
    const result = await client.listProjects({ cursor, limit: 100 })
    projects.push(...result.items)
    if (!result.nextCursor) break
    cursor = result.nextCursor
  }
  return projects
}

export async function runCloudSshCommand(
  argv: readonly string[] = process.argv,
): Promise<number> {
  let parsed
  try {
    const index = sshProxyArgsIndex(argv)
    if (index === -1) throw new Error('command not found')
    parsed = parseSshProxyArgs(argv.slice(index))
  } catch (error) {
    process.stderr.write(
      `freebuff ssh: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`,
    )
    return 2
  }
  if (parsed.help) {
    process.stderr.write(`${USAGE}\n`)
    return 0
  }
  const host = parsed.host!
  const remoteCwd = parsed.cwd!

  await loadStoredAuthToken()
  const token = getAuthToken()
  const credentials = getUserCredentials()
  if (!token) {
    process.stderr.write(
      'freebuff ssh: Sign in first with `freebuff login`. The local CLI needs a Freebuff account to reach Desktop and iOS through Cloud.\n',
    )
    return 1
  }

  let apiHost: string
  try {
    const url = new URL(parsed.apiHost ?? FREEBUFF_WEB_URL)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('must use http or https')
    }
    apiHost = url.origin
  } catch (error) {
    process.stderr.write(
      `freebuff ssh: Invalid --api-host: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 2
  }

  let projects: CloudHistoryProject[]
  try {
    projects = await listAllProjects(apiHost, token)
  } catch (error) {
    process.stderr.write(
      `freebuff ssh: Could not list Cloud projects: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  }

  let project: CloudHistoryProject
  try {
    project = selectCloudProject(projects, parsed.project, remoteCwd)
  } catch (error) {
    process.stderr.write(
      `freebuff ssh: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  }

  let accountId: string
  try {
    accountId = await resolveAccountId({
      apiHost,
      token,
      credentialsId:
        credentials?.id && credentials.authToken === token
          ? credentials.id
          : undefined,
    })
  } catch (error) {
    process.stderr.write(
      `freebuff ssh: Could not resolve the account id: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  }

  process.stderr.write(
    `freebuff ssh: Connecting to ${host} and forwarding ${remoteCwd}...\n`,
  )
  let ssh: SshDeviceConnection
  try {
    ssh = await connectSshDevice({
      host,
      cwd: remoteCwd,
      port: parsed.port,
      identityFile: parsed.identityFile,
      remoteCommand: parsed.remoteCommand,
      batchMode: parsed.batchMode,
      onError: (error) => {
        process.stderr.write(
          `freebuff ssh: SSH transport: ${error instanceof Error ? error.message : String(error)}\n`,
        )
      },
    })
  } catch (error) {
    process.stderr.write(
      `freebuff ssh: Could not connect to ${host}: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  }

  let executor: DeviceExecutor
  try {
    executor = createSshProxyExecutor(ssh)
  } catch (error) {
    await ssh.stop()
    process.stderr.write(
      `freebuff ssh: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  }

  const installId = getOrCreateInstallId()
  const root = bindingRoot(
    JSON.stringify([apiHost, accountId, host, parsed.port ?? 22, remoteCwd]),
  )
  let connection: DeviceConnection
  try {
    connection = await connectDevice({
      apiHost,
      token,
      accountId,
      installId,
      root,
      project: { id: project.id, name: project.name },
      executor,
      onError: (error) => {
        process.stderr.write(
          `freebuff ssh: Cloud bridge: ${error instanceof Error ? error.message : String(error)}\n`,
        )
      },
    })
  } catch (error) {
    executor.close()
    await ssh.stop()
    process.stderr.write(
      `freebuff ssh: Could not connect the CLI to Cloud: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  }

  process.stderr.write(
    `freebuff ssh: Connected. Project "${project.name}" (${project.id}) now runs on ${host}:${remoteCwd}. Open it in Freebuff Desktop or the mobile app. Press Ctrl+C to stop.\n`,
  )

  await new Promise<void>((resolve) => {
    let stopping = false
    const finish = () => {
      if (stopping) return
      stopping = true
      clearInterval(statePoll)
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      resolve()
    }
    const onSignal = () => finish()
    const statePoll = setInterval(() => {
      if (connection.state() === 'stopped') finish()
    }, 1000)
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
  })
  await connection.stop()
  executor.close()
  await ssh.stop()
  return 0
}
