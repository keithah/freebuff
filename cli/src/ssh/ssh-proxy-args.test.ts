import { describe, expect, test } from 'bun:test'

import {
  isSshProxyInvocation,
  parseSshProxyArgs,
  selectCloudProject,
} from './ssh-proxy-args'

describe('freebuff ssh arguments', () => {
  test('recognizes compiled and source command layouts', () => {
    expect(
      isSshProxyInvocation(['freebuff', 'ssh', 'devbox', '/srv/app']),
    ).toBe(true)
    expect(
      isSshProxyInvocation(['bun', 'entry.ts', 'ssh', 'devbox', '/srv/app']),
    ).toBe(true)
    expect(
      isSshProxyInvocation([
        'bun',
        '/$bunfs/root/freebuff',
        'ssh',
        'devbox',
        '/srv/app',
      ]),
    ).toBe(true)
    expect(isSshProxyInvocation(['freebuff', '--cwd', 'ssh'])).toBe(false)
  })

  test('parses the host, remote folder and options', () => {
    expect(
      parseSshProxyArgs([
        'devbox',
        '/srv/app',
        '--project',
        'my-app',
        '--port',
        '2222',
        '--identity',
        '/tmp/key',
        '--remote-command',
        '/opt/freebuff',
        '--api-host',
        'https://freebuff.com',
        '--no-batch-mode',
      ]),
    ).toEqual({
      help: false,
      host: 'devbox',
      cwd: '/srv/app',
      project: 'my-app',
      port: 2222,
      identityFile: '/tmp/key',
      remoteCommand: '/opt/freebuff',
      apiHost: 'https://freebuff.com',
      batchMode: false,
    })
  })

  test('rejects a missing folder or bad port', () => {
    expect(() => parseSshProxyArgs(['devbox'])).toThrow(
      'Expected <host> <remote-folder>',
    )
    expect(() =>
      parseSshProxyArgs(['devbox', '/srv/app', '--port', '0']),
    ).toThrow('--port must be an integer from 1 to 65535')
    expect(() => parseSshProxyArgs(['devbox', '/srv/app', '--bogus'])).toThrow(
      'Unknown argument',
    )
  })
})

describe('selectCloudProject', () => {
  const projects = [
    { id: 'p1', name: 'my-app' },
    { id: 'p2', name: 'other' },
  ]

  test('selects by id, name or folder name', () => {
    expect(selectCloudProject(projects, 'p2', '/srv/app').id).toBe('p2')
    expect(selectCloudProject(projects, 'MY-APP', '/srv/app').id).toBe('p1')
    expect(selectCloudProject(projects, undefined, '/srv/my-app/').id).toBe(
      'p1',
    )
  })

  test('reports ambiguous names and lists projects when none match', () => {
    const duplicate = [
      { id: 'p1', name: 'app' },
      { id: 'p2', name: 'app' },
    ]
    expect(() => selectCloudProject(duplicate, undefined, '/srv/app')).toThrow(
      'More than one project is named "app"',
    )
    expect(() => selectCloudProject(projects, 'missing', '/srv/app')).toThrow(
      'No Cloud project matches "missing"',
    )
    expect(() =>
      selectCloudProject(projects, undefined, '/srv/unknown'),
    ).toThrow('available: my-app (p1), other (p2)')
  })
})
