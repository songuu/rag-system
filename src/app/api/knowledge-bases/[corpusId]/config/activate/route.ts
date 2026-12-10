import { handleKnowledgeConfigRequest } from '@/lib/knowledge/config-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request, context: { params: Promise<{ corpusId: string }> }) {
  return handleKnowledgeConfigRequest('activate', (await context.params).corpusId, request);
}
