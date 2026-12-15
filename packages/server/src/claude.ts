import { randomUUID } from 'node:crypto';
import { delimiter } from 'node:path';
import { query, type McpHttpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type {
  DevicePlatform,
  Effort,
  EventPayload,
  FragmentPayload,
  ModelInfo,
  PermissionMode,
} from '@t3-claude-tunnel/protocol';
import type { SessionSshBundle } from './tunnel.ts';

export interface ApprovalDecision {
  allowed: boolean;
  answers?: Record<string, string>;
  plan?: { mode: PermissionMode };
}

export interface RunHooks {
  onEvent: (payload: EventPayload) => void;
  onFragment: (payload: FragmentPayload) => void;
  onNativeSession: (nativeSessionId: string) => void;
  onTurnStats: (stats: {
    messageId: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    costUsd: number;
  }) => void;
  requestApproval: (
    toolId: string,
    reason?: string,
  ) => Promise<ApprovalDecision>;
}

export interface RunInput {
  sessionId: string;
  nativeSessionId?: string;
  messageId: string;
  text: string;
  projectPath: string;
  permissionMode: PermissionMode;
  model: string | null;
  effort: Effort;
  signal: AbortSignal;
  ssh?: SessionSshBundle;
  device?: { name: string; platform: DevicePlatform; shells?: string[] };
  mcpServers?: Record<string, McpHttpServerConfig>;
  claudePath?: string;
}

export interface Runner {
  readonly adapter: 'claude-code' | 'simulation';
  runTurn(input: RunInput, hooks: RunHooks): Promise<void>;
  fetchModels?(claudePath?: string): Promise<ModelInfo[]>;
}

function buildLocalSystemPrompt(
  projectPath: string,
  device?: { name: string; platform: DevicePlatform; shells?: string[] },
  hostAlias = 'local',
): string {
  if (!device) return '';
  const shellHint =
    device.platform === 'win32'
      ? device.shells?.includes('bash')
        ? 'The remote host runs Windows with PowerShell and Git Bash available over SSH.'
        : 'The remote host runs Windows with PowerShell available over SSH.'
      : `The remote host runs ${device.platform}.`;
  return [
    `## Local Execution Environment (${device.name})`,
    `The user's workspace lives on their local computer (${device.name}), NOT in this container.`,
    `Project directory on the user's machine: ${projectPath}`,
    shellHint,
    `Use \`ssh ${hostAlias} "<command>"\` (and \`scp\` / \`sftp\` with host \`${hostAlias}\`) to inspect files, edit code, and run commands directly on the user's computer.`,
    `Never edit or assume files exist locally inside this Linux server unless explicitly asked.`,
  ].join('\n');
}

function normalizeModels(raw: unknown): ModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const list: ModelInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const value = typeof row.value === 'string' ? row.value : '';
    const displayName =
      typeof row.displayName === 'string' ? row.displayName : value;
    if (!value) continue;
    list.push({
      value,
      displayName,
      ...(typeof row.description === 'string' ? { description: row.description } : {}),
      ...(typeof row.resolvedModel === 'string' ? { resolvedModel: row.resolvedModel } : {}),
      ...(Array.isArray(row.supportedEffortLevels)
        ? { supportedEffortLevels: row.supportedEffortLevels.map(String) }
        : {}),
    });
  }
  return list;
}

export class ClaudeCodeRunner implements Runner {
  readonly adapter = 'claude-code' as const;

