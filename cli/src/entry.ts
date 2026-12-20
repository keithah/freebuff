#!/usr/bin/env bun

import {
  isTerminalCommandBrokerInvocation,
  serveTerminalCommandBroker,
} from './utils/terminal-command-broker'
import {
  isDeviceBridgeInvocation,
  redirectConsoleToStderr,
} from './ssh/device-bridge-args'
import { isSshProxyInvocation } from './ssh/ssh-proxy-args'

if (isTerminalCommandBrokerInvocation(process.argv)) {
  await serveTerminalCommandBroker()
} else if (isSshProxyInvocation(process.argv)) {
  // `freebuff ssh <host> <folder>`: keep the normal Cloud device bridge, but
  // forward each operation to a CLI on the SSH host.
  const { runCloudSshCommand } = await import('./ssh/cloud-ssh')
  try {
    process.exitCode = await runCloudSshCommand(process.argv)
  } catch (error) {
    process.stderr.write(
      `freebuff ssh: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
} else if (isDeviceBridgeInvocation(process.argv)) {
  // `freebuff device-bridge --stdio`: the executor exposed over SSH. Loaded
  // lazily so normal CLI startup still runs tree-sitter pre-init before the SDK.
  redirectConsoleToStderr()
  const { runDeviceBridgeCommand } = await import('./ssh/device-bridge')
  try {
    process.exitCode = await runDeviceBridgeCommand(process.argv)
  } catch (error) {
    process.stderr.write(
      `freebuff device-bridge: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
} else if (
  process.argv.slice(2).includes('/import') &&
  (await import('./cli-args')).parseArgs().command === '/import'
) {
  // The same local setup flow is available to a new installation before the chat login gate.
  try {
    const { runTerminalSetupImport } = await import('./commands/setup-import')
    process.stdout.write((await runTerminalSetupImport()) + '\n')
  } catch {
    process.stderr.write(
      'Import was interrupted. Run freebuff /import again to check remaining items.\n',
    )
    process.exitCode = 1
  }
} else {
  await import('./index')
}
