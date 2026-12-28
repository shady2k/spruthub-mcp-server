import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

const token = 'integration-test-http-bearer-token';
const hubToken = 'integration-test-hub-token';
let hub;
let children;
let hubCalls;

beforeEach(async () => {
  children = [];
  hubCalls = [];
  hub = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  hub.on('connection', socket => {
    socket.on('message', raw => {
      const request = JSON.parse(raw);
      hubCalls.push(request);
      const body = request.params.hub?.list && request.token === hubToken
        ? { result: { hub: { list: { hubs: [{ serial: 'test-hub' }] } } } }
        : { error: { code: -32602, message: hubToken } };
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...body }));
    });
  });
  await once(hub, 'listening');
});

afterEach(async () => {
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }));
  for (const socket of hub.clients) socket.terminate();
  await new Promise(resolve => hub.close(resolve));
});

function launch(settings) {
  const child = spawn(process.execPath, ['src/index.js'], {
    env: {
      PATH: process.env.PATH,
      SPRUTHUB_TOKEN: hubToken,
      SPRUTHUB_WS_URL: `ws://127.0.0.1:${hub.address().port}`,
      ...settings,
    },
  });
  children.push(child);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  return { child, logs: () => stderr };
}

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const initialize = rpc(1, 'initialize', {
  protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'integration', version: '1' },
});
const call = (id, methodName, parameters) =>
  rpc(id, 'tools/call', { name: 'spruthub_call_method', arguments: { methodName, parameters } });
const toolNames = ['spruthub_list_methods', 'spruthub_get_method_schema', 'spruthub_call_method'];

test.each(['EOF', 'SIGINT', 'SIGTERM'])('stdio closes WebSocket on %s', async stop => {
  const { child, logs } = launch();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = async message => {
    child.stdin.write(JSON.stringify(message) + '\n');
    const { value } = await lines.next();
    return JSON.parse(value);
  };
  expect((await send(initialize)).result.serverInfo.name).toBe('spruthub-mcp-server');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  expect((await send(rpc(2, 'tools/list'))).result.tools.map(tool => tool.name)).toEqual(toolNames);
  expect((await send(call(3, 'hub.list'))).result.isError).toBeUndefined();
  expect((await send(call(4, 'accessory.list'))).result.isError).toBe(true);
  expect((await send(call(5, 'scenario.delete', { index: 1 }))).result.isError).toBe(true);
  expect((await send(call(6, 'accessory.search', { page: 'invalid' }))).result.isError).toBe(true);
  expect(hubCalls).toHaveLength(2);
  const socket = [...hub.clients][0];
  const closed = once(socket, 'close');
  const exited = once(child, 'exit');
  if (stop === 'EOF') child.stdin.end();
  else child.kill(stop);
  expect(await exited).toEqual([0, null]);
  await closed;
  expect(logs()).not.toContain(hubToken);
});

async function unusedPort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('stateless HTTP gates requests and closes the shared WebSocket', async () => {
  const port = await unusedPort();
  const { child, logs } = launch({ MCP_TRANSPORT: 'http', MCP_HTTP_PORT: String(port), MCP_HTTP_TOKEN: token });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    const health = await fetch(base + '/health').catch(() => null);
    if (health?.status === 204) break;
    if (child.exitCode !== null || attempt === 49) throw new Error(`HTTP failed to start: ${logs()}`);
    await delay(40);
  }
  const post = (body, headers = {}) => fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const read = async response => {
    expect(response.status).toBe(200);
    expect(response.headers.has('mcp-session-id')).toBe(false);
    const data = await response.text();
    if (response.headers.get('content-type').includes('text/event-stream')) {
      return JSON.parse(data.split('\n').find(line => line.startsWith('data: ')).slice(6));
    }
    return JSON.parse(data);
  };

  expect((await post(initialize, { Authorization: '' })).status).toBe(401);
  expect((await post(initialize, { Origin: 'https://unlisted.example' })).status).toBe(403);
  const badHost = await new Promise((resolve, reject) => {
    get(base + '/health', { headers: { Host: 'unlisted.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  expect(badHost).toBe(403);
  expect((await post(' '.repeat(64 * 1024 + 1))).status).toBe(413);
  expect((await read(await post(initialize))).result.serverInfo.name).toBe('spruthub-mcp-server');
  expect((await read(await post(rpc(2, 'tools/list')))).result.tools.map(tool => tool.name)).toEqual(toolNames);
  expect((await read(await post(call(3, 'hub.list')))).result.isError).toBeUndefined();
  expect((await read(await post(call(4, 'accessory.list')))).result.isError).toBe(true);
  expect(hub.clients.size).toBe(1);
  for (let request = 0; request < 114; request++) {
    expect((await post(initialize, { Authorization: '' })).status).toBe(401);
  }
  expect((await post(initialize)).status).toBe(429);
  const closed = once([...hub.clients][0], 'close');
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  expect(await exited).toEqual([0, null]);
  await closed;
  expect(logs()).not.toContain(hubToken);
  expect(logs()).not.toContain(token);
}, 10_000);
