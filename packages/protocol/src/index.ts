import { z } from 'zod';

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 256 * 1024;
export const MESSAGE_LIMIT = 16000;

// HTTP/2 over WebSocket reverse execution tunnel constants.
export const TUNNEL_CLOSE = {
  refused: 4401,
  replaced: 4409,
} as const;

export const TUNNEL_WINDOWS = {
  stream: 1 << 20, // 1 MiB per HTTP/2 CONNECT stream
  connection: 4 << 20, // 4 MiB connection window
} as const;

export const MAX_MCP_SERVERS = 32;
export const MAX_MCP_ERROR_LENGTH = 500;

export const mcpServerNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);

export const mcpServerSummarySchema = z.object({
  name: mcpServerNameSchema,
  transport: z.enum(['stdio', 'http', 'sse']).optional(),
  status: z.enum(['ready', 'starting', 'error', 'stopped']).optional(),
  error: z.string().max(MAX_MCP_ERROR_LENGTH).optional(),
});
export type McpServerSummary = z.infer<typeof mcpServerSummarySchema>;

export const permissionModeSchema = z.enum([
  'auto',
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const effortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable();
export type Effort = z.infer<typeof effortSchema>;

export const runStatusSchema = z.enum([
  'queued',
  'running',
  'awaiting_approval',
  'completed',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const terminalStatuses = new Set<string>(['completed', 'failed', 'cancelled']);

export const devicePlatformSchema = z.enum(['win32', 'darwin', 'linux']);
export type DevicePlatform = z.infer<typeof devicePlatformSchema>;

export const deviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  platform: devicePlatformSchema.optional(),
  ready: z.boolean(),
  mcps: z.array(mcpServerSummarySchema).optional(),
});
export type Device = z.infer<typeof deviceSchema>;

export const modelInfoSchema = z.object({
  value: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().optional(),
  resolvedModel: z.string().optional(),
  supportedEffortLevels: z.array(z.string()).optional(),
});
export type ModelInfo = z.infer<typeof modelInfoSchema>;

export const activeRunSchema = z.object({
  id: z.string().min(1),
  status: runStatusSchema,
  waiting: z.enum(['background']).optional(),
});
export type ActiveRun = z.infer<typeof activeRunSchema>;

export const sessionSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  projectPath: z.string(),
  device: z.object({ id: z.string().min(1), name: z.string().optional() }).optional(),
  permissionMode: permissionModeSchema.default('auto'),
  model: z.string().nullable().default(null),
  effort: effortSchema.default(null),
  activeRun: activeRunSchema.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Session = z.infer<typeof sessionSchema>;

export const eventPayloadSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message.user'), messageId: z.string(), text: z.string() }),
  z.object({ type: z.literal('text.delta'), messageId: z.string(), text: z.string() }),
  z.object({ type: z.literal('thinking.delta'), messageId: z.string(), text: z.string() }),
  z.object({
    type: z.literal('tool.requested'),
    toolId: z.string(),
    name: z.string(),
    input: z.string(),
  }),
  z.object({ type: z.literal('tool.input'), toolId: z.string(), input: z.string() }),
  z.object({
    type: z.literal('tool.result'),
    toolId: z.string(),
    status: z.enum(['completed', 'failed']),
    output: z.string(),
  }),
  z.object({
    type: z.literal('approval.requested'),
    approvalId: z.string(),
    toolId: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('approval.resolved'),
    approvalId: z.string(),
    allowed: z.boolean(),
  }),
  z.object({
    type: z.literal('run.status'),
    status: runStatusSchema,
    waiting: z.enum(['background']).optional(),
  }),
  z.object({ type: z.literal('run.error'), message: z.string() }),
  z.object({ type: z.literal('native.mode'), permissionMode: permissionModeSchema }),
  z.object({ type: z.literal('native.capabilities'), models: z.array(modelInfoSchema) }),
  z.object({ type: z.literal('native.title'), title: z.string() }),
  z.object({
    type: z.literal('native.metrics'),
    context: z
      .object({
        usedTokens: z.number().nonnegative(),
        windowTokens: z.number().positive(),
      })
      .optional(),
    usage: z.object({ costUsd: z.number().nonnegative().optional() }).optional(),
  }),
  z.object({
    type: z.literal('turn.stats'),
    messageId: z.string(),
    inputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    cacheReadTokens: z.number().nonnegative(),
    cacheCreationTokens: z.number().nonnegative(),
    costUsd: z.number().nonnegative().optional(),
  }),
]);
export type EventPayload = z.infer<typeof eventPayloadSchema>;

