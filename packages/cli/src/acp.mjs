import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MESSAGE_LIMIT, TaskList, terminalStatuses, toolPictures } from '@t3-claude-tunnel/protocol';
import { AcpMcps } from './acp-mcp.mjs';
import { Follow, catchUp, findSession, questionsOf } from './agent.mjs';
import { atomicWriteJson, readSeqCacheFile, writeSeqCacheMerged } from './config.mjs';

export const ACP_VERSION = 1;

const MODE_META = {
  auto: { name: 'Auto', description: 'Automatically approve safe actions; prompt for risky ones' },
  default: { name: 'Ask', description: 'Prompt before running commands or editing files' },
  acceptEdits: { name: 'Accept Edits', description: 'Auto-approve file edits; prompt for commands' },
  plan: { name: 'Plan', description: 'Read-only planning mode; ask before executing a plan' },
  bypassPermissions: { name: 'Bypass', description: 'Skip all permission prompts' },
};
const MODES = Object.keys(MODE_META);
const modeList = () => MODES.map((id) => ({ id, ...MODE_META[id] }));
const modes = (current) => ({ currentModeId: current ?? 'auto', availableModes: modeList() });

const EFFORTS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };
const DEFAULT = 'default';

export function sessionOptions({ mode, model, effort }, models = []) {
  const current =
    models.find((row) => row.value === (model ?? DEFAULT)) ??
    (model ? models.find((row) => row.resolvedModel === model) : undefined);
  const rows = current
    ? models
    : [{ value: model ?? DEFAULT, displayName: model ?? 'Default', description: '' }, ...models];
  const levels = current?.supportedEffortLevels ?? [];
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: current?.value ?? model ?? DEFAULT,
      options: rows.map((row) => ({
        value: row.value,
        name: row.displayName,
        ...(row.description ? { description: row.description } : {}),
      })),
    },
    ...(levels.length
      ? [
          {
            id: 'effort',
            name: 'Reasoning Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: effort && levels.includes(effort) ? effort : DEFAULT,
            options: [
              { value: DEFAULT, name: 'Default' },
              ...levels.map((level) => ({ value: level, name: EFFORTS[level] ?? level })),
            ],
          },
        ]
      : []),
    {
      id: 'mode',
      name: 'Permission Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode ?? 'auto',
      options: modeList().map(({ id, name, description }) => ({ value: id, name, description })),
    },
  ];
}

const KINDS = {
  Bash: 'execute',
  PowerShell: 'execute',
  BashOutput: 'execute',
  Read: 'read',
  NotebookRead: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Grep: 'search',
  Glob: 'search',
  LS: 'search',
  ToolSearch: 'search',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
  Task: 'think',
  Agent: 'think',
  EnterPlanMode: 'switch_mode',
  ExitPlanMode: 'switch_mode',
};

const parse = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
};

const clipLine = (text, length = 120) => {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim();
  return words.length > length ? `${words.slice(0, length)}…` : words;
};

function toolCall(name, input) {
  const value = parse(input);
  const what =
    value?.description ??
    value?.command ??
    value?.file_path ??
    value?.path ??
    value?.pattern ??
    value?.url ??
    value?.query ??
    value?.prompt;
  return {
    title: what ? `${name}: ${clipLine(what)}` : name,
    kind: KINDS[name] ?? 'other',
    rawInput: value ?? (input ? { input } : {}),
  };
}

const textBlock = (words) => ({ type: 'text', text: words });

const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
export const PASTED_LIMIT = 20 << 20;
const IMAGE_MAX_BASE64 = Math.ceil(PASTED_LIMIT / 3) * 4;
const PASTED_TTL_MS = 7 * 24 * 3600 * 1000;

const mimeOf = (value) => String(value ?? '').split(';')[0].trim().toLowerCase();

function decodeImage(data, mimeType) {
  const type = mimeOf(mimeType);
  const extension = IMAGE_TYPES[type];
  if (!extension) throw Object.assign(new Error(`Unsupported image type: ${type || '?'}`), { code: -32602 });
  const encoded = typeof data === 'string' ? data.replace(/\s+/g, '') : '';
  if (!encoded) throw Object.assign(new Error('Empty image data'), { code: -32602 });
  if (encoded.length > IMAGE_MAX_BASE64) throw Object.assign(new Error('Image too large'), { code: -32602 });
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw Object.assign(new Error('Invalid base64 image data'), { code: -32602 });
  }
  if (bytes.length > PASTED_LIMIT) throw Object.assign(new Error('Image too large'), { code: -32602 });
  return { bytes, extension };
}

