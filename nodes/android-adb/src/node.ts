import os from 'node:os'
import path from 'node:path'
import { PROTOCOL_VERSION, type NodeManifest, type TrustTier } from '@workbench/protocol'
import { DeviceNode } from '@workbench/node-sdk'
import {
  DEFAULT_ALLOWED_PHONE_ROOTS,
  createRealAdbRunner,
  resolveAdbBinary,
  type AdbRunner,
} from './adb.js'
import { createAndroidAdbHandlers } from './handlers.js'

export function createAndroidAdbManifest(trustTier: TrustTier = 'isolated-proc'): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId: 'android-adb',
    name: 'Android ADB Phone Node',
    version: '0.2.0',
    trustTier,
    provides: [
      {
        id: 'phone.devices',
        kind: 'command',
        description: 'List connected Android phones visible to ADB.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      {
        id: 'phone.status',
        kind: 'command',
        description: 'Read Android phone model, version, battery, screen size, memory, and storage.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional ADB device serial.' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.screenshot',
        kind: 'command',
        description: 'Capture live Android screen PNG via ADB screencap and return local file path + dimensions.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional ADB device serial.' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.list_files',
        kind: 'command',
        description: 'List files inside allowlisted Android folders (/sdcard/Download, /sdcard/Documents).',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional ADB device serial.' },
            path: {
              type: 'string',
              description: 'Absolute phone directory under /sdcard/Download or /sdcard/Documents.',
            },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.read_file',
        kind: 'command',
        description: 'Read UTF-8 text file (<=64KiB) from allowlisted Android folders.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional ADB device serial.' },
            path: { type: 'string', description: 'Absolute phone file path under allowed roots.' },
            maxBytes: { type: 'number', description: 'Maximum bytes to read (default 16384, max 65536).' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      {
        id: 'phone.sensors',
        kind: 'command',
        description: 'Read Android hardware sensor inventory and active sensor connections via sensorservice.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional ADB device serial.' },
            maxSensors: { type: 'number', description: 'Maximum sensors returned (default 40).' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.shell_raw',
        kind: 'command',
        description: 'Disabled raw shell placeholder (never exposed to LLM agents).',
        exposeToAgent: false,
        sideEffects: 'write',
      },
      {
        id: 'phone.state',
        kind: 'state',
        description: 'Current ADB binary readiness and allowed roots.',
      },
    ],
  }
}

export const ANDROID_ADB_MANIFEST: NodeManifest = createAndroidAdbManifest('isolated-proc')

export interface CreateAndroidAdbNodeOptions {
  adbPath?: string
  runner?: AdbRunner
  screenshotDir?: string
  allowedRoots?: string[]
  trustTier?: TrustTier
  authToken?: string
}

export function createAndroidAdbNode(options: CreateAndroidAdbNodeOptions = {}): DeviceNode {
  const adbPath = resolveAdbBinary(options.adbPath)
  const runner = options.runner ?? createRealAdbRunner(adbPath)
  const screenshotDir =
    options.screenshotDir ?? path.join(os.tmpdir(), 'workbench-android-shots')
  const allowedRoots = options.allowedRoots ?? DEFAULT_ALLOWED_PHONE_ROOTS

  const node = new DeviceNode({
    manifest: createAndroidAdbManifest(options.trustTier ?? 'isolated-proc'),
    authToken: options.authToken,
  })

  const handlers = createAndroidAdbHandlers({ runner, screenshotDir, allowedRoots })
  for (const [method, fn] of Object.entries(handlers)) {
    node.handleCommand(method, fn)
  }

  return node
}
