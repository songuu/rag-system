import { handleKnowledgeConfigRequest } from '@/lib/knowledge/config-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request, context: { params: Promise<{ corpusId: string }> }) {
  return handleKnowledgeConfigRequest('active', (await context.params).corpusId, request);
}
export async function POST(request: Request, context: { params: Promise<{ corpusId: string }> }) {
  return handleKnowledgeConfigRequest('initialize', (await context.params).corpusId, request);
}
