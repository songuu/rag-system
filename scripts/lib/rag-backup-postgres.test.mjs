import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { openBackupDatabase } from './rag-backup-postgres.mjs';

const containerId = 'a'.repeat(64);
const sourceUrl = 'postgresql://owner:private-password@127.0.0.1:55444/source_db';
function fixture(options = {}) {
  const queries = [], commands = [], children = [];
  let ended = false;
  const client = {
    async connect() {},
    async end() { ended = true; },
    async query(sql) {
      queries.push(sql);
      if (sql.includes('rag_backup_source_guard')) return { rows: [{ supported: options.sourceSupported ?? true }] };
      if (sql.includes('rag_restore_target_guard')) return { rows: [{ owner_matches: options.ownerMatches ?? true, schema_owner_matches: true, empty: options.empty ?? (options.tables?.length === 0), acl_clean: options.aclClean ?? true }] };
      if (sql.includes('pg_control_system')) return { rows: [{ system_identifier: options.systemIdentifier ?? '7412345678901234567', database: options.database ?? 'source_db', user: 'owner', server_version: '170007' }] };
      if (sql.includes("c.relkind='S'")) return { rows: options.sequences ?? [] };
      if (sql.includes("jsonb_build_object('last_value'")) return { rows: [{ row_digest: options.sequenceDigests?.shift() ?? 'c'.repeat(64) }] };
      if (sql.includes('pg_stat_activity')) return { rows: [{ n: options.otherConnections ?? 0 }] };
      if (sql.includes('pg_catalog.pg_class')) return { rows: options.tables ?? [{ table_name: 'document_publication_heads' }, { table_name: 'rag_auth_sessions' }] };
      if (sql.includes('pg_catalog.pg_proc')) return { rows: [{ n: 0 }] };
      if (sql.includes('pg_export_snapshot')) return { rows: [{ snapshot: '00000003-0000001B-1' }] };
      if (sql.startsWith('FETCH')) return { rows: [] };
      return { rows: [] };
    },
  };
  const deps = {
    createClient: () => client,
    async runCommand(binary, args) {
      commands.push({ binary, args });
      if (args[0] === 'inspect') return JSON.stringify([{ Id: containerId, State: { Running: true }, Config: { Image: 'postgres:17-bookworm' }, NetworkSettings: { Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: options.port ?? '55444' }] } } }]);
      return options.containerSystemIdentifier ?? '7412345678901234567';
    },
    spawnCommand(binary, args) {
      commands.push({ binary, args });
      const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => { child.emit('close', null, 'SIGTERM'); };
      children.push(child);
      setImmediate(() => { child.stdout.end(Buffer.from('custom-binary-dump')); child.stderr.end(); child.emit('close', options.exitCode ?? 0, null); });
      return child;
    },
  };
  return { deps, queries, commands, children, get ended() { return ended; } };
}

test('validates DSN, port mapping, system identity and credentials remain absent from argv', async () => {
  for (const databaseUrl of ['postgresql://owner:secret@example.com/source_db', 'postgresql://owner:secret@127.0.0.1:55444/source_db?sslmode=disable', sourceUrl + '#fragment']) {
    await assert.rejects(openBackupDatabase({ databaseUrl, containerId }, fixture().deps), /local|loopback|URL|configuration/i);
  }
  await assert.rejects(openBackupDatabase({ databaseUrl: sourceUrl, containerId: 'rag-postgres' }, fixture().deps), /container/i);
  const f = fixture({ port: '55445' });
  await assert.rejects(openBackupDatabase({ databaseUrl: sourceUrl, containerId }, f.deps), /port|container/i);
  assert.equal(f.ended, true);
  await assert.rejects(openBackupDatabase({ databaseUrl: sourceUrl, containerId }, fixture({ containerSystemIdentifier: '999' }).deps), /identity|instance/i);
  const good = fixture(); const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, good.deps);
  assert.equal(db.identity.database, 'source_db'); assert.equal(db.identity.systemIdentifier, '7412345678901234567');
  assert.ok(!JSON.stringify(good.commands).includes('private-password')); await db.close();
});

test('snapshot locks every public table before exporting and dump preserves binary bytes', async () => {
  const f = fixture(); const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, f.deps);
  const snapshot = await db.beginSnapshot();
  const lock = f.queries.findIndex(sql => sql.startsWith('LOCK TABLE'));
  const exported = f.queries.findIndex(sql => sql.includes('pg_export_snapshot'));
  assert.ok(lock > -1 && exported > lock);
  assert.match(f.queries[lock], /"document_publication_heads".*"rag_auth_sessions".*SHARE MODE/);
  let data = Buffer.alloc(0);
  const sink = new Writable({ write(chunk, encoding, callback) { data = Buffer.concat([data, chunk]); callback(); } });
  await db.dump(snapshot, sink); assert.equal(data.toString(), 'custom-binary-dump');
  const command = f.commands.find(item => item.args.includes('pg_dump'));
  assert.ok(command.args.includes(`--snapshot=${snapshot}`)); assert.ok(command.args.includes('--format=custom'));
  assert.ok(!JSON.stringify(command).includes('private-password')); await db.close();
  assert.ok(f.queries.includes('ROLLBACK'));
});

