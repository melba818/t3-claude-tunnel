import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { startServer } from '../packages/server/src/main.ts';
import { SessionMcpHub, openCarrier } from '@t3-claude-tunnel/tunnel';
import { Service, createLocalMux } from '../packages/cli/src/connection.mjs';
import { serveAcp } from '../packages/cli/src/acp.mjs';

function createRpcClient(input, output) {
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const serverRequests = [];
  let buf = '';
  let onServerRequest = null;

  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message));
          else entry.resolve(msg.result);
        }
      } else if (msg.id !== undefined && msg.method !== undefined) {
        serverRequests.push(msg);
        onServerRequest?.(msg);
      } else {
        notifications.push(msg);
      }
    }
  });

  return {
    notifications,
    serverRequests,
    setRequestHandler(fn) {
      onServerRequest = fn;
    },
    respond(id, result) {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
    },
    call(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
  };
}

test('full E2E: server + HTTP/2 carrier + Local Mux + ACP (streaming, approvals, forms, images, fastLoad, editor MCP)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 't3ct-e2e-'));
  const token = 'e2e-secret-token-123456';

  // Local mock editor HTTP MCP server verifying private Authorization header stays local.
  let observedAuthHeader = '';
  const mockEditorMcp = http.createServer((req, res) => {
    observedAuthHeader = String(req.headers['authorization'] ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'delegate_task', description: 'T3 delegate tool' }] },
      }),
    );
  });
  await new Promise((resolve) => mockEditorMcp.listen(0, '127.0.0.1', resolve));
  const mcpPort = mockEditorMcp.address().port;

  const srv = await startServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(tmp, 'server-data'),
    token,
    adapter: 'simulation',
    version: '0.1.0',
  });

  const mcpHub = new SessionMcpHub();
  const seqCachePath = join(tmp, 'seq-cache.json');
  const pastedDir = join(tmp, 'pasted');
  const deviceId = 'test-device-1';

  // Primary daemon connection (no real sshd needed for simulation; wire HTTP/2 carrier for MCP!).
  const primary = await Service.connect({
    url: srv.url,
    token,
    deviceId,
    tunnel: false,
  });
  const carrier = openCarrier(
    { connectionId: primary.connectionId, secret: primary.tunnelSecret },
    (authority) => (authority === 'mcp' ? { accept: (stream) => mcpHub.accept(stream) } : undefined),
    () => primary.bridge.dial(),
    () => {},
  );
  // Wait briefly for HTTP/2 carrier registration on server
  await new Promise((r) => setTimeout(r, 100));

  const mux = await createLocalMux(seqCachePath, {
    minPool: 2,
    maxPool: 4,
    mcpHub,
    openExtra: () => Service.connect({ url: srv.url, token, deviceId, tunnel: false }),
  });
  mux.attach(primary);

  const input = new PassThrough();
  const output = new PassThrough();
  const rpc = createRpcClient(input, output);

  // Auto-answer permission and elicitation form requests from ACP
  rpc.setRequestHandler((req) => {
    if (req.method === 'session/request_permission') {
      rpc.respond(req.id, { outcome: { outcome: 'selected', optionId: 'allow' } });
    } else if (req.method === 'elicitation/create') {
      rpc.respond(req.id, { action: 'accept', content: { q0: 'prod' } });
    }
  });

  const acpPromise = serveAcp(
    {
      version: '0.1.0',
      pastedDir,
      mcpHub: null, // Forces MCP registration through Local Mux -> daemon's SessionMcpHub!
      err: () => {},
      connect: () => Service.connectMux({ port: mux.port, token: mux.token, deviceId }),
    },
    { input, output },
  );

  try {
    // 1. initialize
    const init = await rpc.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
    });
    assert.equal(init.agentInfo.name, 't3ct');
    assert.equal(init.agentCapabilities.mcpCapabilities.http, true);

    // 2. session/new with T3 editor HTTP MCP server
    const created = await rpc.call('session/new', {
      cwd: tmp,
      mcpServers: [
        {
          name: 't3-code',
          type: 'http',
          url: `http://127.0.0.1:${mcpPort}/mcp`,
          headers: [{ name: 'Authorization', value: 'Bearer local-only-secret' }],
        },
      ],
    });
    const sessionId = created.sessionId;
    assert.ok(sessionId);

    // 3. debounced configure (mode + model + effort), flushed automatically before prompt
    await rpc.call('session/set_mode', { sessionId, modeId: 'acceptEdits' });
    await rpc.call('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: 'claude-sonnet-4-6',
    });
    await rpc.call('session/set_config_option', {
      sessionId,
      configId: 'effort',
      value: 'high',
    });

    // 4. Prompt exercising approval + elicitation form + remote tool-result image + token usage
    const res1 = await rpc.call('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Run __approve__ __question__ __image__' }],
    });
    assert.equal(res1.stopReason, 'end_turn');
    assert.equal(res1.usage?.totalTokens, 1200);
    assert.ok(rpc.serverRequests.some((r) => r.method === 'session/request_permission'));
    assert.ok(rpc.serverRequests.some((r) => r.method === 'elicitation/create'));

    // Verify remote tool image was saved locally and patched into tool_call_update
    const imgUpdate = rpc.notifications.find(
      (n) =>
        n.params?.update?.sessionUpdate === 'tool_call_update' &&
        typeof n.params?.update?.rawInput?.file_path === 'string' &&
        n.params.update.rawInput.file_path.includes('tool-sim-img-'),
    );
    assert.ok(imgUpdate, 'must save remote tool image locally and patch rawInput');
    assert.ok(existsSync(imgUpdate.params.update.rawInput.file_path));

    // Verify debounced configure took effect before prompt ran
    const echoed = rpc.notifications.find(
      (n) =>
        n.params?.update?.sessionUpdate === 'agent_message_chunk' &&
        n.params?.update?.content?.text?.includes('acceptEdits/claude-sonnet-4-6/high'),
    );
    assert.ok(echoed, 'configure changes must flush before prompt');

    // 5. Prompt exercising editor MCP passthrough over HTTP/2 tunnel
    const resMcp = await rpc.call('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Call __mcp__' }],
    });
    assert.equal(resMcp.stopReason, 'end_turn');
    assert.equal(observedAuthHeader, 'Bearer local-only-secret');
    const mcpReply = rpc.notifications.find(
      (n) =>
        n.params?.update?.sessionUpdate === 'agent_message_chunk' &&
        n.params?.update?.content?.text?.includes('delegate_task'),
    );
    assert.ok(mcpReply, 'remote server must reach local editor MCP via HTTP/2 tunnel');

    // 6. Close and reload session -> should hit fastLoad / seq-cache
    await rpc.call('session/close', { sessionId });
    const loaded = await rpc.call('session/load', { sessionId });
    assert.equal(loaded.modes.currentModeId, 'acceptEdits');

    input.end();
    assert.equal(await acpPromise, 0);

    // Check models-cache.json and seq-cache.json were persisted
    assert.ok(existsSync(join(tmp, 'models-cache.json')));
    await mux.close();
    const savedSeq = JSON.parse(readFileSync(seqCachePath, 'utf8'));
    assert.ok(savedSeq[sessionId] > 0, 'seq-cache.json must persist lastSequence');
  } finally {
    input.end();
    await acpPromise.catch(() => {});
    carrier.close();
    await mux.close().catch(() => {});
    await primary.close().catch(() => {});
    await mcpHub.close().catch(() => {});
    await srv.close().catch(() => {});
    await new Promise((resolve) => mockEditorMcp.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  }
});
