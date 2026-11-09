'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node preload must run as CommonJS before Next starts. */

// This hook runs only in the Next dev server child, before Next handles routes.
if (process.env.NEXT_PRIVATE_WORKER === '1' && /^\d+$/.test(process.env.RAG_DEV_DIAGNOSTICS_PORT || '')) {
  const http = require('node:http');
  const fs = require('node:fs');
  const path = require('node:path');
  const builtins = new Set(require('node:module').builtinModules.map(name => name.replace(/^node:/, '')));
  const root = process.env.RAG_DEV_DIAGNOSTICS_ROOT;
  const token = process.env.RAG_DEV_DIAGNOSTICS_TOKEN;
  function emitDiagnostic(event) {
    if (token) process.stdout.write(`[rag-dev-request] ${JSON.stringify({ token, ...event })}\n`);
  }
  const routes = [];
  function collect(directory, parts) {
    let children;
    try { children = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    if (children.some(child => child.isFile() && /^route\.[cm]?[jt]sx?$/.test(child.name))) routes.push(parts);
    for (const child of children) if (child.isDirectory() && !child.name.startsWith('(') && !child.name.startsWith('@')) {
      collect(path.join(directory, child.name), [...parts, child.name]);
    }
  }
  if (root) collect(path.join(root, 'src', 'app', 'api'), []);
  const originalError = console.error;
  console.error = function(...args) {
    try { for (const error of args) {
      if (!(error instanceof Error)) continue;
      const name = ['Error', 'SyntaxError', 'TypeError', 'RangeError', 'ReferenceError', 'URIError', 'EvalError', 'AggregateError'].includes(error.name) ? error.name : 'Error';
      const reason = name === 'SyntaxError' && error.message === 'Unexpected end of JSON input' ? 'unexpected-end-json' : undefined;
      const frames = [];
      const stack = String(error.stack || '');
      const header = `${error.name}${error.message ? `: ${error.message}` : ''}`;
      // Multiline messages can look like stack frames; discard the complete
      // header before interpreting any locations.
      const frameLines = stack.startsWith(header) ? stack.slice(header.length).split('\n').slice(1, 51) : [];
      for (const line of frameLines) {
        const normalized = line.replaceAll('\\', '/').replaceAll(String(root || '').replaceAll('\\', '/') + '/', '')
          .replace(/webpack-internal:\/\/\/\([^)]*\)\/\.\//g, '');
        if (/^\s*at JSON\.parse \(<anonymous>\)/.test(normalized)) { frames.push('JSON.parse (<anonymous>)'); continue; }
        const match = /(?:\(|at\s+)((?:node_modules|src|scripts|node:)[\w./:@+()-]*):(\d+):(\d+)\)?/.exec(normalized);
        if (!match || match[1].split('/').includes('..')) continue;
        if (match[1].startsWith('node:')) {
          if (!builtins.has(match[1].slice(5))) continue;
        } else if (!root || !fs.existsSync(path.join(root, match[1]))) continue;
        frames.push(`${match[1]}:${match[2]}:${match[3]}`);
      }
      emitDiagnostic({ type: 'error', name, reason, frames });
    } } catch { /* Diagnostics must never change application error handling. */ }
    return originalError.apply(this, args);
  };
  function safePath(raw) {
    const segments = String(raw || '').split('?')[0].split('/').filter(Boolean);
    if (!['api', 'rag-api'].includes(segments[0])) return '/[redacted]';
    const tail = segments.slice(1);
    const matched = routes.find(route => route.length === tail.length && route.every((part, i) => part.startsWith('[') || part === tail[i]));
    return matched ? `/${segments[0]}/${matched.join('/')}` : '/[redacted]';
  }
  const original = http.Server.prototype.emit;
  http.Server.prototype.emit = function(event, ...args) {
    try { if (event === 'request') {
      const [request, response] = args;
      if (request?.socket?.localPort === Number(process.env.RAG_DEV_DIAGNOSTICS_PORT)) {
        const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(request.method) ? request.method : 'UNKNOWN';
        const route = safePath(request.url);
        response.once('finish', () => {
          try { if (response.statusCode >= 400) emitDiagnostic({ type: 'request', method, path: route, status: response.statusCode }); }
          catch { /* Request delivery takes precedence over diagnostics. */ }
        });
      }
    } } catch { /* Diagnostic collection must not change request handling. */ }
    return original.call(this, event, ...args);
  };
}