test('dump refuses a missing or foreign snapshot and child failure is redacted', async () => {
  const f = fixture({ exitCode: 1 }); const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, f.deps);
  const sink = () => new Writable({ write(chunk, encoding, callback) { callback(); } });
  await assert.rejects(db.dump('00000003-0000001B-1', sink()), /snapshot/i);
  const snapshot = await db.beginSnapshot();
  await assert.rejects(db.dump('00000004-0000001B-1', sink()), /snapshot/i);
  await assert.rejects(db.dump(snapshot, sink()), /dump.*failed/i); await db.close();
});

test('restore requires an empty isolated database and never uses destructive clean flags', async () => {
  const source = fixture(); const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, source.deps);
  await assert.rejects(db.restore(Readable.from(['x'])), /isolated|restore/i); await db.close();
  const database = 'rag_restore_test_' + 'b'.repeat(16);
  const nonempty = fixture({ database }); const target = await openBackupDatabase({ databaseUrl: sourceUrl.replace('source_db', database), containerId }, nonempty.deps);
  await assert.rejects(target.restore(Readable.from(['x'])), /empty/i); await target.close();
  const f = fixture({ database, tables: [] }); const restored = await openBackupDatabase({ databaseUrl: sourceUrl.replace('source_db', database), containerId }, f.deps);
  await restored.restore(Readable.from(['x']));
  const command = f.commands.find(item => item.args.includes('pg_restore'));
  for (const expected of ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl']) assert.ok(command.args.includes(expected));
  assert.ok(!command.args.some(value => /--clean|--create/.test(value))); await restored.close();
});

test('inventory opens an owned snapshot when necessary and streams sorted row digests', async () => {
  const f = fixture(); let fetch = 0;
  const original = f.deps.createClient().query;
  f.deps.createClient().query = async sql => sql.startsWith('FETCH') ? { rows: (++fetch % 2 === 1) ? [{ row_digest: 'a'.repeat(64) }, { row_digest: 'b'.repeat(64) }] : [] } : original(sql);
  const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, f.deps);
  assert.equal((await db.inventory()).length, 2); assert.ok(f.queries.includes('ROLLBACK')); await db.beginSnapshot();
  const rows = await db.inventory(); assert.equal(rows.length, 2); assert.equal(rows[0].count, 2); assert.match(rows[0].digest, /^sha256:[a-f0-9]{64}$/);
  assert.ok(f.queries.some(sql => /DECLARE.*ORDER BY row_digest/.test(sql))); await db.close();
});


test('restore refuses other active connections after closing PUBLIC admission', async () => {
  const database = 'rag_restore_test_' + 'b'.repeat(16);
  const f = fixture({ database, tables: [], otherConnections: 1 });
  const db = await openBackupDatabase({ databaseUrl: sourceUrl.replace('source_db', database), containerId }, f.deps);
  await assert.rejects(db.restore(Readable.from(['x'])), /other active connections/i);
  assert.ok(f.queries.some(sql => sql.startsWith('REVOKE ALL PRIVILEGES ON DATABASE')));
  assert.ok(!f.commands.some(command => command.args.includes('pg_restore')));
  await db.close();
});

test('sequence state participates in inventory and drift invalidates a backup', async () => {
  const f = fixture({ tables: [], sequences: [{ sequence_name: 'event_id_seq' }], sequenceDigests: ['a'.repeat(64), 'a'.repeat(64), 'b'.repeat(64)] });
  const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, f.deps);
  const snapshot = await db.beginSnapshot();
  const inventory = await db.inventory();
  assert.deepEqual(inventory, [{ tableName: 'event_id_seq', kind: 'sequence', count: 1, digest: 'sha256:' + 'a'.repeat(64) }]);
  await assert.rejects(db.dump(snapshot, new Writable({ write(chunk, encoding, callback) { callback(); } })), /sequences changed/i);
  assert.ok(!f.commands.some(command => command.args.includes('pg_dump')));
  await db.close();
});


test('restore rejects extra schemas, sequence-only targets, foreign ownership and explicit grants', async () => {
  const database = 'rag_restore_test_' + 'b'.repeat(16);
  for (const options of [{ empty: false, reason: 'extra-schema' }, { empty: false, reason: 'sequence-only' }, { ownerMatches: false, reason: 'foreign-owner' }, { aclClean: false, reason: 'explicit-CONNECT-or-USAGE' }]) {
    const f = fixture({ database, tables: [], ...options });
    const db = await openBackupDatabase({ databaseUrl: sourceUrl.replace('source_db', database), containerId }, f.deps);
    await assert.rejects(db.restore(Readable.from(['x'])), /empty|own|privilege|grant/i, options.reason);
    assert.ok(!f.commands.some(command => command.args.includes('pg_restore')));
    assert.ok(f.queries.some(sql => sql.includes('rag_restore_target_guard')));
    await db.close();
  }
});

