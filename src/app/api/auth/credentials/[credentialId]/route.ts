import { dispatchRagAuthRequest } from '@/lib/security/auth-entry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(request: Request, context: { params: Promise<{ credentialId: string }> }): Promise<Response> {
  const { credentialId } = await context.params;
  return dispatchRagAuthRequest('credential', request, credentialId);
}
