import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import {
  grantConnectorSyncRole,
  grantDirectReadonlyRole,
  grantSourceAuthorityRole,
  grantUsageQuotaRole,
  runMigrationSession,
} from '../migrate-postgres.mjs';

const execFileAsync = promisify(execFile);
const srcRoot = path.resolve('src');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      return nextResolve(pathToFileURL(path.join(srcRoot, `${specifier.slice(2)}.ts`)).href, context);
    }
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const enabled = process.env.RAG_COMMERCIAL_PG_DRILL === '1';

const NEW_TABLES = [
  'connector_source_acl_mappings',
  'connector_sync_checkpoints',
  'connector_sync_checkpoint_history',
  'workspace_usage_quotas',
  'workspace_budget_reservations',
  'workspace_usage_ledger',
  'source_corpus_epochs',
  'source_catalog',
  'source_versions',
  'source_parsed_artifacts',
  'source_change_events',
  'source_route_dependencies',
  'source_explorations',
  'source_lifecycle_receipts',
];

async function startIsolatedPg17() {
  const nonce = randomBytes(6).toString('hex');
  const containerName = `rag-drill-0055-0057-${nonce}`;
  const password = randomBytes(16).toString('hex');
  const database = `rag_drill_${nonce}`;

  try {
    await execFileAsync('docker', [
      'run', '-d', '--rm',
      '--name', containerName,
      '--tmpfs', '/var/lib/postgresql/data:size=512m',
      '-e', 'POSTGRES_USER=postgres',
      '-e', `POSTGRES_PASSWORD=${password}`,
      '-e', `POSTGRES_DB=${database}`,
      '-p', '127.0.0.1:0:5432',
      'postgres:17-bookworm',
    ]);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'DOCKER_UNAVAILABLE';
    throw new Error(`Isolated PostgreSQL 17 container could not be started (${code}); ensure Docker daemon is running.`);
  }

  let port = 0;
  try {
    const { stdout: portOut } = await execFileAsync('docker', ['port', containerName, '5432/tcp']);
    const match = /:(\d+)\s*$/m.exec(portOut.trim());
    if (!match) throw new Error(`Unable to parse mapped port: ${portOut}`);
    port = Number(match[1]);

    const adminUrl = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}`;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const probe = new pg.Client({ connectionString: adminUrl });
      try {
        await probe.connect();
        await probe.query('select 1');
        await probe.end();
        return { containerName, password, database, port, adminUrl };
      } catch {
        await probe.end().catch(() => {});
        await sleep(250);
      }
    }
    throw new Error('Isolated PostgreSQL 17 did not become ready in time.');
  } catch (error) {
    await execFileAsync('docker', ['rm', '-f', containerName]).catch(() => {});
    throw error;
  }
}

test(
  '0055–0057 real PostgreSQL 17 integration: connector sync/ACL, dual-connection T13 quota/ledger, G2 source-only authority, and 57-migration backup/restore',
  { skip: !enabled && 'Set RAG_COMMERCIAL_PG_DRILL=1 to run isolated tmpfs PostgreSQL 17 drill.', timeout: 240_000 },
  async t => {
    const { PostgresConnectorSyncStore } = await import('../../src/lib/documents/postgres-connector-sync-store.ts');
    const {
      executeConnectorSyncBatch,
      ConnectorSyncError,
      computeAclMappingDigest,
    } = await import('../../src/lib/documents/connector-sync-coordinator.ts');
    const {
      PostgresQuotaStore,
      QuotaExceededError,
    } = await import('../../src/lib/usage/quota-store.ts');
    const {
      PostgresUsageLedger,
      UsageLedgerError,
    } = await import('../../src/lib/usage/usage-ledger.ts');
    const { withWorkspaceBudgetReservation } = await import('../../src/lib/usage/budget-reservation.ts');
    const { PostgresSourceAuthorityStore } = await import('../../src/lib/source-retrieval/postgres-source-authority-store.ts');
    const { SourceAuthorityError } = await import('../../src/lib/source-retrieval/source-authority-store.ts');

    const pgEnv = await startIsolatedPg17();
    const adminPool = new pg.Pool({ connectionString: pgEnv.adminUrl, max: 6 });
    let appPoolA;
    let appPoolB;
    let publicProbeClient;

    try {
      const appPassword = randomBytes(12).toString('hex');
      const probePassword = randomBytes(12).toString('hex');

      await t.test('applies all 57 migrations idempotently and enforces PUBLIC revoke across all 14 new tables', async () => {
        const migrationClient = await adminPool.connect();
        try {
          const first = await runMigrationSession(migrationClient);
          assert.equal(first.applied.length, 57);
          assert.equal(first.skipped.length, 0);
          assert.equal(first.applied.at(-1), '0057');

          const second = await runMigrationSession(migrationClient);
          assert.equal(second.applied.length, 0);
          assert.equal(second.skipped.length, 57);
        } finally {
          migrationClient.release();
        }

        // Create unprivileged probe role (only PUBLIC privileges) and least-privilege app role.
        await adminPool.query(`create role rag_public_probe login password '${probePassword}'`);
        await adminPool.query(`create role rag_commercial_app login password '${appPassword}'`);
        await adminPool.query(`grant connect on database ${pgEnv.database} to rag_public_probe, rag_commercial_app`);
        await adminPool.query('grant usage on schema public to rag_public_probe, rag_commercial_app');

        // Verify PUBLIC has zero access to all 14 new tables.
        publicProbeClient = new pg.Client({
          connectionString: `postgresql://rag_public_probe:${probePassword}@127.0.0.1:${pgEnv.port}/${pgEnv.database}`,
        });
        await publicProbeClient.connect();
        for (const table of NEW_TABLES) {
          await assert.rejects(
            publicProbeClient.query(`select 1 from public.${table} limit 1`),
            { code: '42501' },
          );
        }

        // Provision least-privilege roles using real migrate-postgres helpers (append-only on immutable tables).
        const grantClient = await adminPool.connect();
        try {
          await grantDirectReadonlyRole(grantClient, 'rag_public_probe');
          await grantConnectorSyncRole(grantClient, 'rag_commercial_app');
          await grantUsageQuotaRole(grantClient, 'rag_commercial_app');
          await grantSourceAuthorityRole(grantClient, 'rag_commercial_app');
        } finally {
          grantClient.release();
        }

        // Direct readonly role MUST still get 42501 on all 14 commercial extension tables.
        for (const table of NEW_TABLES) {
          await assert.rejects(
            publicProbeClient.query(`select 1 from public.${table} limit 1`),
            { code: '42501' },
          );
        }

        const appUrl = `postgresql://rag_commercial_app:${appPassword}@127.0.0.1:${pgEnv.port}/${pgEnv.database}`;
        appPoolA = new pg.Pool({ connectionString: appUrl, max: 4 });
        appPoolB = new pg.Pool({ connectionString: appUrl, max: 4 });

        // Confirm least-privilege app role cannot DELETE from immutable audit tables.
        await assert.rejects(appPoolA.query('delete from public.workspace_usage_ledger'), { code: '42501' });
        await assert.rejects(appPoolA.query('delete from public.source_lifecycle_receipts'), { code: '42501' });
        await assert.rejects(appPoolA.query('delete from public.connector_sync_checkpoint_history'), { code: '42501' });
      });

      await t.test('0055 PostgresConnectorSyncStore: fail-closed ACL gate, CAS checkpoint, zero-delete on no_longer_visible, and batch-failure hold', async () => {
        const store = new PostgresConnectorSyncStore(appPoolA);
        const scope = { tenantId: 'tenant-0055', corpusId: 'corpus-0055', provider: 's3', namespaceKey: 's3://bucket/docs' };
        const roleMap = { member: ['group:eng'] };
        const validDigest = computeAclMappingDigest(roleMap);

        // Database CHECK constraint itself rejects 'verified' without actor/timestamp.
        await assert.rejects(
          appPoolA.query(
            `insert into public.connector_source_acl_mappings
               (tenant_id, corpus_id, provider, namespace_key, mapping_revision, mapping_status, allowed_role_map_json, mapping_digest)
             values ($1,$2,$3,$4,1,'verified',$5,$6)`,
            [scope.tenantId, scope.corpusId, scope.provider, scope.namespaceKey, JSON.stringify(roleMap), validDigest],
          ),
          { code: '23514' },
        );

        // Unverified ACL must fail closed in coordinator.
        await appPoolA.query(
          `insert into public.connector_source_acl_mappings
             (tenant_id, corpus_id, provider, namespace_key, mapping_revision, mapping_status, allowed_role_map_json, mapping_digest)
           values ($1,$2,$3,$4,1,'unverified',$5,$6)`,
          [scope.tenantId, scope.corpusId, scope.provider, scope.namespaceKey, JSON.stringify(roleMap), validDigest],
        );

        await assert.rejects(
          executeConnectorSyncBatch({
            scope,
            syncRequestId: randomUUID(),
            expectedCheckpointRevision: 0,
            cursorToken: 'cursor-1',
            observationDigest: 'sha256:' + 'a'.repeat(64),
            targetCorpusRole: 'member',
            items: [{ sourceKey: 'docs/a.md', logicalDocumentId: 'doc-1', sourcePrincipalGroups: ['group:eng'], changeKind: 'added' }],
            store,
            authorize: async () => {},
            dispatchItem: async () => ({ status: 'accepted', requestId: randomUUID() }),
          }),
          err => err instanceof ConnectorSyncError && err.code === 'CONNECTOR_SYNC_ACL_UNVERIFIED' && err.status === 403,
        );

        // Verify ACL mapping, then run successful batch with 1 added + 1 no_longer_visible.
        await appPoolA.query(
          `update public.connector_source_acl_mappings
           set mapping_status = 'verified', verified_by_actor_id = 'admin-1', verified_at = clock_timestamp()
           where tenant_id = $1 and corpus_id = $2 and provider = $3 and namespace_key = $4`,
          [scope.tenantId, scope.corpusId, scope.provider, scope.namespaceKey],
        );

        let deleteCalls = 0;
        const batch1 = await executeConnectorSyncBatch({
          scope,
          syncRequestId: randomUUID(),
          expectedCheckpointRevision: 0,
          cursorToken: 'cursor-1',
          observationDigest: 'sha256:' + 'b'.repeat(64),
          targetCorpusRole: 'member',
          items: [
            { sourceKey: 'docs/a.md', logicalDocumentId: 'doc-1', sourcePrincipalGroups: ['group:eng'], changeKind: 'added' },
            { sourceKey: 'docs/gone.md', logicalDocumentId: 'doc-gone', sourcePrincipalGroups: ['group:eng'], changeKind: 'no_longer_visible' },
          ],
          store,
          authorize: async () => {},
          dispatchItem: async item => {
            if (item.changeKind === 'no_longer_visible') deleteCalls += 1;
            return { status: 'accepted', requestId: randomUUID() };
          },
        });
        assert.equal(batch1.checkpointAdvanced, true);
        assert.equal(batch1.checkpoint?.checkpointRevision, 1);
        assert.deepEqual(batch1.noLongerVisibleKeys, ['docs/gone.md']);
        assert.equal(batch1.automaticDeletionsExecuted, 0);
        assert.equal(deleteCalls, 0);

        // Stale expectedRevision=0 must fail with 409 CAS conflict.
        await assert.rejects(
          executeConnectorSyncBatch({
            scope,
            syncRequestId: randomUUID(),
            expectedCheckpointRevision: 0,
            cursorToken: 'cursor-stale',
            observationDigest: 'sha256:' + 'c'.repeat(64),
            targetCorpusRole: 'member',
            items: [{ sourceKey: 'docs/b.md', logicalDocumentId: 'doc-2', sourcePrincipalGroups: ['group:eng'], changeKind: 'added' }],
            store,
            authorize: async () => {},
            dispatchItem: async () => ({ status: 'accepted', requestId: randomUUID() }),
          }),
          err => err instanceof ConnectorSyncError && err.code === 'CONNECTOR_SYNC_CHECKPOINT_CONFLICT' && err.status === 409,
        );

        // Batch containing one unknown item must NOT advance checkpoint.
        const batch2 = await executeConnectorSyncBatch({
          scope,
          syncRequestId: randomUUID(),
          expectedCheckpointRevision: 1,
          cursorToken: 'cursor-2',
          observationDigest: 'sha256:' + 'd'.repeat(64),
          targetCorpusRole: 'member',
          items: [
            { sourceKey: 'docs/b.md', logicalDocumentId: 'doc-2', sourcePrincipalGroups: ['group:eng'], changeKind: 'added' },
            { sourceKey: 'docs/c.md', logicalDocumentId: 'doc-3', sourcePrincipalGroups: ['group:eng'], changeKind: 'added' },
          ],
          store,
          authorize: async () => {},
          dispatchItem: async item => ({ status: item.logicalDocumentId === 'doc-3' ? 'unknown' : 'accepted', requestId: randomUUID() }),
        });
        assert.equal(batch2.checkpointAdvanced, false);
        assert.equal(batch2.failedOrUnknownCount, 1);
        const persistedCp = await store.getCheckpoint(scope);
        assert.equal(persistedCp?.checkpointRevision, 1);

        // History table has exactly 1 immutable entry.
        const histCount = await appPoolA.query(
          'select count(*)::int as c from public.connector_sync_checkpoint_history where tenant_id = $1',
          [scope.tenantId],
        );
        assert.equal(histCount.rows[0].c, 1);
      });

      await t.test('0056 PostgresQuotaStore & PostgresUsageLedger: dual-connection concurrency race, expired-still-running hold, idempotent/conflict ledger, and cost/storage limits', async () => {
        const tenantId = 'tenant-0056';
        await appPoolA.query(
          `insert into public.workspace_usage_quotas
             (tenant_id, query_rpm, query_tpm, max_concurrent_jobs, max_storage_bytes, monthly_cost_micro_usd)
           values ($1, 10, 10000, 1, 5000, 1000)`,
          [tenantId],
        );

        const storeA = new PostgresQuotaStore(appPoolA);
        const storeB = new PostgresQuotaStore(appPoolB);
        const ledgerA = new PostgresUsageLedger(appPoolA);

        // Real dual-connection concurrent race for max_concurrent_jobs = 1.
        const raceResults = await Promise.allSettled([
          storeA.acquireReservation({
            tenantId, corpusId: 'corpus-1', actorId: 'actor-a', operationKind: 'ask',
            idempotencyKey: 'race-a', instanceId: 'inst-a', estimatedTokens: 500, estimatedCostMicroUsd: 200,
          }),
          storeB.acquireReservation({
            tenantId, corpusId: 'corpus-1', actorId: 'actor-b', operationKind: 'ask',
            idempotencyKey: 'race-b', instanceId: 'inst-b', estimatedTokens: 500, estimatedCostMicroUsd: 200,
          }),
        ]);
        const fulfilled = raceResults.filter(r => r.status === 'fulfilled');
        const rejected = raceResults.filter(r => r.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.ok(rejected[0].reason instanceof QuotaExceededError);
        assert.equal(rejected[0].reason.status, 429);
        assert.equal(rejected[0].reason.dimension, 'concurrency');

        const winner = fulfilled[0].value;
        // Lease expiry while compute is still running MUST NOT free the concurrency slot.
        const expired = await storeA.markLeaseExpiredStillRunning(winner.reservationId);
        assert.equal(expired?.status, 'expired_still_running');
        assert.equal(expired?.computeFinished, false);
        assert.equal(await storeB.getActiveConcurrencyCount(tenantId), 1);

        await assert.rejects(
          storeB.acquireReservation({
            tenantId, corpusId: 'corpus-1', actorId: 'actor-c', operationKind: 'ask',
            idempotencyKey: 'while-expired', instanceId: 'inst-b', estimatedTokens: 100, estimatedCostMicroUsd: 50,
          }),
          err => err instanceof QuotaExceededError && err.status === 429 && err.dimension === 'concurrency',
        );

        // Record immutable measured ledger entry and settle reservation.
        const entry1 = await ledgerA.recordIdempotent({
          reservationId: winner.reservationId, tenantId, corpusId: 'corpus-1', actorId: winner.actorId,
          operationKind: 'ask', measurementKind: 'measured', outcome: 'completed',
          inputTokens: 300, outputTokens: 100, storageBytesDelta: 1000,
          actualCostMicroUsd: 400, estimatedCostMicroUsd: 200, provider: 'ollama', model: 'qwen',
        });
        // Identical replay succeeds idempotently.
        const replay = await ledgerA.recordIdempotent({
          reservationId: winner.reservationId, tenantId, corpusId: 'corpus-1', actorId: winner.actorId,
          operationKind: 'ask', measurementKind: 'measured', outcome: 'completed',
          inputTokens: 300, outputTokens: 100, storageBytesDelta: 1000,
          actualCostMicroUsd: 400, estimatedCostMicroUsd: 200, provider: 'ollama', model: 'qwen',
        });
        assert.equal(replay.ledgerId, entry1.ledgerId);
        // Conflicting replay fails with 409.
        await assert.rejects(
          ledgerA.recordIdempotent({
            reservationId: winner.reservationId, tenantId, corpusId: 'corpus-1', actorId: winner.actorId,
            operationKind: 'ask', measurementKind: 'measured', outcome: 'completed',
            inputTokens: 999, outputTokens: 100, storageBytesDelta: 1000,
            actualCostMicroUsd: 400, estimatedCostMicroUsd: 200, provider: 'ollama', model: 'qwen',
          }),
          err => err instanceof UsageLedgerError && err.code === 'USAGE_LEDGER_CONFLICT' && err.status === 409,
        );

        await storeA.settleReservation({ reservationId: winner.reservationId, status: 'settled' });
        assert.equal(await storeA.getActiveConcurrencyCount(tenantId), 0);

        // Storage ceiling (1000 used + 4500 > 5000) => 429 storage.
        await assert.rejects(
          storeA.acquireReservation({
            tenantId, corpusId: 'corpus-1', actorId: 'actor-a', operationKind: 'ingestion',
            idempotencyKey: 'too-big', instanceId: 'inst-a', estimatedTokens: 100,
            estimatedCostMicroUsd: 10, estimatedStorageBytes: 4500,
          }),
          err => err instanceof QuotaExceededError && err.status === 429 && err.dimension === 'storage',
        );

        // Monthly cost ceiling (400 used + 700 > 1000) => 429 cost.
        await assert.rejects(
          storeA.acquireReservation({
            tenantId, corpusId: 'corpus-1', actorId: 'actor-a', operationKind: 'ask',
            idempotencyKey: 'too-expensive', instanceId: 'inst-a', estimatedTokens: 100,
            estimatedCostMicroUsd: 700,
          }),
          err => err instanceof QuotaExceededError && err.status === 429 && err.dimension === 'cost',
        );

        // End-to-end wrapper with failure records honest unknown ledger row (actualCostMicroUsd = null).
        await assert.rejects(
          withWorkspaceBudgetReservation(
            {
              tenantId, corpusId: 'corpus-1', actorId: 'actor-a', operationKind: 'ask',
              idempotencyKey: 'failed-unknown', instanceId: 'inst-a', estimatedTokens: 100,
              estimatedCostMicroUsd: 50, quotaStore: storeA, ledger: ledgerA,
            },
            async () => { throw new Error('provider network reset'); },
          ),
          /provider network reset/,
        );

        const summary = await ledgerA.summarizeTenant(tenantId);
        assert.equal(summary.totalEntries, 2);
        assert.equal(summary.measuredCostMicroUsd, 400);
        assert.equal(summary.unknownMeasurementCount, 1);
        assert.equal(summary.failedOrCancelledCount, 1);
      });

      await t.test('0057 PostgresSourceAuthorityStore: CAS register/replace/revoke, sha256 DB check, route staleness, delete_intent, and exploration CAS', async () => {
        const store = new PostgresSourceAuthorityStore(appPoolA);
        const tenantId = 'tenant-0057';
        const corpusId = 'corpus-0057';
        const sourceId = 'src:handbook-2026';

        const v1Bytes = Buffer.from('# Handbook v1\nSection A: baseline policy.\n', 'utf8');
        const reg = await store.registerSource({
          tenantId, corpusId, sourceId, requestId: randomUUID(), actorId: 'editor-1',
          logicalName: 'Handbook.md', contentType: 'text/markdown', trustLevel: 'trusted',
          bytes: v1Bytes, metadata: { lang: 'en' },
        });
        assert.equal(reg.source.currentHeadRevision, 1);
        assert.equal(reg.receipt.resultingEpoch, 2);
        assert.equal(reg.receipt.embeddingExecuted, false);
        assert.equal(reg.receipt.physicalDeletionAuthorized, false);

        // Upsert derived parsed artifact bound to v1.
        const art = await store.upsertParsedArtifact({
          tenantId, corpusId, sourceId, revision: 1, parserRevision: 'md-parser/v1',
          preprocessingDigest: 'sha256:' + '1'.repeat(64),
          canonicalTextHash: 'sha256:' + createHash('sha256').update(v1Bytes).digest('hex'),
          structureMetadata: { headings: ['Handbook v1'] }, artifactState: 'ready', byteSize: v1Bytes.byteLength,
        });
        assert.equal(art.artifactState, 'ready');

        // Record route dependency bound to v1 and epoch 2.
        const routeId1 = randomUUID();
        await store.recordRouteDependency({
          routeId: routeId1, tenantId, corpusId, actorId: 'viewer-1', sourceId, sourceRevision: 1,
          sourceTextHash: art.canonicalTextHash, rangeStart: 0, rangeEnd: 20, discoveryEpoch: 2,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        assert.equal(await store.isRouteDependencyValid(routeId1, sourceId), true);

        // CAS replace rev 1 -> 2 immediately invalidates routeId1 and rejects stale rev 1.
        const v2Bytes = Buffer.from('# Handbook v2\nSection A: updated policy.\n', 'utf8');
        const rep = await store.replaceSourceVersion({
          tenantId, corpusId, sourceId, expectedRevision: 1, requestId: randomUUID(),
          actorId: 'editor-1', bytes: v2Bytes,
        });
        assert.equal(rep.source.currentHeadRevision, 2);
        assert.equal(rep.receipt.resultingEpoch, 3);
        assert.equal(await store.isRouteDependencyValid(routeId1, sourceId), false);

        await assert.rejects(
          store.replaceSourceVersion({
            tenantId, corpusId, sourceId, expectedRevision: 1, requestId: randomUUID(),
            actorId: 'editor-2', bytes: Buffer.from('stale overwrite', 'utf8'),
          }),
          err => err instanceof SourceAuthorityError && err.code === 'SOURCE_AUTHORITY_CONFLICT' && err.status === 409,
        );

        // Revoke rev 2 -> 3 immediately blocks active reads and listActiveSources.
        const routeId2 = randomUUID();
        await store.recordRouteDependency({
          routeId: routeId2, tenantId, corpusId, actorId: 'viewer-1', sourceId, sourceRevision: 2,
          sourceTextHash: 'sha256:' + createHash('sha256').update(v2Bytes).digest('hex'),
          rangeStart: 0, rangeEnd: 15, discoveryEpoch: 3,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        assert.equal(await store.isRouteDependencyValid(routeId2, sourceId), true);

        const rev = await store.revokeSource({
          tenantId, corpusId, sourceId, expectedRevision: 2, requestId: randomUUID(), actorId: 'admin-1',
        });
        assert.equal(rev.source.lifecycleState, 'revoked');
        assert.equal(await store.isRouteDependencyValid(routeId2, sourceId), false);
        assert.equal((await store.listActiveSources({ tenantId, corpusId, allowedTrustLevels: ['trusted'] })).length, 0);
        await assert.rejects(
          store.readActiveHeadVersion({ tenantId, corpusId, sourceId, allowedTrustLevels: ['trusted'] }),
          err => err instanceof SourceAuthorityError && err.code === 'SOURCE_AUTHORITY_REVOKED' && err.status === 409,
        );

        // Non-executable delete_intent keeps historical source_versions retained.
        const delReceipt = await store.requestDeleteIntent({
          tenantId, corpusId, sourceId, expectedRevision: 3, requestId: randomUUID(), actorId: 'admin-1',
        });
        assert.equal(delReceipt.action, 'delete_intent');
        assert.equal(delReceipt.physicalDeletionAuthorized, false);
        const retainedVersions = await appPoolA.query(
          'select count(*)::int as c from public.source_versions where tenant_id = $1 and corpus_id = $2 and source_id = $3',
          [tenantId, corpusId, sourceId],
        );
        assert.equal(retainedVersions.rows[0].c, 2);

        // Actor-bound exploration turn CAS.
        const t1 = await store.advanceExplorationTurnCas({
          tenantId, corpusId, actorId: 'viewer-1', conversationId: 'conv-1',
          expectedTurnRevision: 0, stateJson: JSON.stringify({ visited: ['src:handbook-2026'] }),
        });
        assert.equal(t1.turnRevision, 1);
        const t2 = await store.advanceExplorationTurnCas({
          tenantId, corpusId, actorId: 'viewer-1', conversationId: 'conv-1',
          expectedTurnRevision: 1, stateJson: JSON.stringify({ visited: ['src:handbook-2026'], step: 2 }),
        });
        assert.equal(t2.turnRevision, 2);
        await assert.rejects(
          store.advanceExplorationTurnCas({
            tenantId, corpusId, actorId: 'viewer-1', conversationId: 'conv-1',
            expectedTurnRevision: 1, stateJson: JSON.stringify({ stale: true }),
          }),
          err => err instanceof SourceAuthorityError && err.code === 'SOURCE_EXPLORATION_CONFLICT' && err.status === 409,
        );
      });

      await t.test('T14/T15 full 57-migration backup and isolated recovery drill preserves revoked state, ledger, and checkpoints', async () => {
        const recoveryDb = `rag_recovery_${randomBytes(4).toString('hex')}`;
        const startedAt = Date.now();
        await adminPool.query(`create database ${recoveryDb}`);
        // Execute pg_dump + pg_restore inside the isolated container (zero host files left behind).
        await execFileAsync('docker', [
          'exec', pgEnv.containerName, 'sh', '-lc',
          `pg_dump -U postgres -d ${pgEnv.database} --format=custom --no-owner -f /tmp/backup.dump && pg_restore -U postgres -d ${recoveryDb} --no-owner /tmp/backup.dump && rm -f /tmp/backup.dump`,
        ]);
        const rtoMs = Date.now() - startedAt;

        const recoveryPool = new pg.Pool({
          connectionString: `postgresql://postgres:${pgEnv.password}@127.0.0.1:${pgEnv.port}/${recoveryDb}`,
          max: 2,
        });
        try {
          const migCount = await recoveryPool.query('select count(*)::int as c, max(version) as latest from public.rag_schema_migrations');
          assert.equal(migCount.rows[0].c, 57);
          assert.equal(migCount.rows[0].latest, '0057');

          const cp = await recoveryPool.query("select checkpoint_revision, no_longer_visible_count from public.connector_sync_checkpoints where tenant_id = 'tenant-0055'");
          assert.equal(Number(cp.rows[0].checkpoint_revision), 1);
          assert.equal(Number(cp.rows[0].no_longer_visible_count), 1);

          const ledgerCount = await recoveryPool.query("select count(*)::int as c from public.workspace_usage_ledger where tenant_id = 'tenant-0056'");
          assert.equal(ledgerCount.rows[0].c, 2);

          // Revoked source MUST remain revoked after full recovery (AC-12 / AC-06).
          const srcState = await recoveryPool.query("select lifecycle_state, current_head_revision from public.source_catalog where source_id = 'src:handbook-2026'");
          assert.equal(srcState.rows[0].lifecycle_state, 'revoked');
          assert.equal(Number(srcState.rows[0].current_head_revision), 3);

          // Verify RTO is well within AC-12 (4h target); report measured ms via test diagnostic.
          assert.ok(rtoMs < 60_000, `Expected local isolated recovery under 60s, got ${rtoMs}ms`);
          t.diagnostic(`Isolated 57-migration pg_dump/pg_restore RTO: ${rtoMs}ms`);
        } finally {
          await recoveryPool.end();
        }
      });
    } finally {
      await publicProbeClient?.end().catch(() => {});
      await appPoolA?.end().catch(() => {});
      await appPoolB?.end().catch(() => {});
      await adminPool.end().catch(() => {});
      await execFileAsync('docker', ['rm', '-f', pgEnv.containerName]).catch(() => {});
    }
  },
);
