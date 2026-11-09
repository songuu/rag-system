import { NextResponse } from 'next/server';
import { RagSecurityError } from './request-context';

/** Runtime responses depend on the current actor and must not enter shared caches. */
export function runtimeJson(body: unknown, init: ResponseInit = {}): NextResponse {
  const response = NextResponse.json(body, init);
  response.headers.set('cache-control', 'no-store');
  return response;
}

export function runtimeSecurityResponse(error: unknown): NextResponse | undefined {
  if (error instanceof RagSecurityError) {
    return runtimeJson({ success: false, ...error.toResponseBody() }, { status: error.status });
  }
}
