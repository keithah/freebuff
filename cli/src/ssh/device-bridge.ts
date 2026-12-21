import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { getConfigDir, tightenConfigDirMode } from '../utils/config-dir'
import {
  DEVICE_BRIDGE_COMMAND,
  DEVICE_BRIDGE_STDIO_FLAG,
  deviceBridgeArgsIndex,
  isDeviceBridgeInvocation,
  parseDeviceBridgeArgs,
  redirectConsoleToStderr,
  type DeviceBridgeArgs,
} from './device-bridge-args'

const USAGE = `Usage: freebuff ${DEVICE_BRIDGE_COMMAND} ${DEVICE_BRIDGE_STDIO_FLAG} [--cwd <folder>]

Runs the Freebuff device executor over stdin/stdout for an SSH connection.
This command speaks the device-bridge JSON line protocol on stdout.`

export { isDeviceBridgeInvocation, parseDeviceBridgeArgs }

function journalDirectory(root: string): string {
  const base = path.join(getConfigDir(), 'ssh-device-bridge')
  const folder = path.join(
    base,
    createHash('sha256').update(root).digest('hex').slice(0, 32),
  )
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  tightenConfigDirMode()
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(base, 0o700)
      fs.chmodSync(folder, 0o700)
    } catch {
      // Best-effort: the executor still keeps receipts owner-only.
    }
  }
  return folder
}

/**
 * Entry point for `freebuff device-bridge`. No login, renderer, analytics or
 * TUI starts here: SSH supplies authentication, and stdout carries frames only.
 */
export async function runDeviceBridgeCommand(
  argv: readonly string[] = process.argv,
): Promise<number> {
  redirectConsoleToStderr()
  const commandIndex = deviceBridgeArgsIndex(argv)
  let parsed: DeviceBridgeArgs
  try {
    if (commandIndex === -1) throw new Error('command not found')
    parsed = parseDeviceBridgeArgs(argv.slice(commandIndex))
  } catch (error) {
    process.stderr.write(
      `freebuff ${DEVICE_BRIDGE_COMMAND}: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`,
    )
    return 2
  }
  if (parsed.help) {
    process.stderr.write(`${USAGE}\n`)
    return 0
  }

  const root = path.resolve(parsed.cwd ?? process.cwd())
  // The Cloud CLI normally sets CODEBUFF_RG_PATH before the SDK runs. The
  // bridge skips that startup, so extract the embedded ripgrep here first.
  if (!process.env.CODEBUFF_RG_PATH) {
    try {
      const { getRgPath } = await import('../native/ripgrep')
      process.env.CODEBUFF_RG_PATH = await getRgPath()
    } catch (error) {
      process.stderr.write(
        `freebuff ${DEVICE_BRIDGE_COMMAND}: could not prepare ripgrep: ${error instanceof Error ? error.message : String(error)}\n`,
      )
    }
  }
  const { serveSshDeviceBridge } = await import('@codebuff/sdk')
  await serveSshDeviceBridge({
    root,
    journal: journalDirectory(root),
    input: process.stdin,
    output: process.stdout,
    onError: (error) => {
      process.stderr.write(
        `freebuff ${DEVICE_BRIDGE_COMMAND}: ${error instanceof Error ? error.message : String(error)}\n`,
      )
    },
  })
  return 0
}
