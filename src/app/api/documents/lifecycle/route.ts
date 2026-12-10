import { createPublicationLifecycleHttpHandler } from '@/lib/documents/publication-lifecycle-http';
import { createPublicationLifecycleRuntimeDependencies } from '@/lib/documents/publication-lifecycle-runtime';
export const runtime = 'nodejs';
export async function GET(request: Request): Promise<Response> {
    return createPublicationLifecycleHttpHandler(createPublicationLifecycleRuntimeDependencies())(request);
}
export async function POST(request: Request): Promise<Response> {
    return createPublicationLifecycleHttpHandler(createPublicationLifecycleRuntimeDependencies())(request);
}
