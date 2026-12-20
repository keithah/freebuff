import { describe, expect, test } from 'bun:test'

import { createSshProxyExecutor } from './ssh-proxy'

import type { DeviceOperation } from '@codebuff/common/desktop-cloud/device-execution'

const context = {
  platform: 'linux' as const,
  nativeTools: true as const,
  cwd: '/srv/app',
  rg: '/usr/bin/rg',
}

const operation: DeviceOperation = {
  id: '33333333-3333-4333-a333-333333333333',
  sessionId: '11111111-1111-4111-a111-111111111111',
  bindingId: '22222222-2222-4222-a222-222222222222',
  expiresAt: Date.now() + 60_000,
  request: {
    method: 'manifest',
    scope: { workspaceId: 'w', runId: 'r', mode: 'build' },
  },
}

describe('createSshProxyExecutor', () => {
  test('publishes the remote context and forwards operations with their signal', async () => {
    let stopped = 0
    const calls: {
      operation: DeviceOperation
      signal: AbortSignal | undefined
    }[] = []
    const executor = createSshProxyExecutor({
      context,
      async sendOperation(op, options) {
        calls.push({ operation: op, signal: options?.signal })
        return { kind: 'value', value: [] }
      },
      async stop() {
        stopped++
      },
    })
    expect(executor.context).toMatchObject({
      platform: 'linux',
      nativeTools: true,
      cwd: '/srv/app',
      rg: '/usr/bin/rg',
    })
    const signal = new AbortController().signal
    await expect(executor.execute(operation, signal)).resolves.toEqual({
      kind: 'value',
      value: [],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.operation).toEqual(operation)
    expect(calls[0]!.signal).toBe(signal)
    executor.close()
    expect(stopped).toBe(1)
  })

  test('refuses a remote CLI that does not advertise native tools', () => {
    let stopped = 0
    expect(() =>
      createSshProxyExecutor({
        context: { ...context, nativeTools: undefined as never },
        async sendOperation() {
          return { kind: 'value', value: [] }
        },
        async stop() {
          stopped++
        },
      }),
    ).toThrow('does not support native tools')
    expect(stopped).toBe(1)
  })
})
