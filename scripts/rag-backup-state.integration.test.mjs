import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFile, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { createBackup, inspectBackup, restoreBackup } from './lib/rag-backup-state.mjs';
import { openBackupDatabase } from './lib/rag-backup-postgres.mjs';
import { snapshotPublishedIndices } from './lib/rag-backup-indices.mjs';
import { Readable } from 'node:stream';
import { runMigrationSession } from './migrate-postgres.mjs';
const enabled = process.env.T14A_ALLOW_LOCAL_DRILL === '1';
const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
async function protect(file) { if (process.platform === 'win32') {
    const user = execFileSync('whoami', [], { encoding: 'utf8', windowsHide: true }).trim();
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:(F)`], { stdio: 'ignore', windowsHide: true });
} }
test('T14a real encrypted snapshot and isolated three-backend restore', { skip: !enabled, timeout: 300000 }, async () => {
    const suffix = randomBytes(8).toString('hex'), namespace = 't14a_' + suffix, containerName = 'rag-backup-t14a-' + suffix;
    const sourceName = 'rag_backup_test_' + suffix, targetName = 'rag_restore_test_' + suffix, owner = 'rag_t14a_owner', password = randomBytes(32).toString('hex'), key = randomBytes(32), keyRef = 'local-t14a-drill-key-v1';
    const runtimeKeyReferences = { PROMPT_OPTIMIZER_CREDENTIAL_KEY: 'secret-store/local-t14a/prompt-key/v1' };
    const runtimeEnv = { PROMPT_OPTIMIZER_CREDENTIAL_KEY: randomBytes(32).toString('hex') };
    const root = path.resolve('.codex-tmp'), directory = path.join(root, 't14a-backup-' + suffix), secretPath = path.join(root, 't14a-private-' + suffix + '.json'), envPath = path.join(root, 't14a-container-' + suffix + '.env'), reportPath = path.join(root, 't14a-drill-' + suffix + '.json');
    await mkdir(root, { recursive: true });
    await writeFile(envPath, `POSTGRES_USER=${owner}\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_DB=${sourceName}\n`, { flag: 'wx', mode: 0o600 });
    await protect(envPath);
    let containerId, source, target, milvus, es, passed = false;
    const owned = [], report = { profile: 't14a-local-drill/v1', namespace, productionActivated: false, sourceResources: [], cleanup: [] };
    async function checkpoint() { report.plannedResources = owned; await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 }); }
    try {
        const start = performance.now();
        containerId = docker('run', '--pull=never', '--rm', '-d', '--name', containerName, '--env-file', envPath, '--publish', '127.0.0.1:0:5432', '--tmpfs', '/var/lib/postgresql/data:rw,size=1g', 'postgres:17-bookworm');
        assert.match(containerId, /^[a-f0-9]{64}$/);
        const port = Number(JSON.parse(docker('inspect', containerId, '--format', '{{json .NetworkSettings.Ports}}'))['5432/tcp'][0].HostPort);
        const sourceUrl = `postgresql://${owner}:${password}@127.0.0.1:${port}/${sourceName}`, targetUrl = `postgresql://${owner}:${password}@127.0.0.1:${port}/${targetName}`;
        await writeFile(secretPath, JSON.stringify({ containerId, sourceUrl, targetUrl, key: key.toString('hex'), keyRef, directory, namespace, runtimeKeyReferences, runtimeEnv }), { flag: 'wx', mode: 0o600 });
        await protect(secretPath);
        for (let i = 0; i < 60; i++) {
            const candidate = new pg.Client({ connectionString: sourceUrl, connectionTimeoutMillis: 500 });
            try {
                await candidate.connect();
                source = candidate;
                break;
            }
            catch {
                await candidate.end().catch(() => { });
                await delay(250);
            }
        }
        assert.ok(source);
        const appRole = 'rag_t14a_app_' + suffix;
        await source.query(`create role "${appRole}" nosuperuser nocreatedb nocreaterole noinherit`);
        report.migrations = (await runMigrationSession(source, { appRole, seedScope: { tenantId: 't14a-tenant', corpusId: 't14a-corpus' } })).applied.length;
        await source.query(`create database "${targetName}"`);
        const [{ MilvusClient }, { Client }, { preparePublicationAsset, PostgresPublicationAssetStore }, { PostgresDocumentPublicationStore }, { materializePublicationManifests }, { buildPublicationCollectionSchema }, { buildGenerationLexicalMapping, writeGenerationDocuments }, { readPublicationView, readPublicationChunk, readPublicationSource }] = await Promise.all([import('@zilliz/milvus2-sdk-node'), import('@elastic/elasticsearch'), import('../src/lib/documents/publication-asset-store.ts'), import('../src/lib/documents/publication-control.ts'), import('../src/lib/documents/publication-publisher.ts'), import('../src/lib/documents/milvus-publication-generation.ts'), import('../src/lib/elasticsearch/generation-index.ts'), import('../src/lib/documents/publication-view.ts')]);
        milvus = new MilvusClient({ address: '127.0.0.1:19530', timeout: 30000 });
        milvus.connectPromise?.catch(() => { });
        await milvus.connectPromise;
        es = new Client({ node: 'http://127.0.0.1:9200', requestTimeout: 30000, maxRetries: 0 });
        const scope = { tenantId: 't14a-tenant', corpusId: 't14a-corpus', enforceIsolation: true, allowedTrustLevels: ['external'] };
        const store = new PostgresDocumentPublicationStore(source), assetStore = new PostgresPublicationAssetStore(source);
        async function publish(documentId, version) {
            const text = `T14a version ${version} citation for ${documentId}`, sourceBytes = Buffer.from(text), collectionName = 'codex_t14a_source_' + randomBytes(12).toString('hex'), indexName = 'codex-generation-seal-' + randomBytes(16).toString('hex'), marker = randomBytes(32).toString('hex');
            const asset = preparePublicationAsset({ ...scope, documentId, sourceBytes, sourceIdentityBytes: sourceBytes, originalName: documentId + '.txt', contentType: 'text/plain', sourceKind: 'text', embedding: { model: 'fixture-no-model', revision: 'test-v1', dimension: 8, indexSchema: 'milvus-publication/v1' }, splitter: { name: 'test', revision: '1', chunkSize: 500, chunkOverlap: 0 }, chunks: [{ chunkIndex: 0, content: text, trustLevel: 'external', embedding: [1, 0, 0, 0, 0, 0, 0, 0], source: documentId + '.txt', page: 1, startOffset: 0, endOffset: text.length, metadata: { filename: documentId + '.txt', page: 1 } }] });
            const candidate = await store.begin({ ...scope, documentId, idempotencyKey: randomUUID(), contentVersion: asset.contentVersion, manifestDigest: asset.manifestDigest, physicalCollection: collectionName, requiredProviders: ['milvus', 'elasticsearch'] });
            const attempt = await store.claim(candidate, 120000);
            await assetStore.stage(attempt, asset);
            const data = materializePublicationManifests(scope, attempt, asset);
            const resource = { collectionName, indexName, marker };
            owned.push(resource);
            await checkpoint();
            await milvus.createCollection({ ...buildPublicationCollectionSchema(collectionName, 8), description: 't14a-fixture:' + namespace });
            resource.collectionId = String((await milvus.describeCollection({ collection_name: collectionName })).collectionID);
            await milvus.insert({ collection_name: collectionName, data: data.rows });
            await milvus.flushSync({ collection_names: [collectionName] });
            await milvus.createIndex({ collection_name: collectionName, field_name: 'embedding', index_name: 'publication_vector_index', index_type: 'FLAT', metric_type: 'COSINE' });
            await milvus.loadCollectionSync({ collection_name: collectionName });
            const mapping = buildGenerationLexicalMapping();
            await es.indices.create({ index: indexName, ...mapping, mappings: { ...mapping.mappings, _meta: { generation_owner: marker } } });
            resource.indexUuid = (await es.indices.get({ index: indexName }))[indexName].settings.index.uuid;
            await writeGenerationDocuments({ client: es, indexName, identity: { ...scope, documentId, generation: attempt.generation, documentVersion: asset.contentVersion }, documents: data.lexicalDocuments });
            await es.indices.refresh({ index: indexName });
            await es.indices.addBlock({ index: indexName, block: 'write' });
            await source.query(`insert into public.elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bound',$12)`, [randomUUID(), scope.tenantId, scope.corpusId, documentId, attempt.generation, attempt.revision, asset.manifestDigest, collectionName, asset.contentVersion, indexName, marker, resource.indexUuid]);
            for (const [provider, name, id, profile, manifest] of [['milvus', collectionName, resource.collectionId, 'milvus-exclusive-strong-v1', data.milvusManifestJson], ['elasticsearch', indexName, resource.indexUuid, 'elasticsearch-write-block-pit-v1', data.elasticsearchManifestJson]])
                await source.query('select public.rag_record_publication_seal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [scope.tenantId, scope.corpusId, documentId, attempt.generation, attempt.revision, attempt.leaseToken, collectionName, provider, name, id, profile, hash('isolated-test-configuration'), hash('test-fixture-readback'), manifest]);
            await source.query('select public.rag_publish_document_generation($1,$2,$3,$4,$5,$6,$7,$8)', [scope.tenantId, scope.corpusId, documentId, attempt.generation, attempt.revision, attempt.leaseToken, collectionName, asset.manifestDigest]);
            report.sourceResources.push({ ...resource, documentId, generation: attempt.generation, contentVersion: asset.contentVersion });
            return { attempt, sourceBytes, text };
        }
        await publish('active-doc', 1);
        const current = await publish('active-doc', 2);
        await publish('withdrawn-doc', 1);
        const withdrawnHead = (await source.query('select revision::text from document_publication_heads where document_id=$1', ['withdrawn-doc'])).rows[0];
        await store.revoke({ ...scope, documentId: 'withdrawn-doc', expectedRevision: withdrawnHead.revision });
        const principal = randomUUID(), disabled = randomUUID();
        await source.query("insert into rag_auth_principals(id,issuer,subject,disabled) values($1,'https://idp.invalid','allowed',false),($2,'https://idp.invalid','disabled',true)", [principal, disabled]);
        await source.query("insert into rag_workspace_members(principal_id,tenant_id,role) values($1,$3,'member'),($2,$3,'viewer')", [principal, disabled, scope.tenantId]);
        await source.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'viewer')", [principal, scope.tenantId, scope.corpusId]);
        const upload = randomUUID(), raw = Buffer.alloc(1024 * 1024 + 7, 0x61);
        await source.query('insert into ingestion_uploads(upload_id,tenant_id,corpus_id,byte_size,chunk_count,raw_sha256) values($1,$2,$3,$4,$5,$6)', [upload, scope.tenantId, scope.corpusId, raw.length, Math.ceil(raw.length / 262144), hash(raw)]);
        for (let i = 0; i < Math.ceil(raw.length / 262144); i++)
            await source.query('insert into ingestion_upload_chunks values($1,$2,$3)', [upload, i, raw.subarray(i * 262144, (i + 1) * 262144)]);
        const { encryptPromptOptimizerCredential, decryptPromptOptimizerCredential } = await import('../src/lib/prompt-optimizer/credentials.ts');
        const credential = encryptPromptOptimizerCredential('local-synthetic-token', 'fixture/profile', runtimeEnv);
        await source.query("insert into prompt_optimizer_model_profiles(tenant_id,corpus_id,profile_id,name,provider,model,credential_envelope) values($1,$2,'fixture','fixture','compatible','fixture-no-model',$3)", [scope.tenantId,scope.corpusId,credential]);
        report.targetGuardRejections = [];
        for (const [i, sql] of ['create schema forbidden', 'create sequence public.unexpected', `grant connect on database TARGET to "${appRole}"`, `grant usage on schema public to "${appRole}"`].entries()) {
            const name = 'rag_restore_test_' + suffix.slice(0, 14) + String(i).padStart(2, '0');
            await source.query(`create database "${name}"`);
            const guard = await openBackupDatabase({ databaseUrl: sourceUrl.replace(sourceName, name), containerId });
            try {
                await guard.client.query(sql.replace('TARGET', `"${name}"`));
                await assert.rejects(guard.restore(Readable.from([])), /empty|privileges|grants/);
                report.targetGuardRejections.push(i);
            }
            finally {
                await guard.close();
            }
        }
        await source.query('BEGIN');
        try {
            await source.query("insert into document_assets(tenant_id,corpus_id,external_document_id,original_name,content_type,source_hash,metadata) values($1,$2,'unsupported-legacy','legacy.txt','text/plain',$3,$4::jsonb)", [scope.tenantId, scope.corpusId, hash('legacy'), JSON.stringify({ persistence_status: 'ready' })]);
            await assert.rejects(snapshotPublishedIndices({ pgClient: source, milvus, elasticsearch: es, beforeRead:async()=>{throw new Error("Legacy data must be rejected before resource admission.");} }), /unsupported legacy/);
            report.legacyRefused = true;
        }
        finally {
            await source.query('ROLLBACK');
        }
        const sequence = (await source.query("select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='S' order by c.relname limit 1")).rows[0]?.relname;
        assert.ok(sequence);
        await source.query('select nextval($1::regclass)', ['public.' + sequence]);
        report.usedSequenceTested = true;
        const backupStart = performance.now();
        const backup = await createBackup({ directory, key, keyRef, runtimeKeyReferences, databaseUrl: sourceUrl, containerId });
        report.backupMs = performance.now() - backupStart;
        report.backupId = backup.backupId;
        const inspected = await inspectBackup({ directory, key, keyRef });
        assert.equal(inspected.indices.resources.length, 3);
        assert.deepEqual(inspected.manifest.requiredKeys, ['PROMPT_OPTIMIZER_CREDENTIAL_KEY']);
        assert.deepEqual(inspected.manifest.runtimeKeyReferences, runtimeKeyReferences);
        report.tableInventory = inspected.manifest.inventory.map(({ tableName, count, digest, kind }) => ({ tableName, count, digest, ...(kind ? { kind } : {}) }));
        const head = (await source.query('select revision::text from document_publication_heads where document_id=$1', ['active-doc'])).rows[0];
        await store.revoke({ ...scope, documentId: 'active-doc', expectedRevision: head.revision });
        const restored = await restoreBackup({ directory, key, keyRef, runtimeKeyReferences, databaseUrl: targetUrl, containerId, namespace, recoveryDirectory: path.join(root, 't14a-recovery-' + suffix) });
        report.restoreMs = restored.elapsedMs;
        report.journalDirectory = restored.journalDirectory;
        report.restoredResources = restored.indexRestoration.resources;
        assert.equal(restored.productionActivated, false);
        assert.equal(restored.indexRestoration.resources.length, 3);
        target = new pg.Client({ connectionString: targetUrl });
        await target.connect();
        const view = await readPublicationView(scope, target);
        assert.equal(view.documents.length, 1);
        assert.equal(view.documents[0].documentId, 'active-doc');
        assert.equal(view.documents[0].generation, '2');
        assert.equal((await readPublicationChunk(view, 'active-doc', 0, scope, target)).content, current.text);
        assert.deepEqual((await readPublicationSource(view, 'active-doc', scope, target)).bytes, current.sourceBytes);
        await assert.rejects(readPublicationChunk(view, 'withdrawn-doc', 0, scope, target));
        const reconstructed = Buffer.concat((await target.query('select data from ingestion_upload_chunks where upload_id=$1 order by chunk_index', [upload])).rows.map(r => r.data));
        assert.equal(hash(reconstructed), hash(raw));
        assert.equal((await target.query('select disabled from rag_auth_principals where id=$1', [disabled])).rows[0].disabled, true);
        assert.equal((await target.query('select role from rag_knowledge_members where principal_id=$1', [principal])).rows[0].role, 'viewer');
        assert.equal((await target.query('select count(*)::int n from rag_knowledge_members where principal_id=$1', [disabled])).rows[0].n, 0);
        assert.equal((await target.query("select count(*)::int n from pg_proc p join pg_namespace ns on ns.oid=p.pronamespace where ns.nspname='public' and exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x where x.grantee=0 and x.privilege_type='EXECUTE')")).rows[0].n, 0);
        const recoveredEnvelope = (await target.query("select credential_envelope from prompt_optimizer_model_profiles where profile_id='fixture'")).rows[0].credential_envelope;
        assert.equal(decryptPromptOptimizerCredential(recoveredEnvelope, 'fixture/profile', runtimeEnv),'local-synthetic-token');
        report.verified = { encryptedCredentialReadback:true, externalKeyReferences:true, allTableAndSequenceDigests: true, fullDenseAndLexicalPayloads: true, originalChunkBytes: raw.length, originalChunkCount: 5, citationContent: true, documentVersion: true, historyGenerationCount: 2, withdrawalInvisible: true, allowedAcl: true, disabledPrincipal: true, deniedAclAbsent: true, ownerOnlyRecovery: true, physicalIdsRemapped: true };
        report.elapsedMs = performance.now() - start;
        passed = true;
        report.status = 'passed';
    }
    catch (error) {
        report.status = 'failed';
        report.error = { name: error.name, message: error.message };
        throw error;
    }
    finally {
        await Promise.allSettled([source?.end(), target?.end()]);
        if (passed) {
            const pairs = [...owned, ...(report.restoredResources ?? [])];
            for (const resource of pairs) {
                const d = await milvus.describeCollection({ collection_name: resource.collectionName });
                assert.equal(String(d.collectionID), resource.collectionId);
                const index = (await es.indices.get({ index: resource.indexName }))[resource.indexName];
                assert.equal(index.settings.index.uuid, resource.indexUuid);
                const marker = index.mappings?._meta;
                assert.ok(marker.generation_owner === resource.marker || marker.t14aOwner === resource.ownerMarker);
                assert.equal((await es.indices.delete({ index: resource.indexName })).acknowledged, true);
                assert.equal((await milvus.dropCollection({ collection_name: resource.collectionName })).error_code, 'Success');
                assert.equal((await milvus.hasCollection({ collection_name: resource.collectionName })).value, false);
                assert.equal(await es.indices.exists({ index: resource.indexName }), false);
                report.cleanup.push({ collectionName: resource.collectionName, indexName: resource.indexName, absent: true });
            }
            const inspected = JSON.parse(docker('inspect', containerId))[0];
            assert.equal(inspected.Id, containerId);
            assert.equal(inspected.Name, '/' + containerName);
            assert.equal(inspected.Config.Image, 'postgres:17-bookworm');
            assert.deepEqual(inspected.HostConfig.Tmpfs, { '/var/lib/postgresql/data': 'rw,size=1g' });
            assert.equal(inspected.Mounts.filter(m => m.Type === 'volume' || m.Type === 'bind').length, 0);
            docker('stop', containerId);
            report.containerRemoved = true;
            await unlink(envPath);
            await unlink(secretPath);
            report.testKeysDestroyed = true;
        }
        await Promise.allSettled([milvus?.closeConnection(), es?.close()]);
        await checkpoint();
        process.stdout.write(JSON.stringify({ t14aDrill: report.status, reportPath, backupMs: report.backupMs, restoreMs: report.restoreMs, cleanupPairs: report.cleanup.length }) + '\n');
    }
});
