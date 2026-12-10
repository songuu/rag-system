import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { createMcpAdmission } from '@/lib/mcp/admission';
import { readMcpRequestBody } from '@/lib/mcp/request-body';
import { isRecord, MCP_PROTOCOL_VERSION, MCP_PROTOCOL_VERSIONS, parseSearchArguments,
  projectSearchResults, RETRIEVAL_TOOL } from '@/lib/mcp/retrieval-contract';
import { RagSecurityError, resolveRagSecurityContext } from '@/lib/security/request-context';
import { RequestValidationError } from '@/lib/security/request-validation';

export const runtime = 'nodejs';
const admit = createMcpAdmission();
type RpcId = string | number | null;

export async function POST(request: Request) {
  const requestId = randomUUID();
  let id: RpcId = null;
  let release: (() => void) | undefined;
  try {
    const security = await authorize(request);
    if (request.signal.aborted) return transportError(499, requestId);
    if (!hasMediaType(request.headers.get('accept'), 'application/json')
      || !hasMediaType(request.headers.get('accept'), 'text/event-stream')) return transportError(406, requestId);
    if (!hasMediaType(request.headers.get('content-type'), 'application/json')) return transportError(415, requestId);
    const version = request.headers.get('mcp-protocol-version') ?? '2025-03-26';
    if (!MCP_PROTOCOL_VERSIONS.some(item => item === version)) return transportError(400, requestId);
    release = admit(security.apiCredentialId!) ?? undefined;
    if (!release) return transportError(429, requestId);
    const raw = await readMcpRequestBody(request);
    if (request.signal.aborted) return transportError(499, requestId);
    const hasId = Object.hasOwn(raw, 'id');
    if (raw.jsonrpc !== '2.0' || typeof raw.method !== 'string' || raw.method.length > 128
      || Object.hasOwn(raw, 'result') || Object.hasOwn(raw, 'error')
      || raw.params !== undefined && !isRecord(raw.params)
      || hasId && !(typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 128
        || typeof raw.id === 'number' && Number.isSafeInteger(raw.id))) {
      return rpcError(null, -32600, 'Invalid request.', requestId, 400);
    }
    id = hasId ? raw.id as string | number : null;
    if (!hasId) {
      // There are no server-initiated requests or cross-request cancellation
      // registries in this stateless transport. Unknown notifications are ignored.
      if (!raw.method.startsWith('notifications/')) return transportError(400, requestId);
      return new Response(null, { status: 202, headers: headers(requestId) });
    }
    const params = raw.params ?? {};
    if (raw.method === 'initialize') {
      if (typeof params.protocolVersion !== 'string' || !isRecord(params.capabilities)
        || !isRecord(params.clientInfo) || typeof params.clientInfo.name !== 'string'
        || typeof params.clientInfo.version !== 'string') return rpcError(id, -32602, 'Invalid initialization parameters.', requestId);
      return rpcResult(id, { protocolVersion: MCP_PROTOCOL_VERSIONS.some(v => v === params.protocolVersion) ? params.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} }, serverInfo: { name: 'rag-retrieval', version: '1.0.0' } }, requestId);
    }
    if (raw.method === 'ping') return rpcResult(id, {}, requestId);
    if (raw.method === 'tools/list') {
      if (Object.keys(params).some(key => key !== '_meta')) return rpcError(id, -32602, 'Pagination is not available.', requestId);
      return rpcResult(id, { tools: [RETRIEVAL_TOOL] }, requestId);
    }
    if (raw.method !== 'tools/call') return rpcError(id, -32601, 'Method not found.', requestId);
    if (params.name !== RETRIEVAL_TOOL.name || Object.keys(params).some(key => !['name', 'arguments', '_meta'].includes(key))) {
      return rpcError(id, -32602, 'Unknown tool or invalid call parameters.', requestId);
    }
    const args = parseSearchArguments(params.arguments);
    if (!args) return toolFailure(id, 'Provide query (1–2000 characters) and optional limit (1–20). Other arguments are unsupported.', requestId);

    // The canonical search endpoint rechecks the original credential and current
    // membership immediately before execution. Client scope/tuning never crosses.
    const { POST: search } = await import('@/app/api/document-search/route');
    const native = await search(new NextRequest(new URL('/api/document-search', request.url), {
      method: 'POST', signal: request.signal, headers: {
        authorization: request.headers.get('authorization')!, 'content-type': 'application/json',
        accept: 'application/json', 'x-request-id': requestId,
        'x-rag-workspace-id': security.tenantId, 'x-rag-corpus-id': security.corpusId,
      }, body: JSON.stringify({ query: args.query, corpusId: security.corpusId }),
    }));
    if (request.signal.aborted) return transportError(499, requestId);
    if ([401, 403, 404].includes(native.status)) return transportError(native.status, requestId);
    if (!native.ok) return toolFailure(id, 'Search unavailable or knowledge base changed. Retry later.', requestId);
    const nativeBody: unknown = await native.json();
    if (request.signal.aborted) return transportError(499, requestId);
    const projected = projectSearchResults(nativeBody, args.limit);
    return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(projected) }],
      ...(version === '2025-03-26' ? {} : { structuredContent: projected }), isError: false }, requestId);
  } catch (error) {
    if (request.signal.aborted) return transportError(499, requestId);
    if (error instanceof RagSecurityError) return transportError(error.status, requestId);
    if (error instanceof RequestValidationError) {
      if ([408, 413, 499].includes(error.status)) return transportError(error.status, requestId);
      return rpcError(null, error.code === 'INVALID_JSON' ? -32700 : -32600, 'Invalid JSON-RPC request.', requestId, 400);
    }
    return id === null ? transportError(503, requestId) : toolFailure(id, 'Search service returned an invalid response. Retry later.', requestId);
  } finally { release?.(); }
}

