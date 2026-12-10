import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { computePercentile, evaluateCommercialLoadGate } = await import('../src/lib/rag/eval/commercial-gate-evaluator.ts');

export async function runLoadProfile(options) {
  const concurrency = Math.max(1, Number(options.concurrency ?? 4));
  const totalRequests = Math.max(1, Number(options.totalRequests ?? 20));
  const retrievalLatencies = [];
  const e2eLatencies = [];
  const ttftLatencies = [];
  let failed = 0;

  let nextIndex = 0;
  async function worker() {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= totalRequests) break;
      const started = performance.now();
      try {
        const res = await options.executeRequest(idx);
        const elapsed = performance.now() - started;
        if (typeof res.retrievalMs === 'number' && Number.isFinite(res.retrievalMs)) {
          retrievalLatencies.push(res.retrievalMs);
        }
        if (typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs)) {
          ttftLatencies.push(res.ttftMs);
        }
        e2eLatencies.push(typeof res.e2eMs === 'number' && Number.isFinite(res.e2eMs) ? res.e2eMs : elapsed);
        if (!res.ok) failed += 1;
      } catch {
        failed += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, totalRequests) }, () => worker()));

  const percentileOrNull = (arr, pct) => (arr.length > 0 ? computePercentile(arr, pct) : null);

  const observation = {
    nonInjectedTotalRequests: totalRequests,
    nonInjectedFailedRequests: failed,
    retrievalP95Ms: percentileOrNull(retrievalLatencies, 95),
    e2eP95Ms: percentileOrNull(e2eLatencies, 95),
    nonStrictTtftP95Ms: percentileOrNull(ttftLatencies, 95),
    coldStartP95Ms: options.coldStartP95Ms ?? null,
    single10MbPdfToSearchableP95Ms: options.single10MbPdfToSearchableP95Ms ?? null,
    full1000DocIngestMs: options.full1000DocIngestMs ?? null,
    scannedPdfOcrLatencyP95Ms: options.scannedPdfOcrLatencyP95Ms ?? null,
    durationMinutes: Number(options.durationMinutes ?? 0),
    concurrency,
    corpusDocumentCount: Number(options.corpusDocumentCount ?? 0),
    corpusChunkCount: Number(options.corpusChunkCount ?? 0),
    revokedDocumentPercent: Number(options.revokedDocumentPercent ?? 0),
  };

  return {
    profile: options.profile ?? 'dry-run',
    latencyPercentilesMs: {
      retrievalP50: percentileOrNull(retrievalLatencies, 50),
      retrievalP95: observation.retrievalP95Ms,
      ttftP95: observation.nonStrictTtftP95Ms,
      e2eP50: percentileOrNull(e2eLatencies, 50),
      e2eP95: observation.e2eP95Ms,
      e2eP99: percentileOrNull(e2eLatencies, 99),
    },
    gate: evaluateCommercialLoadGate(observation),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes('--dry-run') || !process.env.RAG_LOAD_TARGET_URL;
  const result = await runLoadProfile({
    profile: dryRun ? 'local-dry-run' : 'http-live',
    concurrency: Number(process.env.RAG_LOAD_CONCURRENCY ?? (dryRun ? 4 : 10)),
    totalRequests: Number(process.env.RAG_LOAD_REQUESTS ?? (dryRun ? 16 : 100)),
    durationMinutes: Number(process.env.RAG_LOAD_DURATION_MINUTES ?? 0),
    corpusDocumentCount: Number(process.env.RAG_LOAD_CORPUS_DOCS ?? 0),
    corpusChunkCount: Number(process.env.RAG_LOAD_CORPUS_CHUNKS ?? 0),
    revokedDocumentPercent: Number(process.env.RAG_LOAD_REVOKED_PCT ?? 0),
    executeRequest: async idx => {
      if (dryRun) {
        await new Promise(resolve => setTimeout(resolve, 2));
        return { ok: true, retrievalMs: 12 + (idx % 5), ttftMs: 25 + (idx % 7), e2eMs: 45 + (idx % 9) };
      }
      const res = await fetch(process.env.RAG_LOAD_TARGET_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(process.env.RAG_LOAD_AUTH_HEADER ? { authorization: process.env.RAG_LOAD_AUTH_HEADER } : {}),
        },
        body: JSON.stringify({ question: `Load probe question #${idx}` }),
      });
      const timing = res.headers.get('server-timing') ?? '';
      const retrievalMatch = /(?:^|,\s*)retrieval;dur=([0-9]+(?:\.[0-9]+)?)/i.exec(timing);
      let retrievalMs = retrievalMatch ? Number(retrievalMatch[1]) : null;
      try {
        const body = await res.json();
        if (retrievalMs === null && typeof body?.retrievalDetails?.searchTime === 'number') {
          retrievalMs = body.retrievalDetails.searchTime;
        }
      } catch {
        // Non-JSON responses keep retrievalMs as measured from headers (or null).
      }
      return { ok: res.ok, retrievalMs, ttftMs: null };
    },
  });
  console.log(JSON.stringify(result, null, 2));
}