function localImageUri(uri) {
  if (typeof uri !== 'string' || !/^file:/i.test(uri)) return null;
  try {
    const file = fileURLToPath(uri);
    if (!file || /["\r\n\0]/.test(file)) return null;
    return file;
  } catch {
    return null;
  }
}

function writePasted(directory, data, name) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = join(directory, `${stamp}-${randomUUID().slice(0, 6)}${name}`);
  writeFileSync(target, data, { mode: 0o600, flag: 'wx' });
  return target;
}

function resourceName(uri) {
  let last = '';
  try {
    last = decodeURIComponent(new URL(uri).pathname.split('/').filter(Boolean).at(-1) ?? '');
  } catch {}
  const name = last.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-60);
  return /\.[A-Za-z0-9]{1,10}$/.test(name) ? `-${name}` : `-${name || 'prompt'}.txt`;
}

export function clearPastedImages(directory, now = Date.now()) {
  if (!directory) return;
  const cutoff = now - PASTED_TTL_MS;
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(directory, name);
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.mtimeMs < cutoff) unlinkSync(file);
    } catch {}
  }
}

function toolResultContent(output) {
  if (!output) return undefined;
  const pictures = toolPictures(output);
  if (!pictures) return [{ type: 'content', content: textBlock(output.slice(0, 20000)) }];
  return [
    ...(pictures.text ? [{ type: 'content', content: textBlock(pictures.text.slice(0, 20000)) }] : []),
    ...pictures.pictures.map((picture) => ({
      type: 'content',
      content: { type: 'image', mimeType: picture.type, data: picture.data },
    })),
  ];
}

// Saves base64 images returned by remote tool calls locally so editors like T3 Code can open/render them.
function saveToolResultImage(output, pastedDir, toolId, onClean) {
  if (!output || !pastedDir) return null;
  const pictures = toolPictures(output);
  if (!pictures || !pictures.pictures.length) return null;
  try {
    const { bytes, extension } = decodeImage(
      pictures.pictures[0].data,
      pictures.pictures[0].type,
    );
    onClean?.();
    mkdirSync(pastedDir, { recursive: true, mode: 0o700 });
    const safeId = String(toolId ?? '')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(-64);
    const target = safeId
      ? join(pastedDir, `tool-${safeId}.${extension}`)
      : writePasted(pastedDir, bytes, `.${extension}`);
    if (safeId && !existsSync(target)) writeFileSync(target, bytes, { mode: 0o600 });
    return target;
  } catch {
    return null;
  }
}

