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
import { AdbSocketClient } from './adb-socket.js'
import { createAndroidAdbHandlers, type ScreenshotTierMode } from './handlers.js'

export interface CreateAndroidAdbManifestOptions {
  trustTier?: TrustTier
  /**
   * Fail-Closed default (`false`): write/physical phone control capabilities remain
   * `exposeToAgent: false` unless explicitly opted in.
   */
  allowAgentControl?: boolean
}

export function createAndroidAdbManifest(
  trustTierOrOptions: TrustTier | CreateAndroidAdbManifestOptions = 'isolated-proc',
): NodeManifest {
  const trustTier: TrustTier =
    typeof trustTierOrOptions === 'string'
      ? trustTierOrOptions
      : (trustTierOrOptions.trustTier ?? 'isolated-proc')
  const allowAgentControl =
    typeof trustTierOrOptions === 'string'
      ? false
      : trustTierOrOptions.allowAgentControl === true

  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId: 'android-adb',
    name: 'Android ADB Phone Node',
    version: '0.3.0',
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
        description: 'Read Android phone model, version, battery, lock state, screen size, memory, and storage.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.screenshot',
        kind: 'command',
        description: 'Capture live Android screen PNG via USB ADB and return local file path + dimensions.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.list_files',
        kind: 'command',
        description: 'List files inside allowlisted Android folders (/sdcard/Download, /sdcard/Documents) via binary ADB sync.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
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
        description: 'Read UTF-8 text file (<=64KiB) from allowlisted Android folders via binary ADB sync.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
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
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
            maxSensors: { type: 'number', description: 'Maximum sensors returned (default 40).' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.ui_tree',
        kind: 'command',
        description: 'Inspect pruned Android UI accessibility tree (<=200 nodes, <=32KiB) with fast activity fallback.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
            maxNodes: { type: 'number', description: 'Maximum UI nodes returned (default 200).' },
            maxBytes: { type: 'number', description: 'Maximum JSON byte budget (default 32768).' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'phone.tap',
        kind: 'command',
        description: 'Inject a single screen tap at (x, y) on an unlocked USB Android device.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
            x: { type: 'number', description: 'Horizontal pixel coordinate within effective screen bounds.' },
            y: { type: 'number', description: 'Vertical pixel coordinate within effective screen bounds.' },
          },
          required: ['x', 'y'],
          additionalProperties: false,
        },
      },
      {
        id: 'phone.swipe',
        kind: 'command',
        description: 'Inject a swipe gesture from (x1, y1) to (x2, y2) on an unlocked USB Android device.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
            x1: { type: 'number', description: 'Start X coordinate.' },
            y1: { type: 'number', description: 'Start Y coordinate.' },
            x2: { type: 'number', description: 'End X coordinate.' },
            y2: { type: 'number', description: 'End Y coordinate.' },
            durationMs: { type: 'number', description: 'Swipe duration in ms [50..5000] (default 300).' },
          },
          required: ['x1', 'y1', 'x2', 'y2'],
          additionalProperties: false,
        },
      },
      {
        id: 'phone.keyevent',
        kind: 'command',
        description: 'Inject an allowlisted navigation/editing Android keyevent on an unlocked USB device.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
            keycode: {
              oneOf: [{ type: 'string' }, { type: 'number' }],
              description: 'Allowlisted Android keyevent name or numeric keycode (e.g. KEYCODE_BACK, 4).',
            },
          },
          required: ['keycode'],
          additionalProperties: false,
        },
      },
      {
        id: 'phone.input_text',
        kind: 'command',
        description: 'Type safe ASCII text (1..256 chars, no leading "-") into focused input on an unlocked USB device.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'write',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
            text: { type: 'string', description: 'Safe ASCII text without shell metacharacters.' },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
      {
        id: 'phone.launch_app',
        kind: 'command',
        description: 'Launch an allowlisted Android application package on an unlocked USB device.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'write',
        inputSchema: {
          type: 'object',
          properties: {
            serial: { type: 'string', description: 'Optional USB ADB device serial.' },
            packageName: { type: 'string', description: 'Allowlisted Android application package name.' },
          },
          required: ['packageName'],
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
  socketClient?: AdbSocketClient
  screenshotDir?: string
  allowedRoots?: string[]
  allowedPackages?: readonly string[]
  allowAgentControl?: boolean
  screenshotMode?: ScreenshotTierMode
  trustTier?: TrustTier
  authToken?: string
}

export function createAndroidAdbNode(options: CreateAndroidAdbNodeOptions = {}): DeviceNode {
  const adbPath = resolveAdbBinary(options.adbPath)
  const runner = options.runner ?? createRealAdbRunner(adbPath)
  const socketClient =
    options.socketClient ?? (options.runner ? undefined : new AdbSocketClient({ adbPath }))
  const screenshotDir =
    options.screenshotDir ?? path.join(os.tmpdir(), 'workbench-android-shots')
  const allowedRoots = options.allowedRoots ?? DEFAULT_ALLOWED_PHONE_ROOTS

  const node = new DeviceNode({
    manifest: createAndroidAdbManifest({
      trustTier: options.trustTier ?? 'isolated-proc',
      allowAgentControl: options.allowAgentControl === true,
    }),
    authToken: options.authToken,
  })

  const handlers = createAndroidAdbHandlers({
    runner,
    socketClient,
    screenshotDir,
    allowedRoots,
    allowedPackages: options.allowedPackages,
    screenshotMode: options.screenshotMode,
  })
  for (const [method, fn] of Object.entries(handlers)) {
    node.handleCommand(method, fn)
  }

  return node
}
