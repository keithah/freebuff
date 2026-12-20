import { describe, expect, test } from 'bun:test'

import {
  sshDeviceBridgeClientFrame,
  sshDeviceBridgeServerFrame,
  SSH_DEVICE_BRIDGE_PROTOCOL_VERSION,
} from '../ssh-device-bridge'

const operation = {
  id: '33333333-3333-4333-a333-333333333333',
  sessionId: '11111111-1111-4111-a111-111111111111',
  bindingId: '22222222-2222-4222-a222-222222222222',
  expiresAt: Date.now() + 60_000,
  request: {
    method: 'manifest',
    scope: { workspaceId: 'w', runId: 'r', mode: 'build' },
  },
}

describe('ssh device bridge frames', () => {
  test('accepts an operation and a cancel frame', () => {
    expect(
      sshDeviceBridgeClientFrame.parse({ type: 'operation', operation }),
    ).toMatchObject({ type: 'operation', operation: { id: operation.id } })
    expect(
      sshDeviceBridgeClientFrame.parse({ type: 'cancel', id: operation.id }),
    ).toEqual({ type: 'cancel', id: operation.id })
  })

  test('accepts a ready frame with the shared executor context', () => {
    const parsed = sshDeviceBridgeServerFrame.parse({
      type: 'ready',
      protocolVersion: SSH_DEVICE_BRIDGE_PROTOCOL_VERSION,
      context: {
        platform: 'linux',
        nativeTools: true,
        cwd: '/srv/app',
        rg: '/usr/bin/rg',
      },
    })
    expect(parsed).toMatchObject({
      type: 'ready',
      context: { cwd: '/srv/app' },
    })
  })

  test('rejects unknown frame types and invalid results', () => {
    expect(
      sshDeviceBridgeClientFrame.safeParse({ type: 'hello' }).success,
    ).toBe(false)
    expect(
      sshDeviceBridgeServerFrame.safeParse({
        type: 'reply',
        id: operation.id,
        result: { kind: 'exec', stdout: '', stderr: '', statusCode: 0 },
      }).success,
    ).toBe(true)
    expect(
      sshDeviceBridgeServerFrame.safeParse({
        type: 'reply',
        id: 'not-a-uuid',
        result: { kind: 'error', code: 'refused' },
      }).success,
    ).toBe(false)
  })
})
