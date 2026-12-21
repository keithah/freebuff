export const DEVICE_BRIDGE_COMMAND = 'device-bridge'
export const DEVICE_BRIDGE_STDIO_FLAG = '--stdio'

export type DeviceBridgeArgs = {
  cwd?: string
  help: boolean
}

/**
 * Returns the index just past the command token, or -1 when this is not the
 * device-bridge command.
 *
 * A compiled binary has argv `["bun", "/$bunfs/root/freebuff", "ssh", ...]`.
 * Running from source puts the script at argv[1] and the command at argv[2]
 * (`bun src/entry.ts ssh`). Some launchers expose argv without the bun prefix,
 * so argv[1] may also be the command itself. Checking the script or bunfs path
 * keeps `freebuff --cwd ssh` from being mistaken for the command.
 */
export function commandArgsIndex(
  argv: readonly string[],
  command: string,
): number {
  if (argv[1] === command) return 2
  const script = argv[1] ?? ''
  const isScript =
    /(?:^|[\\/])entry\.[cm]?[jt]s$/.test(script) || script.startsWith('/$bunfs/')
  if (isScript && argv[2] === command) return 3
  return -1
}

export function deviceBridgeArgsIndex(argv: readonly string[]): number {
  return commandArgsIndex(argv, DEVICE_BRIDGE_COMMAND)
}

export function isDeviceBridgeInvocation(argv: readonly string[]): boolean {
  return deviceBridgeArgsIndex(argv) !== -1
}

/**
 * The protocol owns stdout. Some imported modules log on load (for example
 * common/env.ts in development), so send console output to stderr before the
 * bridge modules load.
 */
export function redirectConsoleToStderr(): void {
  const write = (...values: unknown[]) => {
    process.stderr.write(
      values
        .map((value) =>
          typeof value === 'string' ? value : Bun.inspect(value),
        )
        .join(' ') + '\n',
    )
  }
  console.log = write
  console.info = write
  console.debug = write
  console.warn = write
}

export function parseDeviceBridgeArgs(
  argv: readonly string[],
): DeviceBridgeArgs {
  const args: DeviceBridgeArgs = { help: false }
  let stdio = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === DEVICE_BRIDGE_STDIO_FLAG) {
      stdio = true
    } else if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--cwd') {
      const value = argv[++i]
      if (!value || value.startsWith('-')) {
        throw new Error('--cwd needs a folder')
      }
      args.cwd = value
    } else if (arg.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length)
      if (!value) throw new Error('--cwd needs a folder')
      args.cwd = value
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  if (!args.help && !stdio) {
    throw new Error(`${DEVICE_BRIDGE_STDIO_FLAG} is required`)
  }
  return args
}