  async runTurn(input: RunInput, hooks: RunHooks): Promise<void> {
    const appendPrompt = buildLocalSystemPrompt(
      input.projectPath,
      input.device,
      input.ssh?.hostAlias ?? 'local',
    );
    const env: Record<string, string | undefined> = { ...process.env };
    if (input.ssh?.binDir) {
      env.PATH = env.PATH ? `${input.ssh.binDir}${delimiter}${env.PATH}` : input.ssh.binDir;
    }

    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    input.signal.addEventListener('abort', onAbort, { once: true });

    const seenTools = new Set<string>();
    let currentMsgId = randomUUID();
    let currentText = '';
    let currentThinking = '';
    let turnInputTokens = 0;
    let turnOutputTokens = 0;
    let turnCacheRead = 0;
    let turnCacheCreate = 0;
    let turnCostUsd = 0;
    let emittedCapabilities = false;

    const flushText = () => {
      if (currentText) {
        hooks.onEvent({ type: 'text.delta', messageId: currentMsgId, text: currentText });
        currentText = '';
      }
      if (currentThinking) {
        hooks.onEvent({ type: 'thinking.delta', messageId: currentMsgId, text: currentThinking });
        currentThinking = '';
      }
    };

    try {
      const stream = query({
        prompt: input.text,
        options: {
          abortController,
          includePartialMessages: true,
          permissionMode: input.permissionMode as never,
          allowDangerouslySkipPermissions: input.permissionMode === 'bypassPermissions',
          persistSession: true,
          ...(input.claudePath ? { pathToClaudeCodeExecutable: input.claudePath } : {}),
          ...(appendPrompt
            ? {
                systemPrompt: {
                  type: 'preset' as const,
                  preset: 'claude_code' as const,
                  append: appendPrompt,
                },
              }
            : {}),
          ...(input.nativeSessionId ? { resume: input.nativeSessionId } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort as never } : {}),
          ...(input.mcpServers && Object.keys(input.mcpServers).length
            ? { mcpServers: input.mcpServers, mcpServersDelivery: 'argv' as const }
            : {}),
          settingsDelivery: 'argv' as const,
          env,
          canUseTool: async (name, toolInput, context) => {
            const toolId = context.toolUseID || randomUUID();
            const serialized = JSON.stringify(toolInput ?? {});
            if (!seenTools.has(toolId)) {
              seenTools.add(toolId);
              hooks.onEvent({ type: 'tool.requested', toolId, name, input: serialized });
            } else {
              hooks.onEvent({ type: 'tool.input', toolId, input: serialized });
            }
            if (input.signal.aborted) {
              return { behavior: 'deny' as const, message: 'Cancelled by user.' };
            }
            const decision = await hooks.requestApproval(toolId, context.decisionReason);
            if (!decision.allowed) {
              return { behavior: 'deny' as const, message: 'User rejected the request.' };
            }
            if (name === 'AskUserQuestion' && decision.answers) {
              return {
                behavior: 'allow' as const,
                updatedInput: { ...(toolInput as Record<string, unknown>), answers: decision.answers },
              };
            }
            return { behavior: 'allow' as const, updatedInput: toolInput };
          },
        },
      });

      for await (const raw of stream) {
        if (input.signal.aborted) break;
        const msg = raw as Record<string, unknown>;

        if (typeof msg.session_id === 'string' && msg.session_id) {
          hooks.onNativeSession(msg.session_id);
        }

        if (!emittedCapabilities && typeof stream.supportedModels === 'function') {
          emittedCapabilities = true;
          void stream
            .supportedModels()
            .then((models) => {
              const normalized = normalizeModels(models);
              if (normalized.length) {
                hooks.onEvent({ type: 'native.capabilities', models: normalized });
              }
            })
            .catch(() => {});
        }

        if (msg.type === 'stream_event' && msg.event && typeof msg.event === 'object') {
          const ev = msg.event as Record<string, unknown>;
          if (ev.type === 'message_start') {
            flushText();
            currentMsgId = randomUUID();
          } else if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
            const delta = ev.delta as Record<string, unknown>;
            if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
              currentText += delta.text;
              hooks.onFragment({
                type: 'text.delta',
                messageId: currentMsgId,
                text: delta.text,
              });
            } else if (
              delta.type === 'thinking_delta' &&
              typeof delta.thinking === 'string' &&
              delta.thinking
            ) {
              currentThinking += delta.thinking;
              hooks.onFragment({
                type: 'thinking.delta',
                messageId: currentMsgId,
                text: delta.thinking,
              });
            }
          }
          continue;
        }

        if (msg.type === 'assistant' && msg.message && typeof msg.message === 'object') {
          flushText();
          const m = msg.message as Record<string, unknown>;
          const content = Array.isArray(m.content) ? m.content : [];
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
              const serialized = JSON.stringify(b.input ?? {});
              if (!seenTools.has(b.id)) {
                seenTools.add(b.id);
                hooks.onEvent({
                  type: 'tool.requested',
                  toolId: b.id,
                  name: b.name,
                  input: serialized,
                });
              } else {
                hooks.onEvent({ type: 'tool.input', toolId: b.id, input: serialized });
              }
            }
          }
          continue;
        }

        if (msg.type === 'user' && msg.message && typeof msg.message === 'object') {
          const m = msg.message as Record<string, unknown>;
          const content = Array.isArray(m.content) ? m.content : [];
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as Record<string, unknown>;
            if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
              const out =
                typeof b.content === 'string'
                  ? b.content
                  : Array.isArray(b.content)
                    ? JSON.stringify(b.content)
                    : '';
              hooks.onEvent({
                type: 'tool.result',
                toolId: b.tool_use_id,
                status: b.is_error ? 'failed' : 'completed',
                output: out,
              });
            }
          }
          continue;
        }

        if (msg.type === 'result') {
          flushText();
          const usage = (msg.usage ?? {}) as Record<string, unknown>;
          turnInputTokens = Number(usage.input_tokens ?? 0);
          turnOutputTokens = Number(usage.output_tokens ?? 0);
          turnCacheRead = Number(usage.cache_read_input_tokens ?? 0);
          turnCacheCreate = Number(usage.cache_creation_input_tokens ?? 0);
          turnCostUsd = Number(msg.total_cost_usd ?? 0);
          const modelUsage = msg.modelUsage as Record<string, Record<string, unknown>> | undefined;
          const firstModel = modelUsage ? Object.values(modelUsage)[0] : undefined;
          const windowTokens = Number(firstModel?.contextWindow ?? 200000);
          const usedTokens = turnInputTokens + turnCacheRead + turnCacheCreate + turnOutputTokens;
          hooks.onEvent({
            type: 'native.metrics',
            context: { usedTokens, windowTokens },
            usage: { costUsd: turnCostUsd },
          });
          hooks.onTurnStats({
            messageId: input.messageId,
            inputTokens: turnInputTokens,
            outputTokens: turnOutputTokens,
            cacheReadTokens: turnCacheRead,
            cacheCreationTokens: turnCacheCreate,
            costUsd: turnCostUsd,
          });
        }
      }
    } finally {
      flushText();
      input.signal.removeEventListener('abort', onAbort);
    }
  }
}