async function authorize(request: Request) {
  // Origin is checked against administrator configuration, never Host or a
  // caller-provided URL. API credentials remain mandatory without an Origin.
  const origin = request.headers.get('origin');
  if (origin !== null) {
    let allowed = false;
    try {
      const publicUrl = new URL(process.env.RAG_AUTH_PUBLIC_URL ?? '');
      allowed = ['https:', 'http:'].includes(publicUrl.protocol) && origin === publicUrl.origin;
    } catch { /* Missing public URL cannot authorize a browser origin. */ }
    if (!allowed) throw new RagSecurityError({ code: 'RAG_CSRF_FORBIDDEN', status: 403, message: 'Origin denied.', requestId: '' });
  }
  if (!request.headers.has('authorization')) {
    throw new RagSecurityError({ code: 'RAG_AUTH_REQUIRED', status: 401, message: 'Credential required.', requestId: '' });
  }
  const security = await resolveRagSecurityContext(request, { capability: 'query' });
  if (security.accessMode !== 'oidc' || !security.apiCredentialId
    || process.env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() !== 'active') {
    throw new RagSecurityError({ code: 'RAG_AUTH_UNAVAILABLE', status: 503, message: 'MCP unavailable.', requestId: '' });
  }
  return security;
}

async function unsupported(request: Request) {
  const requestId = randomUUID();
  try { await authorize(request); return transportError(405, requestId); }
  catch (error) { return transportError(error instanceof RagSecurityError ? error.status : 503, requestId); }
}
export const GET = unsupported;
export const DELETE = unsupported;
export const HEAD = unsupported;
export const OPTIONS = unsupported;
export const PUT = unsupported;
export const PATCH = unsupported;

function hasMediaType(value: string | null, type: string) {
  return value?.split(',').some(item => {
    const [media, ...parameters] = item.trim().toLowerCase().split(';');
    return media === type && !parameters.some(parameter => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(parameter));
  }) ?? false;
}
function headers(requestId: string) { return new Headers({ 'cache-control': 'no-store', 'x-request-id': requestId }); }
function rpcResult(id: RpcId, result: unknown, requestId: string) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: headers(requestId) });
}
function rpcError(id: RpcId, code: number, message: string, requestId: string, status = 200) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers: headers(requestId) });
}
function toolFailure(id: RpcId, message: string, requestId: string) {
  return rpcResult(id, { content: [{ type: 'text', text: message }], isError: true }, requestId);
}
function transportError(status: number, requestId: string) {
  const safe = [400, 401, 403, 404, 405, 406, 408, 413, 415, 429, 499, 503].includes(status) ? status : 503;
  const responseHeaders = headers(requestId);
  if (safe === 401) responseHeaders.set('www-authenticate', 'Bearer realm="rag-mcp"');
  if (safe === 405) responseHeaders.set('allow', 'POST');
  if (safe === 429) responseHeaders.set('retry-after', '60');
  return Response.json({ error: { message: 'MCP request rejected.', status: safe } }, { status: safe, headers: responseHeaders });
}
