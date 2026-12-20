/**
 * Presents a remote CLI reached over SSH as a local device executor. The CLI
 * feeds this executor to connectDevice(), so Cloud and the desktop/iOS apps
 * keep using their existing device bridge while every operation runs on the
 * SSH host.
 */
import type { DeviceExecutor } from './executor'
import type { SshDeviceConnection } from './ssh'

export function createSshProxyExecutor(
  connection: Pick<SshDeviceConnection, 'context' | 'sendOperation' | 'stop'>,
): DeviceExecutor {
  const context = connection.context
  if (context.nativeTools !== true) {
    void connection.stop()
    throw new Error('The remote CLI does not support native tools')
  }
  return {
    context: {
      ...context,
      platform: context.platform,
      nativeTools: true,
      cwd: context.cwd,
      rg: context.rg,
    },
    execute(operation, signal) {
      return connection.sendOperation(operation, { signal })
    },
    close() {
      void connection.stop()
    },
  }
}
