import assert from 'node:assert/strict';
import test from 'node:test';
import { createMcpDispatcher } from '../src/mcp-handler.mjs';
import { parseDeckPageRange, parsePageSpec } from '../src/pdf-splitter.mjs';

test('MCP initialize, tools/list, and check_auth work without an API key', async () => {
  const dispatch = createMcpDispatcher({
    resolveKey: () => ({
      key: '',
      source: 'none',
      masked: '',
      credentialsPath: '/tmp/unraster-missing.json',
    }),
  });

  const init = await dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {} },
  });
  assert.equal(init.result.serverInfo.name, 'unraster-mcp-server');

  const notif = await dispatch({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(notif, null);

  const clientResp = await dispatch({ jsonrpc: '2.0', id: 99, result: {} });
  assert.equal(clientResp, null);

  const list = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, 7);

  const auth = await dispatch({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'check_auth', arguments: {} },
  });
  assert.equal(auth.result.structuredContent.authenticated, false);
});

test('parsePageSpec sorts ascending and parseDeckPageRange enforces /v1/decks contract', () => {
  assert.deepEqual(parsePageSpec('2,1', 5), [1, 2]);
  assert.deepEqual(parseDeckPageRange('1-5', 10), {
    from: 1,
    to: 5,
    count: 5,
    value: '1-5',
  });
  assert.throws(() => parseDeckPageRange('1-5,8', 10), /contiguous/i);
});
