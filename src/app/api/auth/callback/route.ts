import { dispatchRagAuthRequest } from '@/lib/security/auth-entry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return dispatchRagAuthRequest('callback', request);
}