// Deterministic simulation runner for CI / end-to-end testing without live Anthropic credentials.
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

export const SIMULATION_MODELS: ModelInfo[] = [
  {
    value: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
    description: 'Balanced speed and intelligence',
    supportedEffortLevels: ['low', 'medium', 'high'],
  },
  {
    value: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
    description: 'Most capable model',
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
  },
];

export class SimulationRunner implements Runner {
  readonly adapter = 'simulation' as const;

  async runTurn(input: RunInput, hooks: RunHooks): Promise<void> {
    hooks.onEvent({ type: 'native.capabilities', models: SIMULATION_MODELS });

    if (input.text.includes('__approve__')) {
      const toolId = `sim-tool-${randomUUID().slice(0, 8)}`;
      hooks.onEvent({
        type: 'tool.requested',
        toolId,
        name: 'Bash',
        input: JSON.stringify({ command: 'echo hello-approved' }),
      });
      const decision = await hooks.requestApproval(toolId, 'Run shell command');
      hooks.onEvent({
        type: 'tool.result',
        toolId,
        status: decision.allowed ? 'completed' : 'failed',
        output: decision.allowed ? 'hello-approved\n' : 'Denied by user',
      });
    }

    if (input.text.includes('__question__')) {
      const toolId = `sim-q-${randomUUID().slice(0, 8)}`;
      hooks.onEvent({
        type: 'tool.requested',
        toolId,
        name: 'AskUserQuestion',
        input: JSON.stringify({
          questions: [
            {
              header: 'Target',
              question: 'Which environment?',
              multiSelect: false,
              options: [
                { label: 'dev', description: 'Development' },
                { label: 'prod', description: 'Production' },
              ],
            },
          ],
        }),
      });
      const decision = await hooks.requestApproval(toolId);
      hooks.onEvent({
        type: 'tool.result',
        toolId,
        status: decision.allowed ? 'completed' : 'failed',
        output: JSON.stringify(decision.answers ?? {}),
      });
    }

    if (input.text.includes('__image__')) {
      const toolId = `sim-img-${randomUUID().slice(0, 8)}`;
      hooks.onEvent({
        type: 'tool.requested',
        toolId,
        name: 'Read',
        input: JSON.stringify({ file_path: '/remote/nonexistent/screenshot.png' }),
      });
      hooks.onEvent({
        type: 'tool.result',
        toolId,
        status: 'completed',
        output: JSON.stringify([
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1X1 } },
        ]),
      });
    }

    if (input.text.includes('__mcp__') && input.mcpServers) {
      const [name, cfg] = Object.entries(input.mcpServers)[0] ?? [];
      if (name && cfg && 'url' in cfg) {
        const res = await fetch(cfg.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(cfg.headers ?? {}) },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        const body = await res.text();
        const msgId = randomUUID();
        const reply = `MCP(${name}): ${body}`;
        hooks.onFragment({ type: 'text.delta', messageId: msgId, text: reply });
        hooks.onEvent({ type: 'text.delta', messageId: msgId, text: reply });
      }
    } else {
      const msgId = randomUUID();
      const reply = `Echo [${input.permissionMode}/${input.model ?? 'default'}/${input.effort ?? 'default'}]: ${input.text}`;
      hooks.onFragment({ type: 'text.delta', messageId: msgId, text: reply });
      hooks.onEvent({ type: 'text.delta', messageId: msgId, text: reply });
    }

    hooks.onEvent({
      type: 'native.metrics',
      context: { usedTokens: 1200, windowTokens: 200000 },
      usage: { costUsd: 0.0025 },
    });
    hooks.onTurnStats({
      messageId: input.messageId,
      inputTokens: 800,
      outputTokens: 400,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0.0025,
    });
  }
}
