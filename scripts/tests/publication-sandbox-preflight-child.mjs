import assert from 'node:assert/strict';
import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import pg from 'pg';
import { readSandboxConfig, writeConnectionFiles } from '../../deploy/publication-sandbox/sandbox.mjs';
import { bootstrapSandbox, verifySandbox } from '../../deploy/publication-sandbox/bootstrap.mjs';
import { grantSandboxPublisher } from '../../deploy/publication-sandbox/publisher-db.mjs';
import { loadMigrations, runMigrationSession } from '../migrate-postgres.mjs';
import { runPublicationOnce } from '../publication-worker.mjs';
import { verifyMigrationInventory } from './publication-sandbox-migration-contract.mjs';
import { writeSandboxResult } from './publication-sandbox-result.mjs';

// Match the existing native integration harness; TSX maps these TS modules to
// CommonJS in this checkout and does not expose their named ESM exports.
registerHooks({ resolve(s, c, next) { try { return next(s, c); } catch (error) {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && s.startsWith('.') && !s.endsWith('.ts')) return next(s + '.ts', c);
  throw error;
} } });
let stage = 'imports';
const clients = [];
try {
  // Reject a non-opt-in invocation before loading the expensive publication
  // graph. This child is used as a safety preflight; a missing local-drill
  // opt-in must never leave SDK imports or module-level clients alive.
  stage = 'fresh-config';
  const [id, mode, extra] = process.argv.slice(2), lifecycle = mode === '--lifecycle', publish = mode === '--publish' || lifecycle;
  if (process.env[lifecycle ? 'RAG_PUBLICATION_LIFECYCLE_ALLOW_LOCAL_DRILL' : publish ? 'RAG_PUBLICATION_DOCUMENT_ALLOW_LOCAL_DRILL' : 'RAG_PUBLICATION_PREFLIGHT_ALLOW_LOCAL_DRILL'] !== '1'
    || !/^[a-f0-9]{24}$/.test(id ?? '') || mode && !publish || extra) throw new Error('Invalid fresh preflight invocation.');
  const [{ TrustedPublicationService }, { assertPublisherPostgresCapability }, { PublicationRequestQueue }, { runDocumentPublication }] = await Promise.all([
    import('../../src/lib/documents/publication-trusted-service.ts'),
    import('../../src/lib/documents/publication-publisher-capability.ts'),
    import('../../src/lib/documents/publication-request-queue.ts'),
    import('./publication-sandbox-document-fixture.mjs'),
  ]);
  const config = readSandboxConfig(id, { bootstrap: true });
  stage = 'bootstrap';
  await bootstrapSandbox(config);
  const baseline = await verifySandbox(config);
  writeConnectionFiles(config);
  const connect = async (user, password) => {
    const client = new pg.Client({ host: '127.0.0.1', port: config.ports.postgres, database: config.database,
      user, password, connectionTimeoutMillis: 5000, statement_timeout: 30000, query_timeout: 35000 });
    clients.push(client); await client.connect(); return client;
  };
  const owner = await connect('pub_migration', config.credentials.dbMigration);
  stage = 'migrations';
  assert.equal((await owner.query("select to_regclass('public.rag_schema_migrations') as ledger")).rows[0].ledger, null);
  const migrations = await loadMigrations();
  const applied = await runMigrationSession(owner, { migrations, appRole: 'pub_app' });
  assert.deepEqual(applied.applied, migrations.map(row => row.version));
  assert.deepEqual(applied.skipped, []);
  const ledger = (await owner.query('select version,name,checksum from public.rag_schema_migrations order by version')).rows;
  const replay = await runMigrationSession(owner, { migrations, appRole: 'pub_app' });
  const inventory = verifyMigrationInventory(migrations, ledger, replay);
  stage = 'publisher-grants';
  assert.equal((await grantSandboxPublisher(id)).directTableWrites, false);
  const app = await connect('pub_app', config.credentials.dbApp);
  const publisher = await connect('pub_publisher', config.credentials.dbPublisher);
  for (const [client, user] of [[app, 'pub_app'], [publisher, 'pub_publisher']]) {
    assert.equal((await client.query('select current_user=session_user and current_user=$1 as exact_login', [user])).rows[0].exact_login, true);
    for (const table of ['publication_requests', 'document_publication_heads', 'document_publication_provider_seals']) {
      await assert.rejects(client.query('select * from public.' + table), error => error.code === '42501');
    }
  }
  await assert.rejects(app.query('select * from public.rag_claim_publication_request($1::uuid)', ['01234567-89ab-4def-8123-456789abcdef']), error => error.code === '42501');
  await assertPublisherPostgresCapability(publisher);
  stage = 'capability-drift';
  // A real extra table grant must fail the production capability gate. Restore
  // exactly this new grant before the service performs its own strict preflight.
  await owner.query('grant select on public.document_publication_heads to pub_publisher');
  try {
    await assert.rejects(assertPublisherPostgresCapability(publisher), /Publisher database capability is unavailable or insufficiently isolated/);
  } finally { await owner.query('revoke select on public.document_publication_heads from pub_publisher'); }
  await assertPublisherPostgresCapability(publisher);
  const snapshot = async () => (await owner.query(`select
    (select count(*)::int from publication_requests) as requests,
    (select count(*)::int from document_publication_attempts) as attempts,
    (select count(*)::int from document_publication_provider_seals) as seals,
    (select count(*)::int from publication_operation_intents) as intents,
    (select count(*)::int from publication_grant_events) as grants`)).rows[0];
  const empty = { requests: 0, attempts: 0, seals: 0, intents: 0, grants: 0 };
  assert.deepEqual(await snapshot(), empty);
  let documentDiagnostics;
  if (publish) {
    documentDiagnostics = await runDocumentPublication({ id, config, owner, app, publisher, lifecycle, setStage: value => { stage = value; } });
  } else {
  stage = 'service-preflight-empty-claim';
  let operationId, serviceCalls = 0;
  const operationPath = join(config.path, 'preflight-operation.json');
  await assert.rejects(runPublicationOnce(id, {
    loadSandbox: readSandboxConfig,
    persistOperation(path, operation) {
      assert.equal(path, config.path); operationId = operation;
      const fd = openSync(operationPath, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify({ operationId })); fsyncSync(fd); } finally { closeSync(fd); }
    },
    reportOperation(operation) { assert.equal(JSON.parse(readFileSync(operationPath, 'utf8')).operationId, operation); },
    createService(value) { serviceCalls++; return new TrustedPublicationService(value); },
  }), error => error.code === 'PUBLICATION_CLAIM_UNKNOWN' && error.operationId === operationId);
  assert.equal(serviceCalls, 1);
  assert.equal(await new PublicationRequestQueue(publisher).inspectClaim(operationId), undefined);
  assert.deepEqual(await snapshot(), empty);
  }
  assert.equal((await owner.query("select count(*)::int as held from pg_catalog.pg_locks where locktype='advisory' and classid=1380013904::oid and objid=1347764812::oid")).rows[0].held, 0);
  writeSandboxResult(config.path, { ...baseline, ...inventory, migrationReplaySkipped: true, exactRoleLogins: true,
    appClaimDenied: true, directControlReadsDenied: true, capabilityDriftRejected: true,
    ownerLockReleased: true, ...(publish ? documentDiagnostics : { servicePreflightReachedEmptyClaim: true, emptyClaimRemainsUnknown: true, publicationRowsUnchanged: true }) });
} catch (error) {
  // Keep only a fixed phase and an optional SQLSTATE, never raw SDK messages.
  const code = error?.code ?? error?.cause?.code;
  process.stderr.write(JSON.stringify({ stage, ...(/^[0-9A-Z]{5}$/.test(code ?? '') ? { sqlState: code } : {}) }) + '\n');
  process.exitCode = 1;
} finally { await Promise.allSettled(clients.map(client => client.end())); }
