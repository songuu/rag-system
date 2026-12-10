import { handlePublicationPreview } from '@/lib/documents/publication-preview-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request, context: { params: Promise<{ corpusId: string }> }) {
  return handlePublicationPreview(request, (await context.params).corpusId);
}
