import { describe, expect, test } from 'bun:test'

import {
  isDeviceBridgeInvocation,
  parseDeviceBridgeArgs,
} from './device-bridge-args'

describe('device-bridge command arguments', () => {
  test('recognizes the command in compiled and source layouts only', () => {
    expect(
      isDeviceBridgeInvocation(['freebuff', 'device-bridge', '--stdio']),
    ).toBe(true)
    expect(
      isDeviceBridgeInvocation(['bun', 'entry.ts', 'device-bridge', '--stdio']),
    ).toBe(true)
    expect(
      isDeviceBridgeInvocation([
        'bun',
        '/$bunfs/root/freebuff',
        'device-bridge',
        '--stdio',
      ]),
    ).toBe(true)
    expect(
      isDeviceBridgeInvocation(['freebuff', '--cwd', 'device-bridge']),
    ).toBe(false)
  })

  test('parses stdio and cwd', () => {
    expect(parseDeviceBridgeArgs(['--stdio', '--cwd', '/srv/app'])).toEqual({
      help: false,
      cwd: '/srv/app',
    })
    expect(parseDeviceBridgeArgs(['--stdio', '--cwd=/srv/app'])).toEqual({
      help: false,
      cwd: '/srv/app',
    })
  })

  test('requires --stdio and rejects unknown arguments', () => {
    expect(() => parseDeviceBridgeArgs([])).toThrow('--stdio is required')
    expect(() => parseDeviceBridgeArgs(['--stdio', '--bogus'])).toThrow(
      'Unknown argument',
    )
    expect(() => parseDeviceBridgeArgs(['--stdio', '--cwd'])).toThrow(
      '--cwd needs a folder',
    )
    expect(parseDeviceBridgeArgs(['--help'])).toEqual({ help: true })
  })
})
