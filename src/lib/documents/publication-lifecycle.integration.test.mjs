import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { execFileSync } from 'node:child_process';
import { writeFile, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { runMigrationSession } from '../../../scripts/migrate-postgres.mjs';
import { createPrivateDirectory } from '../../../scripts/lib/rag-backup-state.mjs';
registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context); } catch (error) { if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !specifier.endsWith('.ts')) return next(specifier + '.ts', context); throw error; } } });
const enabled = process.env.T07_ALLOW_LOCAL_DRILL === '1';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
test('T07 withdrawal commits durable blocked cleanup, supports reconciliation, and fences stale workers', { skip: !enabled, timeout: 120000 }, async () => {
    const suffix = randomBytes(8).toString('hex'), containerName = 'rag-lifecycle-t07-' + suffix, database = 'rag_lifecycle_test_' + suffix, owner = 'rag_t07_owner', password = randomBytes(32).toString('hex'), appRole = 'rag_t07_app_' + suffix;
    const root = path.resolve('.codex-tmp'), directory = path.join(root, 't07-lifecycle-' + suffix), envPath = path.join(directory, 'postgres.env'), reportPath = path.join(root, 't07-lifecycle-drill-' + suffix + '.json');
    await mkdir(root, { recursive: true });
    await createPrivateDirectory(directory);
    await writeFile(envPath, `POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${database}\n`, { flag: 'wx', mode: 0o600 });
    let containerId, db, other, passed = false;
    const report = { profile: 't07-withdrawal-foundation/v1', productionActivated: false, physicalDeletionComplete: false, cleanupExecutable: false, fixtureId: suffix, containerName, plannedImage: 'postgres:17-bookworm', database };
    await writeFile(reportPath, JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
    try {
        const start = performance.now();
        containerId = docker('run', '--pull=never', '--rm', '-d', '--name', containerName, '--env-file', envPath, '--publish', '127.0.0.1:0:5432', '--tmpfs', '/var/lib/postgresql/data:rw,size=512m', 'postgres:17-bookworm');
        assert.match(containerId, /^[a-f0-9]{64}$/);
        report.containerId = containerId;
        await writeFile(reportPath, JSON.stringify(report,null,2), {mode:0o600});
        const binding = JSON.parse(docker('inspect', containerId, '--format', '{{json .NetworkSettings.Ports}}'))['5432/tcp'];
        assert.equal(binding[0].HostIp, '127.0.0.1');
        const url = `postgresql://${owner}:${password}@127.0.0.1:${binding[0].HostPort}/${database}`;
        for (let i = 0; i < 60; i++) {
            const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 500 });
            try {
                await c.connect();
                db = c;
                break;
            }
            catch {
                await c.end().catch(() => { });
                await delay(200);
            }
        }
        assert.ok(db);
        await db.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);
        report.migrations = (await runMigrationSession(db, { appRole, seedScope: { tenantId: 't07-tenant', corpusId: 't07-corpus' } })).applied.length;
        const [{ PostgresPublicationLifecycleStore }, { PostgresDocumentPublicationStore }, { preparePublicationAsset, PostgresPublicationAssetStore }, { materializePublicationManifests }, { readPublicationView, assertPublicationViewCurrent, readPublicationChunk }] = await Promise.all([import('./publication-lifecycle.ts'), import('./publication-control.ts'), import('./publication-asset-store.ts'), import('./publication-publisher.ts'), import('./publication-view.ts')]);
        const scope = { tenantId: 't07-tenant', corpusId: 't07-corpus', enforceIsolation: true, allowedTrustLevels: ['external'] }, control = new PostgresDocumentPublicationStore(db), assets = new PostgresPublicationAssetStore(db), store = new PostgresPublicationLifecycleStore(db);
        async function staged(documentId, published = false) {
            const s = { ...scope, documentId }, bytes = Buffer.from('T07 synthetic citation ' + documentId), prepared = preparePublicationAsset({ ...s, sourceBytes: bytes, sourceIdentityBytes: bytes, originalName: documentId + '.txt', contentType: 'text/plain', sourceKind: 'text', embedding: { model: 'fixture-no-model', revision: 'test-v1', dimension: 2, indexSchema: 'v1' }, splitter: { name: 'fixture', revision: '1', chunkSize: 500, chunkOverlap: 0 }, chunks: [{ chunkIndex: 0, content: bytes.toString(), trustLevel: 'external', embedding: [1, 0] }] });
            const candidate = await control.begin({ ...s, idempotencyKey: randomUUID(), contentVersion: prepared.contentVersion, manifestDigest: prepared.manifestDigest, physicalCollection: 'codex_t07_' + randomBytes(12).toString('hex'), requiredProviders: ['milvus', 'elasticsearch'] });
            const attempt = await control.claim(candidate, 60000);
            await assets.stage(attempt, prepared);
            if (published) {
                // Isolated SQL fixture only: these synthetic seals never attest real backends.
                const data = materializePublicationManifests(scope, attempt, prepared), indexName = 'codex-generation-seal-' + randomBytes(16).toString('hex'), indexUuid = 'fixture_' + randomBytes(12).toString('hex'), collectionId = (BigInt('0x' + randomBytes(7).toString('hex')) + 1n).toString(), marker = 'a'.repeat(64), digest = 'sha256:' + 'b'.repeat(64);
                await db.query(`insert into elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)`, [randomUUID(), s.tenantId, s.corpusId, documentId, attempt.generation, attempt.revision, prepared.manifestDigest, attempt.physicalCollection, prepared.contentVersion, indexName, marker, indexUuid]);
                for (const [provider, name, id, profile, manifest] of [['milvus', attempt.physicalCollection, collectionId, 'milvus-exclusive-strong-v1', data.milvusManifestJson], ['elasticsearch', indexName, indexUuid, 'elasticsearch-write-block-pit-v1', data.elasticsearchManifestJson]])
                    await db.query('select rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [s.tenantId, s.corpusId, documentId, attempt.generation, attempt.revision, attempt.leaseToken, attempt.physicalCollection, provider, name, id, profile, digest, digest, manifest]);
                await db.query('select rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)', [s.tenantId, s.corpusId, documentId, attempt.generation, attempt.revision, attempt.leaseToken, attempt.physicalCollection, prepared.manifestDigest]);
            }
            else
                await db.query(`insert into document_assets(tenant_id,corpus_id,external_document_id,original_name,content_type,source_hash,metadata) values($1,$2,$3,$4,'text/plain',$5,$6::jsonb)`, [s.tenantId, s.corpusId, documentId, documentId + '.txt', prepared.contentVersion, JSON.stringify({ source_kind: 'text', persistence_status: 'ready', document: { trustLevel: 'external' } })]);
            return { s, attempt, prepared };
        }
        const published = await staged('published', true), oldView = await readPublicationView(scope, db);
        assert.equal(oldView.documents.length, 1);
        const expectedRevision = (await db.query('select revision::text from document_publication_heads where document_id=$1', ['published'])).rows[0].revision, request = { scope: published.s, requestId: randomUUID(), expectedRevision, actorId: 'fixture-operator', action: 'delete' };
        const applicationFunctions = ['rag_request_publication_withdrawal', 'rag_read_publication_withdrawal', 'rag_read_publication_lifecycle_state', 'rag_read_publication_reenable_preparation', 'rag_request_publication_reenable', 'rag_read_publication_reenable_request', 'rag_acquire_publication_reader_pin', 'rag_finish_publication_reader_pin', 'rag_inspect_publication_cleanup_references', 'rag_bind_publication_lifecycle_http_request', 'rag_read_publication_lifecycle_http_request_id'];
        const privateFunctions = ['rag_publication_control_before_lifecycle_epoch', 'rag_publish_document_generation_before_lifecycle_epoch', 'rag_enqueue_publication_request_before_lifecycle_epoch', 'rag_request_publication_withdrawal_before_runtime', 'rag_publication_control', 'rag_publish_document_generation', 'rag_claim_publication_request', 'rag_begin_publication_claim', 'rag_publish_publication_claim', 'rag_reserve_publication_resource_gc', 'rag_acquire_publication_backup_pin'];
        const functionAcl = (await db.query(`select p.proname, has_function_privilege($1,p.oid,'EXECUTE') as allowed,
            exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') as public_execute
            from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=any($2::text[])`, [appRole, [...applicationFunctions, ...privateFunctions]])).rows;
        assert.equal(functionAcl.length, applicationFunctions.length + privateFunctions.length);
        for (const entry of functionAcl) {
            assert.equal(entry.allowed, applicationFunctions.includes(entry.proname), entry.proname + ' must have its bounded application privilege');
            assert.equal(entry.public_execute, false, entry.proname + ' must not allow PUBLIC execution');
        }
        const privateTables = ['document_publication_withdrawals', 'publication_cleanup_requests', 'publication_request_admissions', 'publication_reenable_requests', 'publication_resource_backends', 'publication_resources', 'publication_resource_roots', 'publication_resource_root_members', 'publication_resource_pins', 'publication_resource_pin_members', 'publication_resource_gc_proofs', 'publication_resource_pin_reconciliations', 'publication_lifecycle_http_requests'];
        for (const table of privateTables) {
            const privileges = (await db.query("select has_table_privilege($1,$2,'SELECT') or has_table_privilege($1,$2,'INSERT') or has_table_privilege($1,$2,'UPDATE') or has_table_privilege($1,$2,'DELETE') as allowed", [appRole, 'public.' + table])).rows[0];
            assert.equal(privileges.allowed, false, table + ' must remain private to the protocol');
        }
        let receipt;
        await db.query(`set role "${appRole}"`);
        try {
            // HTTP authorization grants the bounded protocol, never direct state access or private bypasses.
            receipt = await store.requestWithdrawal(request);
            assert.deepEqual(await store.readRequest({ scope: published.s, requestId: request.requestId }), receipt);
            await assert.rejects(db.query('select * from publication_cleanup_requests'), e => e.code === '42501');
            await assert.rejects(db.query('select rag_request_publication_withdrawal_before_runtime($1,$2,$3,$4,$5,$6,$7,$8)', [request.requestId, scope.tenantId, scope.corpusId, 'published', expectedRevision, request.actorId, 'delete', ['external']]), e => e.code === '42501');
        } finally {
            await db.query('reset role');
        }
        assert.equal(receipt.cleanupState, 'pending_reference_proof');
        assert.equal(receipt.executable, false);
        assert.equal(receipt.withdrawalRevision, (BigInt(expectedRevision) + 1n).toString());
        assert.deepEqual(await store.requestWithdrawal(request), receipt);
        assert.deepEqual(await store.readRequest({ scope: published.s, requestId: request.requestId }), receipt);
        await assert.rejects(store.requestWithdrawal({ ...request, action: 'revoke' }), e => e.status === 409);
        for (const change of [{ tenantId: 'foreign' }, { corpusId: 'foreign' }, { documentId: 'foreign' }, { allowedTrustLevels: ['trusted'] }]) {
            const hidden = { ...request, scope: { ...published.s, ...change } };
            await assert.rejects(store.requestWithdrawal(hidden), e => e.status === 404);
            await assert.rejects(store.requestWithdrawal({ ...hidden, requestId: randomUUID() }), e => e.status === 404);
        }
        await assert.rejects(db.query('delete from publication_cleanup_requests where request_id=$1', [request.requestId]), e => e.code === '23514');
        await assert.rejects(db.query('update publication_cleanup_requests set executable=false where request_id=$1', [request.requestId]), e => e.code === '23514');
        await assert.rejects(db.query('delete from document_publication_withdrawals where request_id=$1', [request.requestId]), e => e.code === '23514');
        assert.deepEqual(await store.readRequest({scope:published.s,requestId:request.requestId}),receipt);

        await assert.rejects(assertPublicationViewCurrent(oldView, scope, db));
        await assert.rejects(readPublicationChunk(oldView, 'published', 0, scope, db));
        assert.equal((await readPublicationView(scope, db)).documents.length, 0);
        const retained = (await db.query('select count(*)::int n from document_publication_assets where document_id=$1', ['published'])).rows[0].n;
        assert.equal(retained, 1);
        const missing = { ...request, scope: { ...published.s, documentId: 'missing' }, requestId: randomUUID() };
        await assert.rejects(store.requestWithdrawal(missing), e => e.status === 404);
        assert.equal((await db.query('select count(*)::int n from document_publication_heads where document_id=$1', ['missing'])).rows[0].n, 0);
        assert.equal(await store.readRequest({ scope: { ...published.s, tenantId: 'foreign' }, requestId: request.requestId }), undefined);
        const pending = await staged('pending');
        const pendingRequest = { ...request, scope: pending.s, requestId: randomUUID(), expectedRevision: pending.attempt.revision };
        await store.requestWithdrawal(pendingRequest);
        await assert.rejects(control.renew(pending.attempt));
        const racing = await staged('racing');
        other = new pg.Client({ connectionString: url });
        await other.connect();
        const concurrent = new PostgresPublicationLifecycleStore(other);
        const base = { ...request, scope: racing.s, expectedRevision: racing.attempt.revision };
        const results = await Promise.allSettled([store.requestWithdrawal({ ...base, requestId: randomUUID() }), concurrent.requestWithdrawal({ ...base, requestId: randomUUID() })]);
        assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
        assert.equal(results.filter(r => r.status === 'rejected' && r.reason.status === 409).length, 1);
        await other.end();
        other = undefined;
        const collisionA=await staged('collision-a'),collisionB=await staged('collision-b'),collisionId=randomUUID();
        other=new pg.Client({connectionString:url});await other.connect();
        const collisionStore=new PostgresPublicationLifecycleStore(other);
        const collision=await Promise.allSettled([store.requestWithdrawal({...request,scope:collisionA.s,requestId:collisionId,expectedRevision:collisionA.attempt.revision}),collisionStore.requestWithdrawal({...request,scope:collisionB.s,requestId:collisionId,expectedRevision:collisionB.attempt.revision})]);
        assert.equal(collision.filter(r=>r.status==='fulfilled').length,1);
        assert.equal(collision.filter(r=>r.status==='rejected'&&r.reason.status===404).length,1);
        assert.equal((await db.query("select count(*)::int n from document_publication_heads where document_id in ('collision-a','collision-b') and revoked")).rows[0].n,1);
        await other.end();other=undefined;
        const rollback = await staged('rollback');
        const rollbackRequest = { ...request, scope: rollback.s, requestId: randomUUID(), expectedRevision: rollback.attempt.revision };
        const beforeHead = (await db.query('select generation::text,revision::text,revoked from document_publication_heads where document_id=$1', ['rollback'])).rows[0];
        await db.query(`create function public.t07_fail_cleanup_fixture() returns trigger language plpgsql as $$begin raise exception 'synthetic cleanup insert failure' using errcode='P0001'; end$$`);
        await db.query('create trigger t07_fail_cleanup_fixture before insert on public.publication_cleanup_requests for each row execute function public.t07_fail_cleanup_fixture()');
        try {
            await assert.rejects(store.requestWithdrawal(rollbackRequest));
        }
        finally {
            await db.query('drop trigger t07_fail_cleanup_fixture on public.publication_cleanup_requests');
            await db.query('drop function public.t07_fail_cleanup_fixture()');
        }
        assert.deepEqual((await db.query('select generation::text,revision::text,revoked from document_publication_heads where document_id=$1', ['rollback'])).rows[0], beforeHead);
        assert.equal((await db.query('select count(*)::int n from document_publication_withdrawals where request_id=$1', [rollbackRequest.requestId])).rows[0].n, 0);
        assert.equal((await db.query('select status from document_publication_attempts where document_id=$1', ['rollback'])).rows[0].status, 'staging');
        const revoked = await store.requestWithdrawal({ ...rollbackRequest, action: 'revoke' });
        assert.equal(revoked.cleanupState, null);
        assert.equal(revoked.executable, false);
        assert.equal((await db.query('select count(*)::int n from publication_cleanup_requests where request_id=$1', [rollbackRequest.requestId])).rows[0].n, 0);
        const lost = await staged('lost-ack');
        const lostRequest = { ...request, scope: lost.s, requestId: randomUUID(), expectedRevision: lost.attempt.revision };
        let dropped = false;
        const lossy = new PostgresPublicationLifecycleStore({ async query(sql, params) { const result = await db.query(sql, params); if (!dropped && sql.includes('rag_request_publication_withdrawal')) {
                dropped = true;
                throw Object.assign(new Error('synthetic lost acknowledgment'), { code: 'ECONNRESET' });
            } return result; } });
        await assert.rejects(lossy.requestWithdrawal(lostRequest), e => e.status === 503 && e.requestId === lostRequest.requestId);
        const reconciled = await store.readRequest({ scope: lost.s, requestId: lostRequest.requestId });
        assert.equal(reconciled.cleanupState, 'pending_reference_proof');
        assert.equal(reconciled.executable, false);
        report.verified = { atomicWithdrawalAndIntent: true, currentCitationInvalidation: true, retainedSource: true, idempotentReplay: true, conflictingReplay: true, crossScopeReadIsolation: true, noPhantomHead: true, publicExecutionDenied: true, boundedApplicationExecution: true, privateProtocolTablesDenied: true, privateBaseExecutionDenied: true, staleWorkerFenced: true, concurrentCas: true, lostAcknowledgmentReconciled: true, cleanupBlocked: true, crossScopeWriteIndistinguishable:true, immutableCleanupIntent:true, concurrentCrossDocumentUuidCollision:true, queueFailureRollsBackWholeMutation: true, revokeWithoutCleanup: true };
        report.elapsedMs = performance.now() - start;
        report.status = 'passed';
        passed = true;
    }
    catch (error) {
        report.status = 'failed';
        report.error = { name: error.name, message: error.message };
        throw error;
    }
    finally {
        await Promise.allSettled([db?.end(), other?.end()]);
        if (passed) {
            const inspect = JSON.parse(docker('inspect', containerId))[0];
            assert.equal(inspect.Id, containerId);
            assert.equal(inspect.Name, '/' + containerName);
            assert.equal(inspect.Config.Image, 'postgres:17-bookworm');
            assert.deepEqual(inspect.HostConfig.Tmpfs, { '/var/lib/postgresql/data': 'rw,size=512m' });
            assert.equal(inspect.Mounts.filter(m => m.Type === 'volume' || m.Type === 'bind').length, 0);
            docker('stop', containerId);
            await unlink(envPath);
            report.containerRemoved = true;
            report.testCredentialsDestroyed = true;
        }
        await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
        process.stdout.write(JSON.stringify({ t07Drill: report.status, reportPath }) + '\n');
    }
});
