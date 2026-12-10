import { handleKnowledgeConfigRequest } from '@/lib/knowledge/config-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ corpusId: string }> };
export async function GET(request: Request, context: Context) {
  return handleKnowledgeConfigRequest('draft', (await context.params).corpusId, request);
}
export async function PUT(request: Request, context: Context) {
  return handleKnowledgeConfigRequest('draft', (await context.params).corpusId, request);
}
