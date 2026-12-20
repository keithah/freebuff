import { commandArgsIndex } from './device-bridge-args'

export const SSH_PROXY_COMMAND = 'ssh'

export type SshProxyArgs = {
  help: boolean
  host?: string
  cwd?: string
  project?: string
  port?: number
  identityFile?: string
  remoteCommand?: string
  apiHost?: string
  batchMode: boolean
}

export function sshProxyArgsIndex(argv: readonly string[]): number {
  return commandArgsIndex(argv, SSH_PROXY_COMMAND)
}

export function isSshProxyInvocation(argv: readonly string[]): boolean {
  return sshProxyArgsIndex(argv) !== -1
}

export function parseSshProxyArgs(argv: readonly string[]): SshProxyArgs {
  const args: SshProxyArgs = { help: false, batchMode: true }
  const positional: string[] = []
  const nextValue = (index: number, flag: string): string => {
    const value = argv[index + 1]
    if (!value) throw new Error(`${flag} needs a value`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--project') {
      args.project = nextValue(i, arg)
      i++
    } else if (arg.startsWith('--project=')) {
      args.project = arg.slice('--project='.length)
      if (!args.project) throw new Error('--project needs a value')
    } else if (arg === '--port') {
      const raw = nextValue(i, arg)
      args.port = Number(raw)
      if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
        throw new Error('--port must be an integer from 1 to 65535')
      }
      i++
    } else if (arg === '--identity') {
      args.identityFile = nextValue(i, arg)
      i++
    } else if (arg === '--remote-command') {
      args.remoteCommand = nextValue(i, arg)
      i++
    } else if (arg === '--api-host') {
      args.apiHost = nextValue(i, arg)
      i++
    } else if (arg === '--no-batch-mode') {
      args.batchMode = false
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown argument: ${arg}`)
    } else {
      positional.push(arg)
    }
  }
  if (args.help) return args
  if (positional.length !== 2) {
    throw new Error('Expected <host> <remote-folder>')
  }
  args.host = positional[0]
  args.cwd = positional[1]
  return args
}

/** Pick the Cloud project this SSH target binds to, by id or name. */
export function selectCloudProject<T extends { id: string; name: string }>(
  projects: readonly T[],
  wanted: string | undefined,
  remoteCwd: string,
): T {
  if (wanted) {
    const byId = projects.find((project) => project.id === wanted)
    if (byId) return byId
    const lower = wanted.toLowerCase()
    const byName = projects.filter(
      (project) => project.name.toLowerCase() === lower,
    )
    if (byName.length === 1) return byName[0]!
    if (byName.length > 1) {
      throw new Error(
        `More than one project is named "${wanted}". Pass the project id instead: ${byName
          .map((project) => `${project.name} (${project.id})`)
          .join(', ')}`,
      )
    }
    throw new Error(`No Cloud project matches "${wanted}"`)
  }

  const folderName = remoteCwd
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop()
  const byFolder = projects.filter(
    (project) => project.name.toLowerCase() === folderName?.toLowerCase(),
  )
  if (byFolder.length === 1) return byFolder[0]!
  if (byFolder.length > 1) {
    throw new Error(
      `More than one project is named "${folderName}". Pass --project <id-or-name>.`,
    )
  }
  const available = projects
    .slice(0, 20)
    .map((project) => `${project.name} (${project.id})`)
    .join(', ')
  throw new Error(
    `No Cloud project is named "${folderName}". Pass --project <id-or-name>${available ? `; available: ${available}` : ''}`,
  )
}
