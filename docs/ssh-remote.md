# SSH remote connections

Freebuff can run a project's tools on another computer through SSH. The normal
Cloud device bridge stays in place, so Desktop, iOS, Android and Cloud chats do
not need an SSH client.

## Cloud through the local CLI (works with existing apps)

```text
Desktop / iOS -> Cloud -> local CLI -> SSH -> freebuff device-bridge on host
```

Run this on the computer that is already signed in to Freebuff:

```bash
freebuff ssh <host> <remote-folder> --project <cloud-project-id-or-name>
```

- `<host>` is an `~/.ssh/config` alias or `user@hostname`.
- `<remote-folder>` is the project folder on that computer.
- `--project` is an existing Cloud project. If it is omitted, the CLI uses the
  project whose name matches the remote folder name.
- Create the Cloud project in Freebuff Desktop or the mobile app first, with
  any name. The command binds that project to the SSH target. Refresh or reopen
  the project after the command prints `Connected`.
- The local CLI needs `freebuff login` or a token in `CODEBUFF_API_KEY`. When
  the stored profile has no account id, the CLI reads it from `/api/v1/me`.
  The remote computer only needs the `freebuff` executable and the project
  files; it does not need a login.
- Keep the local command running while the project is in use. Press `Ctrl+C` to
  disconnect.

Options: `--port`, `--identity`, `--remote-command`, `--api-host`, and
`--no-batch-mode` (for an interactive SSH password prompt instead of keys or
the SSH agent).

The local CLI registers with Cloud through `connectDevice()`, using a stable
install id and a placeholder folder binding under the CLI config directory. Its
executor sends each Cloud operation to the remote CLI over SSH and returns the
result through Cloud. The remote executor journals changing operations in its
own CLI config directory under `ssh-device-bridge/<folder hash>/`. Retrying an
operation with the same id and request returns the saved result and never runs
the changing step twice.

## Direct SSH connection from an app or SDK

The same protocol is also available without Cloud:

```bash
ssh <host> "freebuff device-bridge --stdio --cwd '/path/to/project'"
```

`device-bridge` keeps stdout for newline-delimited JSON frames and writes
diagnostics to stderr. It does not start the TUI or require a Freebuff login.
SSH authenticates and encrypts the stream, so the remote executor runs tools as
the SSH user.

The SDK client `connectSshDevice` uses the computer's OpenSSH client. It turns
off agent forwarding, local commands and all port forwarding, even when
`~/.ssh/config` enables them. Host aliases, `ProxyJump`, keys and the SSH agent
work through the normal OpenSSH configuration. Password prompts are disabled by
default (`BatchMode=yes`); set `batchMode: false` for an interactive terminal.

```ts
import { connectSshDevice } from '@codebuff/sdk'

const device = await connectSshDevice({
  host: 'devbox', // an ~/.ssh/config alias, or user@hostname
  cwd: '/srv/app',
})

const result = await device.execute({
  method: 'tool',
  scope: { workspaceId: 'w1', runId: 'r1', mode: 'build' },
  name: 'read_files',
  input: { filePaths: ['package.json'] },
})

await device.stop()
```

`createSshProxyExecutor(device)` wraps that connection as a normal
`DeviceExecutor` for `connectDevice()`; that is how `freebuff ssh` implements
the Cloud path above.

## Protocol

One JSON object per line, with schemas in
`common/src/desktop-cloud/ssh-device-bridge.ts`:

1. The server sends
   `{"type":"ready","protocolVersion":1,"context":{...}}`.
   `context` is the same executor context used by the Cloud bridge.
2. The client sends
   `{"type":"operation","operation":{...}}`.
   `operation` is a normal device operation (`deviceOperation` schema), with the
   same `request`, `id`, `sessionId`, `bindingId` and `expiresAt`.
3. The server sends `{"type":"reply","id":"<operation id>","result":{...}}`.
   Results use the normal device result schema.
4. The client can send `{"type":"cancel","id":"<operation id>"}` to abort a
   running operation.

The server also sends `{"type":"error","message":"..."}` for a malformed or
unsupported frame. Errors stay on the stream; the client treats them as
transport diagnostics.

## Security notes

- The CLI command trusts the SSH login. Use normal SSH host verification, keys,
  least-privilege accounts and network restrictions.
- In the Cloud path, any device signed in to the same Freebuff account that can
  send operations to the bound project can run tools on the SSH host. Bind only
  projects you want to use with that host.
- `device-bridge` listens on no port. It only reads stdin and writes stdout.
- The remote CLI's own tool guards still apply (for example, plan mode cannot
  change files, and user-folder deletion is refused).
- SSH agent forwarding, local commands and port forwarding are disabled by the
  SDK's OpenSSH invocation. Configure server-side credentials for `git push` and
  similar commands instead.
