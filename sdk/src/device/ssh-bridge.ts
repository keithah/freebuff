/**
 * Serves the device executor on stdin/stdout for an SSH connection.
 *
 * The CLI runs this behind `freebuff device-bridge --stdio`. Nothing but
 * protocol frames goes to stdout; diagnostics go to stderr through `onError`.
 * Operations are the same `DeviceOperation` frames Cloud sends, and the
 * executor journals every changing step as it does for Cloud.
 */
import {
  sshDeviceBridgeReadyFrame,
  sshDeviceBridgeClientFrame,
  SSH_DEVICE_BRIDGE_MAX_FRAME_BYTES,
  SSH_DEVICE_BRIDGE_PROTOCOL_VERSION,
  type SshDeviceBridgeServerFrame,
} from '@codebuff/common/desktop-cloud/ssh-device-bridge'
import { deviceOperationMs } from '@codebuff/common/desktop-cloud/device-execution'

import { createDeviceExecutor } from './executor'

import type {
  DeviceOperation,
  DeviceResult,
} from '@codebuff/common/desktop-cloud/device-execution'
import type { Readable, Writable } from 'node:stream'

/** Matches the CLI and Desktop's own cap on concurrent device operations. */
const MAX_PENDING_OPERATIONS = 64

export type ServeSshDeviceBridgeOptions = {
  /** Folder the executor may touch; canonicalized by createDeviceExecutor. */
  root: string
  /** Private receipt directory for this folder. */
  journal: string
  input: Readable
  output: Writable
  /** Non-protocol diagnostics, e.g. a spawn or protocol error. Never written to output. */
  onError?: (error: unknown) => void
}

const unavailable: DeviceResult = { kind: 'error', code: 'unavailable' }
const refused: DeviceResult = { kind: 'error', code: 'refused' }

export async function serveSshDeviceBridge(
  params: ServeSshDeviceBridgeOptions,
): Promise<void> {
  const executor = await createDeviceExecutor({
    root: params.root,
    journal: params.journal,
  })
  const life = new AbortController()
  const pending = new Map<string, AbortController>()

  let writeChain: Promise<void> = Promise.resolve()
  let outputClosed = false
  const onOutputError = (error: unknown) => {
    outputClosed = true
    params.onError?.(error)
    life.abort()
    for (const abort of pending.values()) abort.abort()
  }
  params.output.on('error', onOutputError)

  function writeFrame(frame: SshDeviceBridgeServerFrame): Promise<void> {
    const payload = JSON.stringify(frame) + '\n'
    writeChain = writeChain.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (
            outputClosed ||
            params.output.destroyed ||
            params.output.writableEnded
          ) {
            reject(new Error('SSH device bridge output is closed'))
            return
          }
          params.output.write(payload, (error) => {
            if (error) reject(error)
            else resolve()
          })
        }),
    )
    return writeChain
  }

  async function report(error: unknown) {
    try {
      await writeFrame({
        type: 'error',
        message: (error instanceof Error
          ? error.message
          : 'Device bridge error'
        ).slice(0, 2000),
      })
    } catch {
      // The output is gone; the frame loop will stop on stdin EOF or write failure.
    }
  }

  async function answer(
    operation: DeviceOperation,
    transportAbort: AbortController,
  ) {
    let result: DeviceResult
    const remaining = Math.max(
      1,
      Math.min(
        deviceOperationMs(operation.request),
        operation.expiresAt - Date.now(),
      ),
    )
    const signal = AbortSignal.any([
      life.signal,
      transportAbort.signal,
      AbortSignal.timeout(remaining),
    ])
    try {
      result = await executor.execute(operation, signal)
    } catch (error) {
      if (transportAbort.signal.aborted) return
      params.onError?.(error)
      result = unavailable
    } finally {
      pending.delete(operation.id)
    }
    // A client cancel means it no longer waits for the answer.
    if (transportAbort.signal.aborted) return
    try {
      await writeFrame({ type: 'reply', id: operation.id, result })
    } catch (error) {
      params.onError?.(error)
    }
  }

  function handleFrame(
    frame: ReturnType<typeof sshDeviceBridgeClientFrame.parse>,
  ) {
    if (frame.type === 'cancel') {
      pending.get(frame.id)?.abort()
      return
    }
    const operation = frame.operation
    if (pending.has(operation.id)) return
    if (operation.expiresAt <= Date.now()) {
      void writeFrame({
        type: 'reply',
        id: operation.id,
        result: unavailable,
      }).catch(params.onError)
      return
    }
    if (pending.size >= MAX_PENDING_OPERATIONS) {
      void writeFrame({
        type: 'reply',
        id: operation.id,
        result: refused,
      }).catch(params.onError)
      return
    }
    const abort = new AbortController()
    pending.set(operation.id, abort)
    void answer(operation, abort)
  }

  const ready = sshDeviceBridgeReadyFrame.parse({
    type: 'ready',
    protocolVersion: SSH_DEVICE_BRIDGE_PROTOCOL_VERSION,
    context: executor.context,
  })

  try {
    await writeFrame(ready)
    const decoder = new TextDecoder()
    let buffer = ''
    let lineBytes = 0
    const handleLine = async (line: string) => {
      if (!line.trim()) return
      let raw: unknown
      try {
        raw = JSON.parse(line)
      } catch {
        await report(new Error('Invalid JSON frame'))
        return
      }
      const parsed = sshDeviceBridgeClientFrame.safeParse(raw)
      if (!parsed.success) {
        await report(new Error('Invalid device bridge frame'))
        return
      }
      handleFrame(parsed.data)
    }
    for await (const chunk of params.input) {
      if (outputClosed) break
      const data =
        typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
      const text = decoder.decode(data, { stream: true })
      buffer += text
      lineBytes = Buffer.byteLength(buffer)
      if (lineBytes > SSH_DEVICE_BRIDGE_MAX_FRAME_BYTES) {
        await report(new Error('Device bridge frame is too large'))
        break
      }
      for (
        let end = buffer.indexOf('\n');
        end >= 0;
        end = buffer.indexOf('\n')
      ) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        lineBytes = Buffer.byteLength(buffer)
        await handleLine(line)
      }
    }
    // Process a final frame without a trailing newline before closing.
    const tail = buffer + decoder.decode()
    if (tail.trim()) await handleLine(tail)
  } finally {
    life.abort()
    for (const abort of pending.values()) abort.abort()
    executor.close()
    params.output.removeListener('error', onOutputError)
    await writeChain.catch(() => {})
  }
}