export const sessionEventSchema = z.object({
  sessionId: z.string(),
  runId: z.string().optional(),
  sequence: z.number().int().positive(),
  createdAt: z.string(),
  payload: eventPayloadSchema,
});
export type SessionEvent = z.infer<typeof sessionEventSchema>;

export const fragmentPayloadSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text.delta'), messageId: z.string(), text: z.string() }),
  z.object({ type: z.literal('thinking.delta'), messageId: z.string(), text: z.string() }),
]);
export type FragmentPayload = z.infer<typeof fragmentPayloadSchema>;

// Client -> Server control messages.
export const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth'),
    protocolVersion: z.number().int().positive(),
    token: z.string().min(1),
    deviceName: z.string().min(1).max(120),
    platform: devicePlatformSchema.optional(),
  }),
  z.object({ type: z.literal('device'), id: z.string().min(1).max(128) }),
  z.object({
    type: z.literal('tunnel.ready'),
    user: z.string().min(1),
    platform: devicePlatformSchema,
    shells: z.array(z.string()).optional(),
    hostPublicKey: z.string().min(1),
    privateKey: z.string().min(1),
  }),
  z.object({
    type: z.literal('mcp.offer'),
    servers: z.array(mcpServerSummarySchema).max(MAX_MCP_SERVERS),
  }),
  z.object({
    type: z.literal('session.create'),
    requestId: z.string(),
    title: z.string().min(1).max(200),
    autoTitle: z.boolean().optional(),
    projectPath: z.string().min(1).max(1024),
  }),
  z.object({
    type: z.literal('session.subscribe'),
    requestId: z.string(),
    sessionId: z.string().min(1),
    afterSequence: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('session.history.next'),
    requestId: z.string(),
  }),
  z.object({
    type: z.literal('session.configure'),
    requestId: z.string(),
    sessionId: z.string().min(1),
    permissionMode: permissionModeSchema.optional(),
    model: z.string().nullable().optional(),
    effort: effortSchema.optional(),
  }),
  z.object({
    type: z.literal('session.status'),
    requestId: z.string(),
    sessionId: z.string().min(1),
  }),
  z.object({
    type: z.literal('session.stats'),
    requestId: z.string(),
    sessionId: z.string().min(1),
  }),
  z.object({
    type: z.literal('session.mcp'),
    requestId: z.string(),
    sessionId: z.string().min(1),
    registrationId: z.string().min(1).optional(),
    servers: z.array(mcpServerNameSchema).max(MAX_MCP_SERVERS),
  }),
  z.object({
    type: z.literal('message.send'),
    requestId: z.string(),
    sessionId: z.string().min(1),
    text: z.string().min(1).max(MESSAGE_LIMIT + 4096),
  }),
  z.object({
    type: z.literal('run.cancel'),
    requestId: z.string(),
    sessionId: z.string().min(1),
    runId: z.string().min(1),
  }),
  z.object({
    type: z.literal('approval.reply'),
    requestId: z.string(),
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    approvalId: z.string().min(1),
    allowed: z.boolean(),
    answers: z.record(z.string(), z.string()).optional(),
    plan: z.object({ mode: permissionModeSchema }).optional(),
  }),
  z.object({
    type: z.literal('tunnel.carrier'),
    connectionId: z.string().min(1),
    secret: z.string().min(1),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// Server -> Client messages (runtime validated by server construction).
export type ServerMessage =
  | {
      type: 'ready';
      connectionId: string;
      serverDeviceId: string;
      version: string;
      adapter: 'claude-code' | 'simulation';
      sessions: Session[];
      tunnelSecret?: string;
    }
  | {
      type: 'connection.error';
      code: 'unauthorized' | 'version_mismatch' | 'bad_request';
      message: string;
      service?: string;
    }
  | { type: 'devices'; devices: Device[] }
  | { type: 'session.updated'; session: Session }
  | { type: 'session.deleted'; sessionId: string }
  | { type: 'session.event'; event: SessionEvent }
  | { type: 'session.fragment'; sessionId: string; runId: string; payload: FragmentPayload }
  | {
      type: 'session.snapshot';
      requestId: string;
      session: Session;
      events: SessionEvent[];
      lastSequence: number;
    }
  | {
      type: 'session.history.part';
      requestId: string;
      sessionId: string;
      data: string;
      last: boolean;
    }
  | {
      type: 'response';
      requestId: string;
      ok: boolean;
      code?: string;
      message?: string;
      sessionId?: string;
      costUsd?: number;
      models?: ModelInfo[];
    };

export { toolPictures, type ToolPicture } from './pictures.ts';
export { TaskList, tasksOf, type Task, type TaskStatus } from './tasks.ts';
