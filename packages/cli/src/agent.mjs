import { randomUUID } from 'node:crypto';
import { terminalStatuses } from '@t3-claude-tunnel/protocol';

const QUESTION = 'AskUserQuestion';
const PLAN = 'ExitPlanMode';

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function findSession(sessions, ref) {
  const key = String(ref ?? '').trim().toLowerCase();
  if (!key) throw new Error('Session ID is required.');
  const found = sessions.filter((session) => session.id.toLowerCase().startsWith(key));
  if (found.length === 1) return found[0];
  throw new Error(
    found.length ? `Ambiguous session prefix "${ref}" (${found.length} matches)` : `Session not found: ${ref}`,
  );
}

export function questionsOf(input) {
  const questions = parse(input)?.questions;
  return (Array.isArray(questions) ? questions : []).map((item) => ({
    question: typeof item?.question === 'string' ? item.question : '',
    header: typeof item?.header === 'string' ? item.header : '',
    multiSelect: !!item?.multiSelect,
    options: (Array.isArray(item?.options) ? item.options : [])
      .filter((option) => typeof option?.label === 'string')
      .map((option) => ({
        label: option.label,
        description: typeof option.description === 'string' ? option.description : '',
      })),
  }));
}

function described(approval, tools) {
  const tool = tools.get(approval.toolId) ?? { name: '', input: '' };
  if (tool.name === QUESTION) {
    return {
      kind: 'question',
      questions: questionsOf(tool.input).map(({ question, options, multiSelect }) => ({
        question,
        options: options.map((option) => option.label),
        multiSelect,
      })),
    };
  }
  if (tool.name === PLAN) return { kind: 'plan', plan: parse(tool.input)?.plan ?? tool.input };
  return {
    kind: 'tool',
    tool: tool.name,
    input: parse(tool.input) ?? tool.input,
    ...(approval.reason ? { reason: approval.reason } : {}),
  };
}

export function subscribe(service, sessionId, { afterSequence = 0, fastLoad = false } = {}) {
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    let parts = '';
    const finish = (error, snapshot) => {
      service.off('message', listen);
      service.off('end', ended);
      if (error) reject(error);
      else resolve(snapshot);
    };
    const ended = () => finish(new Error('Connection closed'));
    const listen = (message) => {
      if (message.requestId !== requestId) return;
      if (message.type === 'session.snapshot') finish(undefined, message);
      else if (message.type === 'session.history.part') {
        parts += message.data;
        service.send({ type: 'session.history.next', requestId });
        if (message.last) {
          finish(
            undefined,
            JSON.parse(parts).find((part) => part.type === 'session.snapshot'),
          );
        }
      } else if (message.type === 'response' && !message.ok) {
        finish(
          Object.assign(new Error(message.message ?? 'Failed to read session'), {
            code: message.code,
          }),
        );
      }
    };
    service.on('message', listen);
    service.once('end', ended);
    service.send({
      type: 'session.subscribe',
      requestId,
      sessionId,
      ...(afterSequence > 0 ? { afterSequence } : {}),
      ...(fastLoad && service.mux ? { fastLoad: true } : {}),
    });
  });
}

export async function catchUp(service, follow, each = () => {}, options = {}) {
  follow.held = [];
  let snapshot;
  let held;
  try {
    try {
      snapshot = await subscribe(service, follow.sessionId, options);
    } catch (error) {
      if (error?.code === 'invalid_cursor' && (options.afterSequence || options.fastLoad)) {
        snapshot = await subscribe(service, follow.sessionId, {
          afterSequence: 0,
          fastLoad: false,
        });
      } else throw error;
    }
  } finally {
    held = follow.held;
    follow.held = undefined;
  }
  for (const event of snapshot?.events ?? []) if (follow.apply(event)) each(event, false);
  for (const event of held) if (follow.apply(event)) each(event, true);
  return snapshot;
}

export class Follow {
  constructor(sessionId, since) {
    this.sessionId = sessionId;
    this.since = since;
    this.started = !since;
    this.seen = 0;
    this.texts = new Map();
    this.tools = new Map();
    this.approvals = new Map();
    this.answered = new Set();
    this.status = undefined;
    this.runId = undefined;
    this.errors = [];
  }

  apply(event) {
    if (event.sessionId !== this.sessionId) return false;
    if (this.held) {
      this.held.push(event);
      return false;
    }
    if (event.sequence <= this.seen) return false;
    this.seen = event.sequence;
    const payload = event.payload;
    switch (payload.type) {
      case 'message.user':
        if (!this.since || (!this.started && payload.messageId === this.since)) {
          this.started = true;
          this.texts.clear();
          this.errors = [];
        }
        break;
      case 'text.delta':
        if (this.started) {
          this.texts.set(
            payload.messageId,
            (this.texts.get(payload.messageId) ?? '') + payload.text,
          );
        }
        break;
      case 'tool.requested':
        this.tools.set(payload.toolId, { name: payload.name, input: payload.input });
        break;
      case 'tool.input': {
        const tool = this.tools.get(payload.toolId);
        if (tool) tool.input = payload.input;
        break;
      }
      case 'approval.requested':
        if (!this.answered.has(payload.approvalId)) {
          this.approvals.set(payload.approvalId, { ...payload, runId: event.runId });
        }
        break;
      case 'approval.resolved':
        this.approvals.delete(payload.approvalId);
        break;
      case 'run.status':
        this.status = payload;
        this.runId = event.runId;
        if (terminalStatuses.has(payload.status)) this.approvals.clear();
        break;
      case 'run.error':
        if (this.started) this.errors.push(payload.message);
        break;
    }
    return true;
  }

  pending() {
    const approval = [...this.approvals.values()].at(-1);
    return approval && { ...approval, ...described(approval, this.tools) };
  }
}
