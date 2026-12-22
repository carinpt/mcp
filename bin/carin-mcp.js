#!/usr/bin/env node
/*
 * carin-mcp — a stdio bridge to the CarIn.pt MCP server.
 *
 * The server itself is remote (https://carin.pt/mcp, streamable HTTP) and
 * stateless. Some MCP clients can only start a local process and talk to it
 * over stdin/stdout; this bridge is that process. It forwards every JSON-RPC
 * message unchanged and writes the answer back. It adds nothing, stores
 * nothing and sends nothing except what the client sent.
 *
 * Rules the bridge keeps:
 *   - stdout carries JSON-RPC only, one message per line; diagnostics go to stderr;
 *   - a notification (no id) never produces output;
 *   - every request with an id gets exactly one answer, even when the network,
 *     a proxy or the server fails — a client must never wait forever;
 *   - the protocol version is forwarded: the one negotiated in `initialize`,
 *     or the one a client states in a request's `_meta`.
 */
'use strict';

const readline = require('node:readline');
const { version: VERSION } = require('../package.json');

const ENDPOINT = process.env.CARIN_MCP_URL || 'https://carin.pt/mcp';
const TIMEOUT_MS = Number(process.env.CARIN_MCP_TIMEOUT_MS || 30000);

const PARSE_ERROR = -32700;
const INTERNAL_ERROR = -32603;

let negotiatedVersion = null;

function log(message) {
  process.stderr.write(`[carin-mcp] ${message}\n`);
}

function emit(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasId(message) {
  return isObject(message) && message.id !== undefined && message.id !== null;
}

function isJsonRpc(message) {
  return isObject(message) && message.jsonrpc === '2.0';
}

function errorReply(id, code, text) {
  return { jsonrpc: '2.0', id, error: { code, message: text } };
}

/** The requests in a message that are owed an answer. */
function idsOf(request) {
  return (Array.isArray(request) ? request : [request]).filter(hasId).map((item) => item.id);
}

/** A version the client states itself, e.g. in `params._meta`, when there was no handshake. */
function statedVersion(request) {
  for (const item of Array.isArray(request) ? request : [request]) {
    const meta = isObject(item) && isObject(item.params) && isObject(item.params._meta) ? item.params._meta : null;
    if (!meta) continue;
    for (const [key, value] of Object.entries(meta)) {
      if (/protocolversion$/i.test(key) && typeof value === 'string') return value;
    }
  }
  return null;
}

/** Split a server-sent events body into the JSON-RPC messages it carries. */
function parseEvents(text) {
  const messages = [];
  let data = [];
  const flush = () => {
    if (data.length) messages.push(JSON.parse(data.join('\n')));
    data = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (line === '') flush();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  flush();
  return messages;
}

async function post(request) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': `carin-mcp/${VERSION} (+https://carin.pt/)`,
  };
  const version = negotiatedVersion || statedVersion(request);
  if (version) headers['MCP-Protocol-Version'] = version;

  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers,
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  if (response.status === 202 && !text) return { status: 202, messages: [] };

  let messages;
  try {
    if ((response.headers.get('content-type') || '').includes('text/event-stream')) {
      messages = parseEvents(text);
    } else if (text) {
      // A batch answer stays one message: it goes back to the client as a batch.
      messages = [JSON.parse(text)];
    } else {
      messages = [];
    }
  } catch {
    throw new Error(`HTTP ${response.status}: the answer is not JSON`);
  }
  return { status: response.status, messages };
}

/**
 * Turn what the server sent into what the client is owed.
 *
 * - A JSON-RPC answer passes through. If the server could not read the id
 *   (a refusal with `id: null` or no id), the bridge did read it and puts it
 *   back — for every id in a batch.
 * - Anything that is not JSON-RPC (a proxy page, `{"detail": ...}`, an HTTP
 *   error body) becomes a JSON-RPC error for each waiting id.
 */
function answersFor(request, status, messages) {
  const waiting = idsOf(request);
  const out = [];
  for (const message of messages) {
    if (Array.isArray(message)) {
      const items = message.filter(isJsonRpc);
      if (items.length) out.push(items);
      continue;
    }
    if (!isJsonRpc(message)) {
      const detail = isObject(message) && (message.message || message.detail || message.error);
      const text = `HTTP ${status}: ${typeof detail === 'string' ? detail : 'not a JSON-RPC answer'}`;
      for (const id of waiting) out.push(errorReply(id, INTERNAL_ERROR, text));
      continue;
    }
    if ((message.id === null || message.id === undefined) && message.error && waiting.length) {
      for (const id of waiting) out.push({ ...message, id });
      continue;
    }
    out.push(message);
  }
  return out;
}

function rememberVersion(request, answers) {
  const requests = Array.isArray(request) ? request : [request];
  const flat = answers.flatMap((answer) => (Array.isArray(answer) ? answer : [answer]));
  for (const item of requests) {
    if (!isObject(item) || item.method !== 'initialize') continue;
    const answer = flat.find((a) => isObject(a) && a.id === item.id);
    if (answer && answer.result && answer.result.protocolVersion) {
      negotiatedVersion = answer.result.protocolVersion;
    }
  }
}

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    emit(errorReply(null, PARSE_ERROR, 'the message is not valid JSON'));
    return;
  }
  const waiting = idsOf(request);
  try {
    const { status, messages } = await post(request);
    const answers = answersFor(request, status, messages);
    rememberVersion(request, answers);
    for (const answer of answers) emit(answer);
    const answered = new Set(
      answers.flatMap((a) => (Array.isArray(a) ? a : [a])).filter(hasId).map((a) => a.id),
    );
    const missing = waiting.filter((id) => !answered.has(id));
    if (missing.length && status !== 202) {
      for (const id of missing) emit(errorReply(id, INTERNAL_ERROR, `HTTP ${status}: no answer for this request`));
    }
  } catch (error) {
    const reason = error && error.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS} ms` : String(error && error.message);
    log(`request failed: ${reason}`);
    for (const id of waiting) emit(errorReply(id, INTERNAL_ERROR, `CarIn.pt MCP server is unreachable: ${reason}`));
  }
}

function main() {
  const pending = new Set();
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    if (!line.trim()) return;
    const job = handle(line).finally(() => pending.delete(job));
    pending.add(job);
  });
  // No process.exit(): on macOS stdout to a pipe is asynchronous, and exiting
  // right after the last write can cut a large answer. The process ends by
  // itself once stdin is closed and every request has been answered.
  input.on('close', () => {
    Promise.allSettled([...pending]).then(() => {
      process.exitCode = 0;
    });
  });
  log(`bridging stdio to ${ENDPOINT}`);
}

main();
