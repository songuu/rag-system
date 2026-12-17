'use client';

import { useCallback, useMemo, useState } from 'react';
import { useRagSwr } from '@/lib/rag/use-rag-swr';

export interface LiveContextBadgeData {
  totalTokens: number;
  cacheHitRatio: number;
  requestCount: number;
  prefixDriftCount: number;
}

interface SessionDissectionResponse {
  success?: boolean;
  dissection?: {
    totalTokensConsumed?: number;
    cumulativeCacheHitRatio?: number;
    turnTimeline?: unknown[];
  };
  askMeta?: {
    requestCount?: number;
    prefixDriftCount?: number;
  };
}

/**
 * SWR-backed live context badge for the home workspace.
 * Automatically deduplicates concurrent refreshes and stops polling permanently
 * if the legacy compression endpoint responds 404/410 in production.
 */
export function useLiveContextBadge(input: {
  sessionId: string;
  enabled: boolean;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const key = input.enabled && !unavailable
    ? `/rag-api/context-management/compression?action=session-dissection&sessionId=${encodeURIComponent(input.sessionId)}`
    : null;

  const { data, mutate } = useRagSwr<SessionDissectionResponse>(key, {
    dedupingInterval: 2_000,
    onError(error) {
      if (error.status === 410 || error.status === 404) {
        setUnavailable(true);
      }
    },
  });

  const liveContextBadge = useMemo<LiveContextBadgeData | null>(() => {
    if (!data?.success || !data.dissection) return null;
    return {
      totalTokens: data.dissection.totalTokensConsumed ?? 0,
      cacheHitRatio: data.dissection.cumulativeCacheHitRatio ?? 0,
      requestCount: data.askMeta?.requestCount ?? data.dissection.turnTimeline?.length ?? 0,
      prefixDriftCount: data.askMeta?.prefixDriftCount ?? 0,
    };
  }, [data]);

  const refreshLiveContextBadge = useCallback(() => {
    if (!input.enabled || unavailable) return;
    void mutate();
  }, [input.enabled, mutate, unavailable]);

  return { liveContextBadge, refreshLiveContextBadge };
}
