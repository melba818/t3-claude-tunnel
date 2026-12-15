import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PROTOCOL_VERSION,
  TaskList,
  clientMessageSchema,
  toolPictures,
} from '@t3-claude-tunnel/protocol';

test('protocol validates auth and session.subscribe with afterSequence', () => {
  const auth = clientMessageSchema.parse({
    type: 'auth',
    protocolVersion: PROTOCOL_VERSION,
    token: 'secret-token',
    deviceName: 'workstation',
    platform: 'win32',
  });
  assert.equal(auth.type, 'auth');

  const sub = clientMessageSchema.parse({
    type: 'session.subscribe',
    requestId: 'r1',
    sessionId: 's1',
    afterSequence: 42,
  });
  assert.equal(sub.type, 'session.subscribe');
  assert.equal(sub.afterSequence, 42);
});

test('toolPictures extracts base64 images and preserves companion text', () => {
  const raw = JSON.stringify([
    { type: 'text', text: 'Screenshot captured' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]);
  const parsed = toolPictures(raw);
  assert.ok(parsed);
  assert.equal(parsed.text, 'Screenshot captured');
  assert.equal(parsed.pictures.length, 1);
  assert.equal(parsed.pictures[0].type, 'image/png');
});

test('TaskList tracks TodoWrite and TaskCreate/TaskUpdate', () => {
  const list = new TaskList();
  list.apply({
    type: 'tool.requested',
    toolId: 't1',
    name: 'TaskCreate',
    input: JSON.stringify({ subject: 'Build tunnel' }),
  });
  assert.equal(
    list.apply({ type: 'tool.result', toolId: 't1', status: 'completed', output: 'Task #1 created' }),
    true,
  );
  assert.deepEqual(list.list, [{ id: '1', content: 'Build tunnel', activeForm: undefined, status: 'pending' }]);

  list.apply({
    type: 'tool.requested',
    toolId: 't2',
    name: 'TaskUpdate',
    input: JSON.stringify({ taskId: '1', status: 'completed' }),
  });
  assert.equal(
    list.apply({ type: 'tool.result', toolId: 't2', status: 'completed', output: 'ok' }),
    true,
  );
  assert.equal(list.list[0].status, 'completed');
});
