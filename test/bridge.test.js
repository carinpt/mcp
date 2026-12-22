'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BRIDGE = path.join(__dirname, '..', 'bin', 'carin-mcp.js');
const BIG = 'x'.repeat(1_500_000);

/** A stand-in for the CarIn.pt server. Behaviour is chosen by the method name. */
function fakeServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const message = JSON.parse(body);
      seen.push({ headers: req.headers, message });
      const json = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(payload === undefined ? '' : JSON.stringify(payload));
      };
      const sse = (text) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(text);
      };
      if (Array.isArray(message)) {
        if (message.some((m) => m && m.method === 'refuse-batch')) {
          return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'empty batch' } });
        }
        return json(200, message.filter((m) => m && m.id !== undefined).map((m) => ({ jsonrpc: '2.0', id: m.id, result: {} })));
      }
      if (message.id === undefined) return json(202);
      const id = message.id;
      switch (message.method) {
        case 'initialize':
          return json(200, { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } });
        case 'refuse':
          return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'unsupported version' } });
        case 'not-jsonrpc':
          return json(404, { error: 'not_found', message: 'no such endpoint' });
        case 'sse-two':
          return sse(`data: {"jsonrpc":"2.0",\ndata: "method":"notifications/progress"}\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: { via: 'sse' } })}\n\n`);
        case 'sse-empty':
          return sse(': keep-alive\n\n');
        case 'big':
          return json(200, { jsonrpc: '2.0', id, result: { big: BIG } });
        default:
          return json(200, { jsonrpc: '2.0', id, result: { method: message.method } });
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/mcp` })),
  );
}

/** Start the bridge; send lines and wait for answers instead of sleeping a fixed time. */
function bridge(url, env = {}) {
  const child = spawn(process.execPath, [BRIDGE], { env: { ...process.env, CARIN_MCP_URL: url, ...env } });
  let buffer = '';
  let err = '';
  const lines = [];
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      lines.push(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
    for (const w of [...waiters]) if (lines.length >= w.n) { waiters.splice(waiters.indexOf(w), 1); w.resolve(); }
  });
  child.stderr.on('data', (d) => (err += d));
  const closed = new Promise((resolve) => child.on('close', resolve));
  return {
    send: (message) => child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`),
    waitFor: (n, ms = 5000) =>
      new Promise((resolve, reject) => {
        if (lines.length >= n) return resolve();
        const w = { n, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error(`expected ${n} lines, got ${lines.length}`)), ms).unref();
      }),
    end: async () => {
      child.stdin.end();
      await closed;
      return { out: lines.map((l) => JSON.parse(l)), err };
    },
  };
}

test('forwards a request and writes the answer as one JSON line', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const { out } = await b.end();
  server.close();
  assert.deepEqual(out, [{ jsonrpc: '2.0', id: 1, result: { method: 'tools/list' } }]);
});

test('a notification produces no output', async () => {
  const { server, seen, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const { out } = await b.end();
  server.close();
  assert.equal(seen.length, 1);
  assert.deepEqual(out, []);
});

test('the version negotiated in initialize is sent on later calls, not before', async () => {
  const { server, seen, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await b.waitFor(1);
  b.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await b.waitFor(2);
  await b.end();
  server.close();
  assert.equal(seen[0].headers['mcp-protocol-version'], undefined);
  assert.equal(seen[1].headers['mcp-protocol-version'], '2025-06-18');
});

test('without a handshake, a version stated in _meta is forwarded so the server can refuse it', async () => {
  const { server, seen, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } });
  await b.end();
  server.close();
  assert.equal(seen[0].headers['mcp-protocol-version'], '2026-07-28');
});

test('stdout carries JSON only; diagnostics go to stderr', async () => {
  const b = bridge('http://127.0.0.1:9/mcp', { CARIN_MCP_TIMEOUT_MS: '2000' });
  b.send({ jsonrpc: '2.0', id: 5, method: 'ping' });
  const { out, err } = await b.end();
  assert.equal(out.length, 1, 'exactly one answer');
  assert.match(err, /request failed/);
});

test('an unreachable server is a JSON-RPC error for that request, not a crash', async () => {
  const b = bridge('http://127.0.0.1:9/mcp', { CARIN_MCP_TIMEOUT_MS: '2000' });
  b.send({ jsonrpc: '2.0', id: 'a', method: 'ping' });
  const { out } = await b.end();
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'a');
  assert.equal(out[0].error.code, -32603);
  assert.match(out[0].error.message, /unreachable/);
});

test('broken JSON from the client is answered with a parse error and nothing is sent upstream', async () => {
  const { server, seen, url } = await fakeServer();
  const b = bridge(url);
  b.send('{not json');
  const { out } = await b.end();
  server.close();
  assert.equal(seen.length, 0);
  assert.equal(out.length, 1);
  assert.equal(out[0].error.code, -32700);
});

test('a refusal with id null gets the request id back', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 7, method: 'refuse' });
  const { out } = await b.end();
  server.close();
  assert.equal(out.length, 1);
  assert.equal(out[0].error.code, -32600, 'the refusal itself must come through');
  assert.equal(out[0].id, 7);
});

test('a batch refused with a single id-null error answers every waiting id', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send([{ jsonrpc: '2.0', id: 1, method: 'refuse-batch' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
  const { out } = await b.end();
  server.close();
  assert.deepEqual(out.map((m) => m.id).sort(), [1, 2]);
  for (const m of out) assert.equal(m.error.code, -32600);
});

test('a batch with a null item keeps the real answers', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send([null, { jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }]);
  const { out } = await b.end();
  server.close();
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].map((m) => m.id), [1]);
  assert.ok(out[0][0].result, 'the server answer, not an unreachable error');
});

test('an answer that is not JSON-RPC becomes an error for the request, with its message', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 3, method: 'not-jsonrpc' });
  const { out } = await b.end();
  server.close();
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 3);
  assert.match(out[0].error.message, /HTTP 404: no such endpoint/);
});

test('server-sent events: multi-line data is joined and each event is its own line', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 9, method: 'sse-two' });
  const { out } = await b.end();
  server.close();
  assert.equal(out.length, 2);
  assert.equal(out[0].method, 'notifications/progress');
  assert.deepEqual(out[1], { jsonrpc: '2.0', id: 9, result: { via: 'sse' } });
});

test('an event stream with no answer still answers the request', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 4, method: 'sse-empty' });
  const { out } = await b.end();
  server.close();
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 4);
  assert.ok(out[0].error);
});

test('a large final answer is written out in full before the process ends', async () => {
  const { server, url } = await fakeServer();
  const b = bridge(url);
  b.send({ jsonrpc: '2.0', id: 1, method: 'big' });
  const { out } = await b.end();
  server.close();
  assert.equal(out.length, 1);
  assert.equal(out[0].result.big.length, BIG.length);
});