test('restore removes global and schema PUBLIC function defaults before pg_restore', async () => {
  const database = 'rag_restore_test_' + 'b'.repeat(16);
  const f = fixture({ database, tables: [] });
  const originalSpawn = f.deps.spawnCommand;
  f.deps.spawnCommand = (binary, args) => {
    if (args.includes('pg_restore')) {
      assert.ok(f.queries.includes('ALTER DEFAULT PRIVILEGES FOR ROLE "owner" REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC'));
      assert.ok(f.queries.includes('ALTER DEFAULT PRIVILEGES FOR ROLE "owner" IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC'));
    }
    return originalSpawn(binary, args);
  };
  const db = await openBackupDatabase({ databaseUrl: sourceUrl.replace('source_db', database), containerId }, f.deps);
  await db.restore(Readable.from(['x'])); await db.close();
});


test('sequence fingerprints cover setval-restorable values, excluding physical log counters', async () => {
  const f = fixture({ tables: [], sequences: [{ sequence_name: 'event_id_seq' }] });
  const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, f.deps);
  await db.inventory();
  const sequenceReads = f.queries.filter(sql => sql.includes('FROM public."event_id_seq"'));
  assert.ok(sequenceReads.length >= 2);
  for (const sql of sequenceReads) {
    assert.match(sql, /jsonb_build_object\('last_value',s\.last_value,'is_called',s\.is_called\)/);
    assert.doesNotMatch(sql, /to_jsonb\(s\)|log_cnt/);
  }
  await db.close();
});


test('backup refuses database objects outside the supported public-table inventory', async () => {
  const f = fixture({ sourceSupported: false });
  const db = await openBackupDatabase({ databaseUrl: sourceUrl, containerId }, f.deps);
  await assert.rejects(db.beginSnapshot(), /supported|inventory|schema/i);
  assert.ok(f.queries.includes('ROLLBACK'));
  assert.ok(!f.commands.some(command => command.args.includes('pg_dump')));
  await db.close();
});

test('snapshot locks protect resource rows while allowing independent durable pin admission',async()=>{const f=fixture({tables:[{table_name:'publication_resources'},{table_name:'publication_resource_pins'},{table_name:'publication_resource_pin_members'}]});const db=await openBackupDatabase({databaseUrl:sourceUrl,containerId},f.deps);await db.beginSnapshot();const sql=f.queries.find(q=>q.startsWith('LOCK TABLE'));assert.match(sql,/"publication_resources"/);assert.equal(sql.includes('"publication_resource_pins"'),false);assert.equal(sql.includes('"publication_resource_pin_members"'),false);await db.close();});

test('a fixed snapshot preserves corpus metadata while independent corpus pin identity inserts remain operational',async()=>{
 const f=fixture({tables:['corpus_publication_heads','corpus_publication_roots','corpus_publication_reader_pins','publication_resources','publication_resource_pins','publication_resource_pin_members'].map(table_name=>({table_name}))});
 const db=await openBackupDatabase({databaseUrl:sourceUrl,containerId},f.deps);await db.beginSnapshot();
 const locked=f.queries.find(q=>q.startsWith('LOCK TABLE'));
 assert.match(locked,/"corpus_publication_heads"/);assert.match(locked,/"corpus_publication_roots"/);assert.match(locked,/"publication_resources"/);
 assert.equal(locked.includes('"corpus_publication_reader_pins"'),false);await db.close();
});

test('candidate pin identity remains in inventory without blocking independent admission',async()=>{
 const f=fixture({tables:['corpus_publication_heads','corpus_candidate_reader_pins','publication_resources'].map(table_name=>({table_name}))});
 const db=await openBackupDatabase({databaseUrl:sourceUrl,containerId},f.deps);await db.beginSnapshot();
 const locked=f.queries.find(q=>q.startsWith('LOCK TABLE'));
 assert.match(locked,/"corpus_publication_heads"/);assert.match(locked,/"publication_resources"/);
 assert.equal(locked.includes('"corpus_candidate_reader_pins"'),false);await db.close();
});

test('managed backup pin tables remain in the snapshot without a blocking SHARE lock',async()=>{
 const f=fixture({tables:['corpus_backup_pins','publication_resource_pins','publication_resource_pin_members','corpus_publication_roots','publication_resources'].map(table_name=>({table_name}))});
 const db=await openBackupDatabase({databaseUrl:sourceUrl,containerId},f.deps);await db.beginSnapshot();
 const locked=f.queries.find(sql=>sql.startsWith('LOCK TABLE'));
 assert.equal(locked.includes('"corpus_backup_pins"'),false);assert.match(locked,/"corpus_publication_roots"/);assert.match(locked,/"publication_resources"/);
 const inventory=await db.inventory();assert.ok(inventory.some(row=>row.tableName==='corpus_backup_pins'));await db.close();
});
