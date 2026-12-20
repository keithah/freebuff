/**
 * Line-delimited JSON protocol for running the CLI's device executor over
 * SSH. It reuses the device-execution operation, request, result and context
 * schemas, so a client can send the same operations it sends through Cloud's
 * device bridge, without Cloud in the path.
 *
 * Transport: `ssh <host> freebuff device-bridge --stdio --cwd <folder>`.
 * SSH authenticates and encrypts the stream. One JSON object per line:
 *   server -> client: ready
 *   client -> server: operation | cancel
 *   server -> client: reply | error
 */
import { z } from 'zod/v4'
import {
  deviceOperation,
  deviceResult,
  deviceIdSchema,
  storedDeviceExecutionContext,
} from './device-execution'

export const SSH_DEVICE_BRIDGE_PROTOCOL_VERSION = 1
export const SSH_DEVICE_BRIDGE_COMMAND = 'device-bridge'
export const SSH_DEVICE_BRIDGE_STDIO_FLAG = '--stdio'
/** A result frame is at most one DEVICE_EXEC_FRAME_BYTES result plus JSON and id. */
export const SSH_DEVICE_BRIDGE_MAX_FRAME_BYTES = 26 * 1024 * 1024

export const sshDeviceBridgeClientFrame = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('operation'),
      operation: deviceOperation,
    })
    .strict(),
  z
    .object({
      type: z.literal('cancel'),
      id: deviceIdSchema,
    })
    .strict(),
])
export type SshDeviceBridgeClientFrame = z.infer<
  typeof sshDeviceBridgeClientFrame
>

export const sshDeviceBridgeReadyFrame = z
  .object({
    type: z.literal('ready'),
    protocolVersion: z.literal(SSH_DEVICE_BRIDGE_PROTOCOL_VERSION),
    context: storedDeviceExecutionContext,
  })
  .strict()

export const sshDeviceBridgeServerFrame = z.discriminatedUnion('type', [
  sshDeviceBridgeReadyFrame,
  z
    .object({
      type: z.literal('reply'),
      id: deviceIdSchema,
      result: deviceResult,
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      message: z.string().max(2000),
    })
    .strict(),
])
export type SshDeviceBridgeServerFrame = z.infer<
  typeof sshDeviceBridgeServerFrame
>
export type SshDeviceBridgeReadyFrame = z.infer<
  typeof sshDeviceBridgeReadyFrame
>
export type SshDeviceBridgeContext = SshDeviceBridgeReadyFrame['context']
