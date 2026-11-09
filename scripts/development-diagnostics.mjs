import { appendFile, stat, writeFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const ANSI = /\x1b\[[0-9;]*m/g;
const MARKER = '[rag-dev-request] ';

// Persist only recognizable stack locations, not arbitrary application messages.
function safeFrame(line) {
  const match = /^\s*at\s+((?:async\s+)?[\w.$<>\[\]]+)\s+\((<anonymous>|(?:node_modules|src|scripts|node:)[\w./:@+()-]*:\d+:\d+)\)/.exec(line);
  if (match) return `    at ${match[1]} (${match[2]})`;
  const location = /^\s*at\s+((?:node_modules|src|scripts|node:)[\w./:@+()-]*:\d+:\d+)/.exec(line);
  return location ? `    at ${location[1]}` : null;
}

function sanitizedLine(raw, routes, root, token) {
  const line = raw.replace(ANSI, '');
  if (line.startsWith(MARKER) && token) {
    try {
      const entry = JSON.parse(line.slice(MARKER.length));
      if (entry.token !== token) return null;
      if (entry.type === 'request') {
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'UNKNOWN'].includes(entry.method) || !Number.isInteger(entry.status) || entry.status < 400 || entry.status > 599) return null;
        return `${entry.method} ${routes.includes(entry.path) ? entry.path : '/[redacted]'} ${entry.status}`;
      }
      if (entry.type === 'error' && ['Error', 'SyntaxError', 'TypeError', 'RangeError', 'ReferenceError', 'URIError', 'EvalError', 'AggregateError'].includes(entry.name)) {
        const name = entry.name === 'SyntaxError' && entry.reason === 'unexpected-end-json' ? 'SyntaxError: Unexpected end of JSON input' : entry.name;
        const frames = Array.isArray(entry.frames) ? entry.frames.map(frame => safeFrame(`    at ${frame}`)).filter(Boolean).slice(0, 50) : [];
        return [name, ...frames].join('\n');
      }
    } catch { return null; }
  }
  return null;
}

export function collectDiagnosticRoutes(root) {
  const routes = [];
  function collect(dir, parts) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some(entry => entry.isFile() && /^route\.[cm]?[jt]sx?$/.test(entry.name))) {
      for (const prefix of ['api', 'rag-api']) routes.push(`/${prefix}/${parts.join('/')}`);
    }
    for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith('(') && !entry.name.startsWith('@')) collect(path.join(dir, entry.name), [...parts, entry.name]);
  }
  collect(path.join(root, 'src', 'app', 'api'), []);
  return routes;
}

export function createDevelopmentDiagnostics({ file, routes = [], root = process.cwd(), token, maxBytes = 1024 * 1024, warn = console.warn, forward = () => {} }) {
  const streams = new Map();
  let writes = Promise.resolve();
  let failed = false;
  let closed = false;
  let queued = 0;
  let overflowWarned = false;
  const ownEvent = line => {
    if (!token || !line.startsWith(MARKER)) return false;
    try { return JSON.parse(line.slice(MARKER.length)).token === token; } catch { return false; }
  };
  const record = line => {
    const safe = sanitizedLine(line, routes, root, token);
    if (!safe || failed) return;
    if (queued >= 256) {
      if (!overflowWarned) { overflowWarned = true; warn('开发诊断写入过慢，部分事件未记录。'); }
      return;
    }
    queued++;
    const entry = `${new Date().toISOString()} ${safe}\n`;
    writes = writes.then(async () => {
      if (failed) { queued--; return; }
      try {
        const size = await stat(file).then(value => value.size, error => error.code === 'ENOENT' ? 0 : Promise.reject(error));
        if (size + Buffer.byteLength(entry) > maxBytes) await writeFile(file, '', { mode: 0o600 });
        await appendFile(file, entry, { mode: 0o600 });
      } catch {
        failed = true;
        warn('开发诊断日志写入失败；开发服务将继续运行。');
      } finally { queued--; }
    });
  };
  const consume = (name, chunk, end = false) => {
    const state = streams.get(name) || { decoder: new StringDecoder('utf8'), pending: '' };
    streams.set(name, state);
    state.pending += end ? state.decoder.end() : state.decoder.write(chunk);
    const lines = state.pending.split(/\r?\n/);
    state.pending = lines.pop();
    for (const line of lines) { record(line); if (!ownEvent(line)) forward(name, `${line}\n`); }
    // Bound memory if a child emits a very long line without a newline.
    if (state.pending.length > 16_384) { if (!state.pending.startsWith(MARKER)) forward(name, state.pending); state.pending = ''; }
    if (end && state.pending) {
      record(state.pending);
      const partialOwnEvent = token && state.pending.startsWith(`${MARKER}{"token":"${token}"`);
      if (!ownEvent(state.pending) && !partialOwnEvent) forward(name, state.pending);
      state.pending = '';
    }
  };
  return {
    write(name, chunk) { if (!closed) consume(name, chunk); },
    async close() {
      if (!closed) { closed = true; for (const name of streams.keys()) consume(name, null, true); }
      await writes;
    },
  };
}
