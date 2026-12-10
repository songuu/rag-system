import { handleKnowledgeConfigRequest } from '@/lib/knowledge/config-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request, context: { params: Promise<{ corpusId: string }> }) {
  return handleKnowledgeConfigRequest('revisions', (await context.params).corpusId, request);
}