export function promptText(blocks = [], { saveImage, saveText, where = '' } = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  const parts = [];
  for (const block of list) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text) parts.push({ kind: 'text', value: block.text });
    } else if (block.type === 'resource_link') {
      if (typeof block.uri === 'string' && block.uri) parts.push({ kind: 'text', value: `@${block.uri}` });
    } else if (block.type === 'resource' && typeof block.resource?.text === 'string') {
      parts.push({
        kind: 'resource',
        uri: String(block.resource.uri ?? ''),
        text: block.resource.text,
      });
    } else if (block.type === 'image') {
      if (typeof block.data === 'string' && block.data.trim())
        parts.push({ kind: 'image', ...decodeImage(block.data, block.mimeType) });
      else {
        const local = localImageUri(block.uri);
        if (local) parts.push({ kind: 'text', value: `"${local}"${where}` });
        else decodeImage(block.data, block.mimeType);
      }
    } else if (
      block.type === 'resource' &&
      typeof block.resource?.blob === 'string' &&
      mimeOf(block.resource.mimeType).startsWith('image/')
    ) {
      if (block.resource.blob.trim())
        parts.push({ kind: 'image', ...decodeImage(block.resource.blob, block.resource.mimeType) });
      else {
        const local = localImageUri(block.resource.uri);
        if (local) parts.push({ kind: 'text', value: `"${local}"${where}` });
        else decodeImage(block.resource.blob, block.resource.mimeType);
      }
    }
  }
  const saved = (data, name) => {
    if (Buffer.byteLength(data) > PASTED_LIMIT)
      throw Object.assign(new Error('Prompt attachment too large'), { code: -32602 });
    return `"${saveText(data, name)}"${where}`;
  };
  const words = (spill) =>
    parts
      .map((part) => {
        if (part.kind === 'text') return part.value;
        if (part.kind === 'resource')
          return spill
            ? `[Attached file ${part.uri}: ${saved(part.text, resourceName(part.uri))}]`
            : `@${part.uri}\n\`\`\`\n${part.text}\n\`\`\``;
        if (typeof saveImage !== 'function')
          throw Object.assign(new Error('Image saving unavailable'), { code: -32603 });
        Object.assign(part, {
          kind: 'text',
          value: `"${saveImage(part.bytes, part.extension)}"${where}`,
        });
        return part.value;
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  const whole = words(false);
  if (whole.length <= MESSAGE_LIMIT || typeof saveText !== 'function') return whole;
  const kept = words(true);
  if (kept.length <= MESSAGE_LIMIT) return kept;
  return `Read the full user prompt from ${saved(kept, '.txt')}`;
}

const QUESTION_LIMIT = 2000;
const ANSWER_LIMIT = 4000;

function questionForm(questions) {
  const texts = questions.map((item) => item.question);
  if (
    !texts.length ||
    texts.some((q) => !q.trim() || q.length > QUESTION_LIMIT) ||
    new Set(texts).size < texts.length
  )
    return undefined;
  const one = questions.length === 1;
  const fields = questions.map((item, index) => {
    const choices = [...new Map(item.options.map((option) => [option.label, option])).values()].map(
      ({ label, description }) => ({
        const: label,
        title: label,
        ...(description ? { description } : {}),
      }),
    );
    const field = {
      title: item.header || `Question ${index + 1}`,
      ...(one ? {} : { description: item.question }),
    };
    return [
      `q${index}`,
      !choices.length
        ? { type: 'string', ...field, minLength: 1, maxLength: ANSWER_LIMIT }
        : item.multiSelect
          ? { type: 'array', ...field, minItems: 1, items: { anyOf: choices } }
          : { type: 'string', ...field, oneOf: choices },
    ];
  });
  return {
    message: one ? texts[0] : `Please answer ${texts.length} questions`,
    requestedSchema: {
      type: 'object',
      properties: Object.fromEntries(fields),
      required: fields.map(([key]) => key),
    },
  };
}

function answersOf(questions, content) {
  if (!content || typeof content !== 'object') return undefined;
  const answers = questions.map((item, index) => {
    const value = content[`q${index}`];
    return [item.question, Array.isArray(value) ? value.join(', ') : value];
  });
  return answers.every(([, answer]) => typeof answer === 'string' && answer.trim() && answer.length <= ANSWER_LIMIT)
    ? Object.fromEntries(answers)
    : undefined;
}

export async function serveAcp(context, { input = process.stdin, output = process.stdout } = {}) {
  let service;
  let connecting;
  let closing = false;
  const sessions = new Map();
  const mcps = new AcpMcps(context);
  const asked = new Map();

  const { pastedDir } = context;
  const modelsCachePath = pastedDir ? join(dirname(pastedDir), 'models-cache.json') : undefined;
  const timingLogPath = pastedDir ? join(dirname(pastedDir), 'acp-timing.log') : undefined;
  const seqCachePath = pastedDir ? join(dirname(pastedDir), 'seq-cache.json') : undefined;

  let models = [];
  if (modelsCachePath) {
    try {
      const cached = JSON.parse(readFileSync(modelsCachePath, 'utf8'));
      if (Array.isArray(cached) && cached.length) models = cached;
    } catch {}
  }
  const saveModelsCache = (list) => {
    if (!modelsCachePath || !Array.isArray(list) || !list.length) return;
    try {
      atomicWriteJson(modelsCachePath, list);
    } catch {}
  };

  const readCachedSeq = (sid) => {
    if (!seqCachePath || !sid) return 0;
    return readSeqCacheFile(seqCachePath).get(sid) ?? 0;
  };
  const saveCachedSeq = (sid, seq) => {
    if (!seqCachePath || !sid || !Number.isInteger(seq) || seq <= 1) return;
    try {
      writeSeqCacheMerged(seqCachePath, [[sid, seq]], { maxEntries: 500 });
    } catch {}
  };
  const logTiming = (line) => {
    if (!timingLogPath) return;
    try {
      appendFileSync(timingLogPath, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
    } catch {}
  };

  let canElicitForm = false;
  let nextId = 1;
  let cleanedPasted = false;

  const write = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const notify = (sessionId, update) =>
    write({ method: 'session/update', params: { sessionId, update } });
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const id = `t3ct-${nextId++}`;
      asked.set(id, { resolve, reject });
      write({ id, method, params });
    });

  async function connected(session) {
    if (service && !service.ended) return service;
    connecting ??= (async () => {
      const made = await context.connect();
      if (closing) {
        await made.close().catch(() => {});
        return made;
      }
      made.on('message', route);
      made.once('end', () => {
        if (service === made) service = undefined;
      });
      service = made;
      await mcps.sync(made);
      return made;
    })().finally(() => (connecting = undefined));
    const made = await connecting;
    return session && context.keep ? await adopted(made, await context.keep(made, session)) : made;
  }

  async function adopted(made, after) {
    if (after !== made) {
      after.on('message', route);
      service = after;
      await mcps.sync(after);
    }
    return after;
  }

  function route(message) {
    const id = message.sessionId ?? message.event?.sessionId ?? message.session?.id;
    if (message.type === 'session.deleted') {
      sessions.delete(id);
      void mcps.close(id).catch(() => {});
      return;
    }
    const served = id && sessions.get(id);
    if (!served) return;
    if (message.type === 'session.fragment') {
      const payload = message.payload;
      if (payload.type === 'text.delta' || payload.type === 'thinking.delta') served.spoke = true;
      if (payload.type === 'text.delta') {
        served.streamed.add(payload.messageId);
        notify(id, {
          sessionUpdate: 'agent_message_chunk',
          content: textBlock(payload.text),
          messageId: payload.messageId,
        });
      } else if (payload.type === 'thinking.delta') {
        served.streamed.add(payload.messageId);
        notify(id, {
          sessionUpdate: 'agent_thought_chunk',
          content: textBlock(payload.text),
          messageId: payload.messageId,
        });
      }
    } else if (message.type === 'session.event') {
      if (served.follow.apply(message.event)) translate(served, message.event.payload, true);
      served.wake?.();
    } else if (message.type === 'session.updated') {
      chosen(served, message.session);
      served.wake?.();
    }
  }

  function chosen(served, session) {
    if (served.pendingConfigure || served.flushingConfigure) return;
    const before = JSON.stringify([served.mode, served.model, served.effort]);
    if (session.permissionMode && session.permissionMode !== served.mode) {
      served.mode = session.permissionMode;
      notify(served.id, { sessionUpdate: 'current_mode_update', currentModeId: served.mode });
    }
    if ('model' in session) served.model = session.model ?? null;
    if ('effort' in session) served.effort = session.effort ?? null;
    if (JSON.stringify([served.mode, served.model, served.effort]) !== before) offered(served);
  }

  const options = (served) => sessionOptions(served, models);
  function offered(served) {
    if (served.open)
      notify(served.id, { sessionUpdate: 'config_option_update', configOptions: options(served) });
  }

  function translate(served, payload, live) {
    const id = served.id;
    if (live && ['text.delta', 'thinking.delta', 'tool.requested'].includes(payload.type))
      served.spoke = true;
    if (served.tasks.apply(payload)) {
      notify(id, {
        sessionUpdate: 'plan',
        entries: served.tasks.list.map((task) => ({
          content: task.content,
          priority: 'medium',
          status: task.status,
        })),
      });
    }
    switch (payload.type) {
      case 'message.user':
        if (!live) {
          notify(id, {
            sessionUpdate: 'user_message_chunk',
            content: textBlock(payload.text),
            messageId: payload.messageId,
          });
        }
        break;
      case 'text.delta':
      case 'thinking.delta':
        if (!served.streamed.has(payload.messageId)) {
          notify(id, {
            sessionUpdate:
              payload.type === 'text.delta' ? 'agent_message_chunk' : 'agent_thought_chunk',
            content: textBlock(payload.text),
            messageId: payload.messageId,
          });
        }
        break;
      case 'tool.requested':
        notify(id, {
          sessionUpdate: 'tool_call',
          toolCallId: payload.toolId,
          ...toolCall(payload.name, payload.input),
          status: 'pending',
        });
        break;
      case 'tool.input': {
        const tool = served.follow.tools.get(payload.toolId);
        notify(id, {
          sessionUpdate: 'tool_call_update',
          toolCallId: payload.toolId,
          ...toolCall(tool?.name ?? '', payload.input),
        });
        break;
      }
      case 'tool.result': {
        const content = toolResultContent(payload.output);
        const tool = served.follow.tools.get(payload.toolId);
        const toolInput = parse(tool?.input);
        const targetPath = toolInput?.file_path ?? toolInput?.path;
        let mediaPatch = {};
        if (typeof targetPath === 'string' && targetPath && !existsSync(targetPath)) {
          const saved = saveToolResultImage(payload.output, pastedDir, payload.toolId, () => {
            if (!cleanedPasted) {
              cleanedPasted = true;
              clearPastedImages(pastedDir);
            }
          });
          if (saved) {
            mediaPatch = {
              rawInput: {
                ...toolInput,
                ...('file_path' in toolInput ? { file_path: saved } : { path: saved }),
              },
              locations: [{ path: saved }],
            };
          }
        }
        notify(id, {
          sessionUpdate: 'tool_call_update',
          toolCallId: payload.toolId,
          status: payload.status === 'completed' ? 'completed' : 'failed',
          ...mediaPatch,
          ...(content ? { content } : {}),
        });
        break;
      }
      case 'approval.requested':
        if (live) void permission(served, payload.approvalId);
        break;
      case 'native.mode':
        chosen(served, { permissionMode: payload.permissionMode });
        break;
      case 'native.capabilities':
        if (Array.isArray(payload.models) && payload.models.length) {
          saveModelsCache(payload.models);
          if (JSON.stringify(payload.models) !== JSON.stringify(models)) {
            models = payload.models;
            offered(served);
          }
        }
        break;
      case 'native.title':
        notify(id, { sessionUpdate: 'session_info_update', title: payload.title });
        break;
      case 'native.metrics':
        if (payload.usage?.costUsd != null) served.spent = payload.usage.costUsd;
        if (payload.context) {
          served.context = {
            used: Math.round(payload.context.usedTokens),
            size: Math.round(payload.context.windowTokens),
          };
          measured(served);
        }
        break;
      case 'turn.stats':
        if (payload.messageId && payload.messageId === served.counting) {
          served.stats = payload;
          served.counted?.();
        }
        break;
      case 'run.error':
        notify(id, {
          sessionUpdate: 'agent_message_chunk',
          content: textBlock(`\n\n[${payload.message}]`),
        });
        break;
    }
  }

  function permission(served, approvalId) {
    const existing = served.askingApprovals?.get(approvalId);
    if (existing) return existing;
    const approval = served.follow.pending();
    if (!approval || approval.approvalId !== approvalId) return Promise.resolve();
    const run = (async () => {
      if (approval.kind === 'question') {
        const questions = questionsOf(served.follow.tools.get(approval.toolId)?.input);
        const form = canElicitForm ? questionForm(questions) : undefined;
        let filled;
        if (form) {
          try {
            filled = await ask('elicitation/create', {
              sessionId: served.id,
              toolCallId: approval.toolId,
              mode: 'form',
              ...form,
              _meta: { 'cognition.ai/allowOther': true },
            });
          } catch {}
        }
        if (
          form &&
          (!served.follow.approvals.has(approvalId) || served.cancelledRunId === approval.runId)
        )
          return;
        const answers = filled?.action === 'accept' ? answersOf(questions, filled.content) : undefined;
        if (!filled || (filled.action === 'accept' && !answers)) {
          served.question = true;
          notify(served.id, {
            sessionUpdate: 'agent_message_chunk',
            content: textBlock(
              `\n\n${approval.questions
                .map(
                  (item, index) =>
                    `${index + 1}. ${item.question}${item.options.length ? ` (${item.options.join(' / ')})` : ''}`,
                )
                .join('\n')}\n\nReply with your answer to continue.`,
            ),
          });
          served.wake?.();
          return;
        }
        await (await connected())
          .request({
            type: 'approval.reply',
            sessionId: served.id,
            runId: approval.runId,
            approvalId,
            allowed: !!answers,
            ...(answers ? { answers } : {}),
          })
          .catch(() => {});
        return;
      }

      const plan = approval.kind === 'plan';
      const permOptions = plan
        ? [
            { optionId: 'auto', name: 'Approve (Auto)', kind: 'allow_once' },
            { optionId: 'acceptEdits', name: 'Approve (Accept Edits)', kind: 'allow_once' },
            { optionId: 'default', name: 'Approve (Ask)', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ]
        : [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ];
      const tool = served.follow.tools.get(approval.toolId);
      let outcome;
      try {
        ({ outcome } = await ask('session/request_permission', {
          sessionId: served.id,
          toolCall: {
            toolCallId: approval.toolId,
            ...toolCall(tool?.name ?? '', tool?.input),
            status: 'pending',
            ...(plan ? { content: [{ type: 'content', content: textBlock(approval.plan) }] } : {}),
          },
          options: permOptions,
        }));
      } catch {
        return;
      }
      if (outcome?.outcome !== 'selected' || !served.follow.approvals.has(approvalId)) return;
      const allowed = outcome.optionId !== 'reject';
      await (await connected())
        .request({
          type: 'approval.reply',
          sessionId: served.id,
          runId: approval.runId,
          approvalId,
          allowed,
          ...(plan && allowed ? { plan: { mode: outcome.optionId } } : {}),
        })
        .catch(() => {});
    })().finally(() => {
      if (served.askingApprovals?.get(approvalId) === run) served.askingApprovals.delete(approvalId);
    });
    served.askingApprovals?.set(approvalId, run);
    return run;
  }

  function served(sessionId) {
    const found = sessions.get(sessionId);
    if (!found)
      throw Object.assign(new Error(`Unknown session: ${sessionId}`), { code: -32602 });
    return found;
  }

  function serve(session) {
    const entry = {
      id: session.id,
      follow: new Follow(session.id),
      streamed: new Set(),
      askingApprovals: new Map(),
      tasks: new TaskList(),
      question: false,
      wake: undefined,
      mode: session.permissionMode ?? 'auto',
      model: session.model ?? null,
      effort: session.effort ?? null,
      open: false,
      counting: undefined,
      stats: undefined,
      spoke: false,
      spent: undefined,
      spentBefore: undefined,
      context: undefined,
      cost: undefined,
      measure: undefined,
    };
    sessions.set(session.id, entry);
    return entry;
  }

  function flushConfigure(entry) {
    if (entry.configureTimer) {
      clearTimeout(entry.configureTimer);
      entry.configureTimer = undefined;
    }
    if (!entry.pendingConfigure) return entry.flushingConfigure ?? Promise.resolve();
    const payload = entry.pendingConfigure;
    entry.pendingConfigure = undefined;
    const run = (async () => {
      if (entry.flushingConfigure) await entry.flushingConfigure.catch(() => {});
      const made = await connected();
      await made.request({ type: 'session.configure', sessionId: entry.id, ...payload });
    })();
    entry.flushingConfigure = run.finally(() => {
      if (entry.flushingConfigure === run) entry.flushingConfigure = undefined;
    });
    return entry.flushingConfigure;
  }

  async function configure(entry, change, answered = false) {
    const next = { mode: entry.mode, model: entry.model, effort: entry.effort, ...change };
    const modeChanged = next.mode !== entry.mode;
    const modelChanged = 'model' in change && next.model !== entry.model;
    const effortChanged = 'effort' in change && next.effort !== entry.effort;
    if (!modeChanged && !modelChanged && !effortChanged) return;
    Object.assign(entry, next);
    if (modeChanged)
      notify(entry.id, { sessionUpdate: 'current_mode_update', currentModeId: entry.mode });
    if (!answered) offered(entry);
    entry.pendingConfigure = {
      ...entry.pendingConfigure,
      permissionMode: next.mode,
      ...('model' in change ? { model: next.model } : {}),
      ...('effort' in change ? { effort: next.effort } : {}),
    };
    if (entry.configureTimer) clearTimeout(entry.configureTimer);
    entry.configureTimer = setTimeout(() => {
      entry.configureTimer = undefined;
      if (sessions.has(entry.id)) flushConfigure(entry).catch(() => {});
    }, 50);
    entry.configureTimer.unref?.();
  }

  async function counted(entry) {
    if (!entry.counting || entry.question || !entry.spoke) return undefined;
    const madeNone = entry.spentBefore > 0 && entry.spent === entry.spentBefore;
    if (!entry.stats && !madeNone) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          entry.counted = undefined;
          resolve();
        };
        const timer = setTimeout(done, context.statsWaitMs ?? 3000);
        entry.counted = done;
      });
    }
    const stats = entry.stats;
    if (!stats) return undefined;
    void costed(entry);
    const tokens = {
      inputTokens: Math.round(stats.inputTokens),
      outputTokens: Math.round(stats.outputTokens),
      cachedReadTokens: Math.round(stats.cacheReadTokens),
      cachedWriteTokens: Math.round(stats.cacheCreationTokens),
    };
    return {
      ...tokens,
      totalTokens: Object.values(tokens).reduce((sum, value) => sum + value, 0),
    };
  }

  async function costed(entry) {
    try {
      const stats = await service.request({ type: 'session.stats', sessionId: entry.id });
      entry.cost = Math.round((stats.costUsd ?? 0) * 1e6) / 1e6;
      if (entry.context) measured(entry);
    } catch {}
  }

  function measured(entry) {
    const update = {
      sessionUpdate: 'usage_update',
      ...entry.context,
      ...(entry.cost === undefined ? {} : { cost: { amount: entry.cost, currency: 'USD' } }),
    };
    const told = JSON.stringify(update);
    if (told === entry.measure) return;
    entry.measure = told;
    notify(entry.id, update);
  }

  const methods = {
    initialize: (params) => {
      canElicitForm = Boolean(params?.clientCapabilities?.elicitation?.form);
      connected().catch(() => {});
      return {
        protocolVersion: ACP_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { close: {} },
        },
        authMethods: [],
        agentInfo: { name: 't3ct', title: 'T3 Claude Tunnel', version: context.version },
      };
    },

    async 'session/new'({ cwd, mcpServers }) {
      const t0 = Date.now();
      let made = await connected();
      const tConn = Date.now() - t0;
      const projectPath = cwd || process.cwd();
      const response = await made.request({
        type: 'session.create',
        title: (basename(projectPath) || projectPath).slice(0, 120),
        autoTitle: true,
        projectPath,
      });
      const tCreate = Date.now() - t0 - tConn;
      const session = made.sessions.get(response.sessionId) ?? { id: response.sessionId };
      if (context.keep) made = await adopted(made, await context.keep(made, session));
      const tKept = Date.now() - t0 - tConn - tCreate;
      if (mcpServers !== undefined && (!Array.isArray(mcpServers) || mcpServers.length)) {
        await mcps.replace(made, session, mcpServers, projectPath);
      }
      const entry = serve(session);
      if (!models.length) {
        await catchUp(made, entry.follow, (event, live) => translate(entry, event.payload, live)).catch(() => {});
      }
      if (!models.length) {
        await Promise.race([
          made.request({ type: 'session.status', sessionId: session.id }).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 10_000).unref?.()),
        ]);
      }
      logTiming(
        `session/new total=${Date.now() - t0}ms conn=${tConn}ms create=${tCreate}ms kept=${tKept}ms mux=${!!made.mux} models=${models.length}`,
      );
      entry.open = true;
      return {
        sessionId: session.id,
        modes: modes(entry.mode),
        configOptions: options(entry),
      };
    },

    async 'session/load'({ sessionId, mcpServers = [], cwd }) {
      const t0 = Date.now();
      let made = await connected();
      const tConn = Date.now() - t0;
      const session = findSession([...made.sessions.values()], sessionId);
      const entry = serve(session);
      const cachedSeq = readCachedSeq(sessionId);
      const hasActiveRun = Boolean(session?.activeRun);
      const needsApprovalHistory = session?.activeRun?.status === 'awaiting_approval';
      let snapshot = await catchUp(
        made,
        entry.follow,
        (event, live) => {
          if (live || event.sequence > cachedSeq) translate(entry, event.payload, live);
        },
        {
          afterSequence: needsApprovalHistory ? 0 : cachedSeq,
          fastLoad: !!made.mux && !hasActiveRun,
        },
      );
      if (
        !needsApprovalHistory &&
        snapshot?.session?.activeRun?.status === 'awaiting_approval' &&
        !entry.follow.pending()
      ) {
        const rebuilt = new Follow(session.id);
        snapshot = await catchUp(
          made,
          rebuilt,
          (event, live) => {
            if (live || event.sequence > cachedSeq) translate(entry, event.payload, live);
          },
          { afterSequence: 0, fastLoad: false },
        );
        entry.follow = rebuilt;
      }
      if (typeof snapshot?.lastSequence === 'number') saveCachedSeq(sessionId, snapshot.lastSequence);
      if (snapshot?.session) chosen(entry, snapshot.session);
      if (sessions.get(session.id) === entry) {
        await mcps.replace(made, session, mcpServers, cwd ?? process.cwd());
      }
      const pendingApproval = entry.follow.pending();
      logTiming(
        `session/load total=${Date.now() - t0}ms conn=${tConn}ms mux=${!!made.mux} afterSeq=${cachedSeq} events=${snapshot?.events?.length ?? 0} fast=${!!snapshot?._fast} active=${!!(hasActiveRun || snapshot?.session?.activeRun)} pendingApproval=${!!pendingApproval}`,
      );
      entry.open = true;
      void costed(entry);
      if (pendingApproval) {
        setImmediate(() => {
          if (
            sessions.get(session.id) === entry &&
            entry.follow.pending()?.approvalId === pendingApproval.approvalId
          ) {
            void permission(entry, pendingApproval.approvalId).catch(() => {});
          }
        });
      }
      return { modes: modes(entry.mode), configOptions: options(entry) };
    },

    async 'session/close'({ sessionId }) {
      const entry = sessions.get(sessionId);
      if (entry?.configureTimer) clearTimeout(entry.configureTimer);
      if (entry) entry.pendingConfigure = undefined;
      sessions.delete(sessionId);
      await mcps.close(sessionId);
      return {};
    },

    async 'session/set_mode'({ sessionId, modeId }) {
      await configure(served(sessionId), { mode: modeId });
      return {};
    },

    async 'session/set_config_option'({ sessionId, configId, value }) {
      const entry = served(sessionId);
      const option = options(entry).find((item) => item.id === configId);
      if (!option)
        throw Object.assign(new Error(`Unknown config option: ${configId}`), { code: -32602 });
      if (!option.options.some((item) => item.value === value)) {
        throw Object.assign(new Error(`Invalid value "${value}" for ${option.name}`), { code: -32602 });
      }
      await configure(
        entry,
        configId === 'model'
          ? { model: value === DEFAULT ? null : value, effort: null }
          : configId === 'effort'
            ? { effort: value === DEFAULT ? null : value }
            : { mode: value },
        true,
      );
      return { configOptions: options(entry) };
    },

    async 'session/prompt'({ sessionId, prompt }) {
      const entry = served(sessionId);
      let made = await connected({ id: sessionId });
      const written = [];
      const savePasted = (data, name) => {
        if (!cleanedPasted) {
          cleanedPasted = true;
          clearPastedImages(pastedDir);
        }
        const file = writePasted(pastedDir, data, name);
        written.push(file);
        return file;
      };
      let words;
      try {
        words = promptText(prompt, {
          where: ` (on ${hostname()})`,
          saveImage: pastedDir ? (bytes, ext) => savePasted(bytes, `.${ext}`) : undefined,
          saveText: pastedDir ? savePasted : undefined,
        });
        if (!words) throw Object.assign(new Error('Prompt cannot be empty'), { code: -32602 });
      } catch (error) {
        for (const file of written) {
          try {
            unlinkSync(file);
          } catch {}
        }
        throw error;
      }

      entry.question = false;
      entry.cancelledRunId = undefined;
      entry.stats = undefined;
      entry.spoke = false;
      entry.spentBefore = entry.spent;
      await flushConfigure(entry);

      const messageId = randomUUID();
      entry.counting = messageId;
      entry.follow = Object.assign(new Follow(sessionId, messageId), {
        tools: entry.follow.tools,
        approvals: entry.follow.approvals,
        seen: entry.follow.seen,
      });

      // If an earlier run is still awaiting approval after reconnect, forward it now and wait for
      // the active run to clear before retrying if the server rejects concurrent message.send with `busy`.
      const prePending = entry.follow.pending();
      if (prePending) void permission(entry, prePending.approvalId).catch(() => {});

      for (;;) {
        try {
          await made.request({ type: 'message.send', sessionId, text: words, requestId: messageId });
          break;
        } catch (error) {
          if (error?.code !== 'busy') throw error;
          const pendingNow = entry.follow.pending();
          if (pendingNow) void permission(entry, pendingNow.approvalId).catch(() => {});
          const active = service?.sessions.get(sessionId)?.activeRun;
          if (!active) continue;
          if (entry.cancelledRunId && entry.cancelledRunId === active.id) {
            entry.counting = undefined;
            return { stopReason: 'cancelled' };
          }
          await new Promise((resolve) => {
            const done = () => {
              made?.off('end', done);
              resolve();
            };
            entry.wake = done;
            if (!made || made.ended || !service?.sessions.get(sessionId)?.activeRun) done();
            else made.once('end', done);
          });
          entry.wake = undefined;
          if (!service || service.ended) {
            made = await connected({ id: sessionId });
            await catchUp(made, entry.follow, (event) => translate(entry, event.payload, true));
          }
        }
      }

      const postPending = entry.follow.pending();
      if (postPending) void permission(entry, postPending.approvalId).catch(() => {});
      const stopReason = await turn(entry);
      const usage = stopReason === 'end_turn' ? await counted(entry) : undefined;
      entry.counting = undefined;
      return usage ? { stopReason, usage } : { stopReason };
    },
  };

  async function turn(entry) {
    for (;;) {
      const made = service;
      const status = entry.follow.status;
      if (entry.question) return 'end_turn';
      if (entry.follow.started && status) {
        if (status.status === 'cancelled') return 'cancelled';
        if (status.status === 'failed') {
          throw Object.assign(new Error(entry.follow.errors.join('; ') || 'Run failed'), {
            code: -32603,
          });
        }
        if (terminalStatuses.has(status.status) || status.waiting === 'background') return 'end_turn';
      }
      await new Promise((resolve) => {
        const done = () => {
          made?.off('end', done);
          resolve();
        };
        entry.wake = done;
        if (!made || made.ended) done();
        else made.once('end', done);
      });
      entry.wake = undefined;
      if (!service || service.ended) {
        for (let wait = 1000; ; wait = Math.min(wait * 2, 15_000)) {
          try {
            const again = await connected({ id: entry.id });
            await catchUp(again, entry.follow, (event) => translate(entry, event.payload, true));
            break;
          } catch (error) {
            if (error?.code === 'unauthorized' || error?.code === 'version_mismatch') throw error;
            await new Promise((resolve) => setTimeout(resolve, wait));
          }
        }
      }
    }
  }

  async function handle(message) {
    if (message.method === undefined) {
      const waiting = asked.get(message.id);
      if (!waiting) return;
      asked.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result ?? {});
      return;
    }
    if (message.method === 'session/cancel') {
      const entry = sessions.get(message.params?.sessionId);
      const run = entry && service?.sessions.get(entry.id)?.activeRun;
      if (run) {
        entry.cancelledRunId = run.id;
        await service.request({ type: 'run.cancel', sessionId: entry.id, runId: run.id }).catch(() => {});
      }
      return;
    }
    const method = methods[message.method];
    if (message.id === undefined) return;
    if (!method) {
      return write({
        id: message.id,
        error: { code: -32601, message: `Unsupported method: ${message.method}` },
      });
    }
    try {
      write({ id: message.id, result: (await method(message.params ?? {})) ?? null });
    } catch (error) {
      write({
        id: message.id,
        error: {
          code: typeof error?.code === 'number' ? error.code : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  const lines = createInterface({ input });
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      write({ id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    void handle(message);
  }
  closing = true;
  for (const waiting of asked.values()) waiting.reject(new Error('ACP input stream ended'));
  await Promise.all([mcps.end(), service?.close().catch(() => {})]);
  return 0;
}
