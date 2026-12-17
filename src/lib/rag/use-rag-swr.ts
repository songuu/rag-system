'use client';

import useSWR, { type SWRConfiguration, type SWRResponse } from 'swr';
import { ragAuthFetch } from '@/lib/security/auth-client';

export class RagSwrFetchError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = 'RagSwrFetchError';
    this.status = status;
    this.body = body;
  }
}

export async function ragSwrJsonFetcher<T>(url: string): Promise<T> {
  const response = await ragAuthFetch(url, { method: 'GET' });
  const contentType = response.headers?.get?.('content-type')
    || (typeof response.json === 'function' ? 'application/json' : '');
  const body: unknown = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : await response.text().catch(() => '');

  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body && typeof (body as Record<string, unknown>).error === 'string'
        ? String((body as Record<string, unknown>).error)
        : `Request failed with status ${response.status}`;
    throw new RagSwrFetchError(response.status, message, body);
  }
  return body as T;
}

/**
 * Shared authenticated SWR hook providing request deduplication, stale-while-revalidate
 * caching, and error retry suppression on 4xx authorization/validation responses.
 */
export function useRagSwr<T>(
  key: string | null,
  config?: SWRConfiguration<T, RagSwrFetchError>
): SWRResponse<T, RagSwrFetchError> {
  return useSWR<T, RagSwrFetchError>(key, ragSwrJsonFetcher, {
    revalidateOnFocus: false,
    dedupingInterval: 3_000,
    shouldRetryOnError: error =>
      typeof error?.status === 'number' && (error.status >= 500 || error.status === 429),
    ...config,
  });
}
