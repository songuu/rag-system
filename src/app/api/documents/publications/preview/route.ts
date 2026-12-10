import { handlePublicationPreview } from '@/lib/documents/publication-preview-http';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  return handlePublicationPreview(request);
}
