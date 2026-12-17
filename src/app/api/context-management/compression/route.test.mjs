import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'next/server') return next('next/server.js', context);
    if (specifier.startsWith('@/')) {
      const base = path.resolve('src', specifier.slice(2));
      try {
        return next(pathToFileURL(`${base}.ts`).href, context);
      } catch {
        return next(pathToFileURL(path.join(base, 'index.ts')).href, context);
      }
    }
    try {
      return next(specifier, context);
    } catch (error) {
      if (
        error?.code === 'ERR_MODULE_NOT_FOUND'
        && (specifier.startsWith('./') || specifier.startsWith('../'))
        && !/\.[a-z]+$/i.test(specifier)
      ) {
        return next(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { GET, POST, DELETE } = await import('./route.ts');

function withEnv(values, work) {
  const previous = new Map(Object.keys(values).map(k => [k, process.env[k]]));
  Object.assign(process.env, values);
  return Promise.resolve()
    .then(work)
    .finally(() => {
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

test('compression route fails closed on production local-dev and unauthenticated callers before reading URL or JSON', async () => {
  await withEnv({ NODE_ENV: 'production', RAG_ACCESS_MODE: 'local-dev' }, async () => {
    const poisonReq = {
      headers: new Headers(),
      get url() {
        throw new Error('Must not read URL before security context check');
      },
      async json() {
        throw new Error('Must not parse JSON before security context check');
      },
    };
    for (const handler of [GET, POST, DELETE]) {
      const res = await handler(poisonReq);
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, 'RAG_LOCAL_DEV_FORBIDDEN');
    }
  });

  const singleTenantEnv = {
    NODE_ENV: 'production',
    RAG_ACCESS_MODE: 'single-tenant-token',
    RAG_SINGLE_TENANT_TOKEN: 'prod-compression-secret',
    RAG_SINGLE_TENANT_ROLE: 'viewer',
    RAG_DEFAULT_TENANT_ID: 'tenant-alpha',
    RAG_DEFAULT_CORPUS_ID: 'corpus-alpha',
  };
  await withEnv(singleTenantEnv, async () => {
    for (const authHeader of [undefined, 'Bearer wrong-secret']) {
      const poisonReq = {
        headers: new Headers(authHeader ? { authorization: authHeader } : {}),
        get url() {
          throw new Error('Must not read URL before auth check');
        },
        async json() {
          throw new Error('Must not parse JSON before auth check');
        },
      };
      for (const handler of [GET, POST, DELETE]) {
        const res = await handler(poisonReq);
        assert.equal(res.status, 401);
        assert.match((await res.json()).error.code, /^RAG_AUTH_(?:REQUIRED|INVALID)$/);
      }
    }
  });
});

test('production viewer can read strictly scoped zero-PII ask insights and dissection while writes fail closed with 403', async () => {
  const observer = await import('../../../../lib/rag/core/provider-usage-observer.ts');
  observer.clearObservedAskTelemetry();

  const prodViewerEnv = {
    NODE_ENV: 'production',
    RAG_ACCESS_MODE: 'single-tenant-token',
    RAG_SINGLE_TENANT_TOKEN: 'prod-viewer-secret',
    RAG_SINGLE_TENANT_ROLE: 'viewer',
    RAG_SINGLE_TENANT_ACTOR_ID: 'viewer-alpha',
    RAG_DEFAULT_TENANT_ID: 'tenant-alpha',
    RAG_DEFAULT_CORPUS_ID: 'corpus-alpha',
  };

  await withEnv(prodViewerEnv, async () => {
    // Record two live /api/ask observations in two different tenants while in production mode.
    await observer.captureAskProviderUsage(async () => {
      observer.setAskObservationMetadata({
        requestId: 'req-prod-alpha-1',
        tenantId: 'tenant-alpha',
        corpusId: 'corpus-alpha',
        sessionId: 'demo-session',
        route: 'published-documents',
        model: 'llama3.1',
        executionMode: 'sync',
        evidenceChunkCount: 2,
      });
      await observer.observeProviderInvocation(
        'generation',
        async () => ({
          usage_metadata: { input_tokens: 420, output_tokens: 65 },
          content: 'ALPHA-SECRET-ANSWER-TEXT',
        }),
        {
          model: 'llama3.1',
          purpose: 'answer',
          route: 'published-documents',
          messages: [
            { role: 'system', content: 'ALPHA-SECRET-SYSTEM-PROMPT' },
            { role: 'user', content: '参考资料：\n[1] ALPHA-PRIVATE-DOC-CONTENT\n\n用户问题：ALPHA-PRIVATE-QUESTION' },
          ],
          evidenceChunkCount: 2,
        }
      );
      return Response.json({ success: true });
    });

    await observer.captureAskProviderUsage(async () => {
      observer.setAskObservationMetadata({
        requestId: 'req-prod-beta-1',
        tenantId: 'tenant-beta',
        corpusId: 'corpus-beta',
        sessionId: 'beta-secret-session',
        route: 'published-documents',
        model: 'llama3.1',
        executionMode: 'sync',
      });
      await observer.observeProviderInvocation(
        'generation',
        async () => ({
          usage_metadata: { input_tokens: 300, output_tokens: 40 },
          content: 'BETA-SECRET-ANSWER',
        }),
        {
          model: 'llama3.1',
          purpose: 'answer',
          route: 'published-documents',
          messages: [{ role: 'user', content: 'BETA-PRIVATE-QUESTION' }],
        }
      );
      return Response.json({ success: true });
    });

    const authHeaders = { authorization: 'Bearer prod-viewer-secret' };

    // 1. Viewer GET profiles: allowed, readOnlyMode=true, no internal configuredProvider leak.
    const profRes = await GET(
      new Request('http://localhost/api/context-management/compression?action=profiles', {
        headers: authHeaders,
      })
    );
    assert.equal(profRes.status, 200);
    const profBody = await profRes.json();
    assert.equal(profBody.success, true);
    assert.equal(profBody.readOnlyMode, true);
    assert.equal(profBody.configuredProvider, undefined);

    // 2. Viewer GET insights: sees tenant-alpha's live ask session, never tenant-beta's.
    const insightsRes = await GET(
      new Request('http://localhost/api/context-management/compression?action=insights&range=30d&source=all', {
        headers: authHeaders,
      })
    );
    assert.equal(insightsRes.status, 200);
    const insightsBody = await insightsRes.json();
    assert.equal(insightsBody.success, true);
    assert.equal(insightsBody.readOnlyMode, true);
    assert.equal(insightsBody.localDevDetailCapture, false);
    assert.equal(insightsBody.sourceCounts.ask, 1);
    assert.deepEqual(
      insightsBody.sessions.map(s => s.scope.conversationId),
      ['ask-live-demo-session']
    );

    // 3. Viewer GET session-dissection: succeeds for own tenant with zero raw prompt/document leakage.
    const ownDissectRes = await GET(
      new Request(
        'http://localhost/api/context-management/compression?action=session-dissection&sessionId=ask-live-demo-session',
        { headers: authHeaders }
      )
    );
    assert.equal(ownDissectRes.status, 200);
    const ownDissectText = await ownDissectRes.text();
    const ownDissect = JSON.parse(ownDissectText);
    assert.equal(ownDissect.success, true);
    assert.equal(ownDissect.readOnlyMode, true);
    assert.equal(ownDissect.localDevDetailCapture, false);
    assert.ok(ownDissect.dissection.totalTokensConsumed > 0);
    for (const secret of [
      'ALPHA-SECRET-SYSTEM-PROMPT',
      'ALPHA-PRIVATE-DOC-CONTENT',
      'ALPHA-PRIVATE-QUESTION',
      'ALPHA-SECRET-ANSWER-TEXT',
      'BETA-SECRET-ANSWER',
    ]) {
      assert.equal(ownDissectText.includes(secret), false, `production dissection leaked ${secret}`);
    }

    // 4. Viewer cannot dissect another tenant's session.
    const foreignDissectRes = await GET(
      new Request(
        'http://localhost/api/context-management/compression?action=session-dissection&sessionId=ask-live-beta-secret-session',
        { headers: authHeaders }
      )
    );
    assert.equal(foreignDissectRes.status, 404);

    // 5. Viewer POST and DELETE fail closed with 403 before reading body or URL.
    const poisonWrite = {
      headers: new Headers(authHeaders),
      get url() {
        throw new Error('Must not read URL before capability check');
      },
      async json() {
        throw new Error('Must not parse JSON before capability check');
      },
    };
    for (const handler of [POST, DELETE]) {
      const res = await handler(poisonWrite);
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error.code, 'RAG_CAPABILITY_FORBIDDEN');
    }
  });

  observer.clearObservedAskTelemetry();
});

test('compression route validates sessionId and executes full lifecycle: create -> multi-turn -> compact -> history search -> idle sweep -> benchmark -> delete', async () => {
  await withEnv({ NODE_ENV: 'development', RAG_ACCESS_MODE: 'local-dev' }, async () => {
    // 1. Reject unsafe session IDs
    const badRes = await GET(
      new Request('http://localhost/api/context-management/compression?action=session&sessionId=../escape')
    );
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).code, 'INVALID_SESSION_ID');

    // 2. Fetch profiles
    const profRes = await GET(
      new Request('http://localhost/api/context-management/compression?action=profiles')
    );
    assert.equal(profRes.status, 200);
    const profBody = await profRes.json();
    assert.equal(profBody.success, true);
    assert.ok(profBody.profiles.some(p => p.id === 'lab-compact-4k'));

    // 3. Create session
    const createRes = await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'create-session',
          sessionId: 'route-test-session',
          profileId: 'lab-compact-4k',
          transportMode: 'simulator',
        }),
      })
    );
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.success, true);
    assert.equal(created.session.scope.conversationId, 'route-test-session');

    // 4. Send turns & verify KV cache hit increases on turn 2
    const t1Res = await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'send-turn',
          sessionId: 'route-test-session',
          question: '请牢记约束：项目代号 ROUTE-CANARY-777，使用 PostgreSQL。',
        }),
      })
    );
    assert.equal(t1Res.status, 200);

    const t2Res = await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'send-turn',
          sessionId: 'route-test-session',
          question: '继续分析 5-Zone 前缀布局对 KV 缓存命中的影响。',
        }),
      })
    );
    assert.equal(t2Res.status, 200);
    const t2 = await t2Res.json();
    assert.ok(t2.turn.turnUsage.cacheHitRatio > 0.6);

    // 5. Manual in-prefix append compaction
    const compRes = await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'compact',
          sessionId: 'route-test-session',
          strategy: 'in_prefix_append',
          exportMemorySnapshot: true,
        }),
      })
    );
    assert.equal(compRes.status, 200);
    const comp = await compRes.json();
    assert.equal(comp.compaction.compacted, true);
    assert.equal(comp.compaction.epoch.strategy, 'in_prefix_append');
    assert.equal(comp.inspection.activeMessages.length, 0);
    assert.equal(comp.inspection.fullTranscript.length, 4);

    // 6. Search full immutable history via GET even after active API window is cleared!
    const searchRes = await GET(
      new Request(
        'http://localhost/api/context-management/compression?action=search-history&sessionId=route-test-session&query=ROUTE-CANARY-777'
      )
    );
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.ok(searchBody.result.hits.length >= 1);
    assert.ok(searchBody.result.hits.some(h => h.seq === 1 && h.role === 'user'));

    // 7. Send another turn, then trigger Idle TTL sweep advancing virtual clock 250s
    await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'send-turn',
          sessionId: 'route-test-session',
          question: '帮我查一下最早历史里的 ROUTE-CANARY-777 原话是什么？',
        }),
      })
    );

    const idleRes = await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'idle-sweep',
          simulateAdvanceSeconds: 250,
          minMessages: 1,
          minTokens: 10,
        }),
      })
    );
    assert.equal(idleRes.status, 200);
    const idleBody = await idleRes.json();
    assert.ok(idleBody.report.compactedCount >= 1);

    // 8. Run 5-way benchmark endpoint
    const benchRes = await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'benchmark',
          profileId: 'lab-compact-4k',
          turns: 10,
        }),
      })
    );
    assert.equal(benchRes.status, 200);
    const benchBody = await benchRes.json();
    assert.equal(benchBody.report.results.length, 5);

    // 9. Inspect per-session dissection & cross-session insights endpoints
    const dissectRes = await GET(
      new Request(
        'http://localhost/api/context-management/compression?action=session-dissection&sessionId=route-test-session'
      )
    );
    assert.equal(dissectRes.status, 200);
    const dissectBody = await dissectRes.json();
    assert.equal(dissectBody.success, true);
    assert.ok(dissectBody.dissection.stepTimeline.length >= 3);
    assert.ok(dissectBody.dissection.zoneInventory.length >= 2);

    const seedRes = await POST(
      new Request('http://localhost/api/context-management/compression', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'seed-insights-demo' }),
      })
    );
    assert.equal(seedRes.status, 200);
    const seedBody = await seedRes.json();
    assert.equal(seedBody.createdSessionIds.length, 4);
    assert.ok(seedBody.insights.kpis.totalSessions >= 4);
    assert.ok(seedBody.insights.kpis.cacheHitRatio > 0);

    const insightsRes = await GET(
      new Request('http://localhost/api/context-management/compression?action=insights&range=30d')
    );
    assert.equal(insightsRes.status, 200);
    const insightsBody = await insightsRes.json();
    assert.equal(insightsBody.success, true);
    assert.equal(insightsBody.insights.activityHeatmap.length, 56);

    // 10. Delete sessions
    for (const sid of ['route-test-session', ...seedBody.createdSessionIds]) {
      const delRes = await DELETE(
        new Request(`http://localhost/api/context-management/compression?sessionId=${sid}`, {
          method: 'DELETE',
        })
      );
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).success, true);
    }
  });
});
