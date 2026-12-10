import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCipheriv,createDecipheriv,createHash,randomBytes } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { createBackup, inspectBackup, restoreBackup, inspectRecoveryJournal, parseStateArguments } from './lib/rag-backup-state.mjs';
const key = Buffer.alloc(32, 7), keyRef = 'local-test-key-v1';
const fixture = () => ({ identity: { systemIdentifier: '12345', database: 'rag_backup_test_0123456789abcdef' }, async beginSnapshot() { return '00000001-00000001-1'; }, async inventory() { return [{ tableName: 'public.document_publication_heads', count: 1, digest: 'sha256:' + 'a'.repeat(64) }]; }, async dump(_snapshot, out) { out.end(Buffer.from('binary database secret')); }, async releaseSnapshot() { }, async close() { } });
const ports = { openDatabase: async () => fixture(), snapshotIndices: async () => ({ format: 'test', resources: [] }), createIndexClients: async () => ({ milvus: {}, elasticsearch: {}, close: async () => { } }) };

test('v1 refuses shared source inventory before index reads, dump or complete marker',async()=>local(async root=>{
    const directory=path.join(root,'shared-source'),database=fixture();let calls=0;
    database.inventory=async()=>[{tableName:'corpus_provider_operations',count:1,digest:'sha256:'+'b'.repeat(64)}];
    database.dump=async()=>{calls++;};
    await assert.rejects(createBackup({directory,key,keyRef},{...ports,openDatabase:async()=>database,snapshotIndices:async()=>{calls++;throw new Error('must not read providers');}}),error=>/shared.*v2/i.test(error.cause?.message??''));
    assert.equal(calls,0);await assert.rejects(readFile(path.join(directory,'complete.json')),e=>e.code==='ENOENT');
}));

test('an authenticated older v1 archive with shared inventory is rejected before opening a restore target',async()=>local(async root=>{
    const directory=path.join(root,'older-archive');await createBackup({directory,key,keyRef},ports);
    const filename=path.join(directory,'manifest.bin'),encoded=await readFile(filename);
    const complete=JSON.parse(await readFile(path.join(directory,'complete.json'),'utf8'));
    const aad=Buffer.from(JSON.stringify([complete.format,complete.backupId,complete.createdAt,'manifest']));
    const decipher=createDecipheriv('aes-256-gcm',key,encoded.subarray(8,20));decipher.setAAD(aad);decipher.setAuthTag(encoded.subarray(-16));
    const manifest=JSON.parse(Buffer.concat([decipher.update(encoded.subarray(20,-16)),decipher.final()]).toString('utf8'));
    manifest.inventory.push({tableName:'corpus_publication_roots',count:1,digest:'sha256:'+'c'.repeat(64)});
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(aad);
    const replacement=Buffer.concat([encoded.subarray(0,8),iv,cipher.update(JSON.stringify(manifest)),cipher.final(),cipher.getAuthTag()]);
    await writeFile(filename,replacement);complete.manifestSha256=createHash('sha256').update(replacement).digest('hex');
    await writeFile(path.join(directory,'complete.json'),JSON.stringify(complete));
    let opened=0;await assert.rejects(restoreBackup({directory,key,keyRef,namespace:'t14a_0123456789abcdef',recoveryDirectory:path.join(root,'recovery')},
      {...ports,openDatabase:async()=>{opened++;throw new Error('must not open target');}}),/shared.*v2/i);
    assert.equal(opened,0);
}));
async function local(work) {
    const root = await mkdtemp(path.join(tmpdir(), 'rag-backup-'));
    try {
        await work(root);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
}
test('dry run validates arguments without secrets, clients, or implicit execution', () => { assert.equal(parseStateArguments([], {}, 'backup').execute, false); assert.throws(() => parseStateArguments(['--execute'], {}, 'backup')); assert.throws(() => parseStateArguments(['--unknown'], {}, 'backup')); });
test('backup encrypts database, index rows and manifest; inspect requires matching key reference', async () => local(async (root) => { const directory = path.join(root, 'set'); const result = await createBackup({ directory, key, keyRef, databaseUrl: 'unused', containerId: 'unused' }, ports); assert.equal(result.quarantined, true); const inspected = await inspectBackup({ directory, key, keyRef }); assert.equal(inspected.manifest.inventory.length, 1); assert.ok(!(await readFile(path.join(directory, 'database.bin'))).includes(Buffer.from('database secret'))); await assert.rejects(inspectBackup({ directory, key: Buffer.alloc(32, 8), keyRef })); await assert.rejects(inspectBackup({ directory, key, keyRef: 'wrong' })); await assert.rejects(createBackup({ directory, key, keyRef }, ports)); }));
test('tampered ciphertext or manifest is rejected before opening a restore target', async () => local(async (root) => { const directory = path.join(root, 'set'); await createBackup({ directory, key, keyRef }, ports); const bytes = await readFile(path.join(directory, 'database.bin')); bytes[24] ^= 1; await writeFile(path.join(directory, 'database.bin'), bytes); let opened = false; await assert.rejects(restoreBackup({ directory, key, keyRef, namespace: 't14a_0123456789abcdef', recoveryDirectory: path.join(root, 'recovery') }, { ...ports, openDatabase: async () => { opened = true; return fixture(); } })); assert.equal(opened, false); }));
test('failed dump never publishes a complete backup and closes database and clients', async () => local(async (root) => { let closed = 0; const database = fixture(); database.dump = async (_s, out) => { out.destroy(new Error('dump failed')); throw new Error('dump failed'); }; database.close = async () => { closed++; }; const directory = path.join(root, 'set'); await assert.rejects(createBackup({ directory, key, keyRef }, { ...ports, openDatabase: async () => database })); assert.equal(closed, 1); await assert.rejects(readFile(path.join(directory, 'complete.json'))); }));
test('restore checks exact PG inventory and keeps publication activation quarantined', async () => local(async (root) => {
    const directory = path.join(root, 'set');
    await createBackup({ directory, key, keyRef }, ports);
    let restored = '';
    const database = fixture();
    database.identity = { systemIdentifier: '99999', database: 'rag_restore_test_0123456789abcdef' };
    database.restore = async (input) => {
        for await (const chunk of input)
            restored += chunk.toString();
    };
    const result = await restoreBackup({ directory, key, keyRef, namespace: 't14a_0123456789abcdef', recoveryDirectory: path.join(root, 'recovery') }, { ...ports, openDatabase: async () => database, restoreIndices: async ({ onPlanned, onCreated }) => { await onPlanned({ name: 'new' }); await onCreated({ id: '456' }); return { resources: [], verified: true }; } });
    assert.equal(restored, 'binary database secret');
    assert.equal(result.quarantined, true);
    assert.equal(result.productionActivated, false);
    assert.ok(await readFile(path.join(result.journalDirectory, 'complete.bin')));
}));
test('restore refuses source DB, nonempty/inventory drift, reused journal and invalid namespaces', async () => local(async (root) => {
    const directory = path.join(root, 'set');
    await createBackup({ directory, key, keyRef }, ports);
    await assert.rejects(restoreBackup({ directory, key, keyRef, namespace: 'unsafe' }, { ...ports }));
    await assert.rejects(restoreBackup({ directory, key, keyRef, namespace: 't14a_0123456789abcdef', recoveryDirectory: path.join(root, 'recovery') }, ports));
    const database = fixture();
    database.identity = { systemIdentifier: '999', database: 'rag_restore_test_fedcba9876543210' };
    database.restore = async (input) => {
        for await (const chunk of input) {
            assert.ok(Buffer.isBuffer(chunk));
        }
    };
    database.inventory = async () => [];
    await assert.rejects(restoreBackup({ directory, key, keyRef, namespace: 't14a_fedcba9876543210', recoveryDirectory: path.join(root, 'other-recovery') }, { ...ports, openDatabase: async () => database, restoreIndices: async () => { throw new Error('must not reach indices'); } }));
}));
test('backup rejects symlink ancestry and malformed key material before database access', async () => local(async (root) => { await assert.rejects(createBackup({ directory: path.join(root, 'bad'), key: Buffer.alloc(31), keyRef }, ports)); assert.throws(() => parseStateArguments(['--execute', '--output', path.join(root, 'x')], { RAG_BACKUP_KEY: '00'.repeat(32), RAG_BACKUP_KEY_REF: keyRef }, 'backup')); }));
test('real junction or symlink ancestry is rejected before source access', async () => local(async (root) => {
    const target = path.join(root, 'actual'), link = path.join(root, 'link');
    await mkdir(target);
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    let opened = false;
    await assert.rejects(createBackup({ directory: path.join(link, 'set'), key, keyRef }, { ...ports, openDatabase: async () => { opened = true; return fixture(); } }), /symbolic/);
    assert.equal(opened, false);
}));
test('GCM rejects a modified tag even when the public manifest hash is recomputed', async () => local(async (root) => {
    const directory = path.join(root, 'set');
    await createBackup({ directory, key, keyRef }, ports);
    const filename = path.join(directory, 'manifest.bin');
    const bytes = await readFile(filename);
    bytes[bytes.length - 1] ^= 1;
    await writeFile(filename, bytes);
    const complete = JSON.parse(await readFile(path.join(directory, 'complete.json'), 'utf8'));
    complete.manifestSha256 = createHash('sha256').update(bytes).digest('hex');
    await writeFile(path.join(directory, 'complete.json'), JSON.stringify(complete));
    await assert.rejects(inspectBackup({ directory, key, keyRef }), /authenticate|authenticat|Unsupported state/i);
}));
test('restore reads its authenticated private copy when the original artifact changes later', async () => local(async (root) => {
    const directory = path.join(root, 'set');
    await createBackup({ directory, key, keyRef }, ports);
    let plaintext = '';
    const db = fixture();
    db.identity = { systemIdentifier: '999', database: 'rag_restore_test_0123456789abcdef' };
    db.restore = async (input) => { for await (const chunk of input)
        plaintext += chunk; };
    const result = await restoreBackup({ directory, key, keyRef, namespace: 't14a_0123456789abcdef', recoveryDirectory: path.join(root, 'private') }, { ...ports, openDatabase: async () => { const file = path.join(directory, 'database.bin'); const bytes = await readFile(file); bytes[25] ^= 1; await writeFile(file, bytes); return db; }, restoreIndices: async () => ({ resources: [], verified: true }) });
    assert.equal(result.productionActivated, false);
    assert.equal(plaintext, 'binary database secret');
}));
test('a failed client close cannot publish backup completion', async () => local(async (root) => {
    const directory = path.join(root, 'set');
    await assert.rejects(createBackup({ directory, key, keyRef }, { ...ports, createIndexClients: async () => ({ close: async () => { throw new Error('close failed'); } }) }));
    await assert.rejects(readFile(path.join(directory, 'complete.json')));
}));
test('a different fully valid same-key backup cannot replace the admitted backup set', async () => local(async (root) => {
    const directory = path.join(root, 'first'), second = path.join(root, 'second');
    await createBackup({ directory, key, keyRef }, ports);
    await createBackup({ directory: second, key, keyRef }, ports);
    let opened = false;
    const options = { directory, key, keyRef, namespace: 't14a_0123456789abcdef', get recoveryDirectory() { for (const file of ['database.bin', 'indices.bin', 'manifest.bin', 'complete.json'])
            copyFileSync(path.join(second, file), path.join(directory, file)); return path.join(root, 'recovery'); } };
    await assert.rejects(restoreBackup(options, { ...ports, openDatabase: async () => { opened = true; return fixture(); } }), /Backup set changed/);
    assert.equal(opened, false);
}));

test('encrypted runtime credentials require authenticated external key references on backup and restore',async()=>local(async root=>{
 const db=fixture();db.keyRequirements=async()=>['PROMPT_OPTIMIZER_CREDENTIAL_KEY'];const directory=path.join(root,'missing');await assert.rejects(createBackup({directory,key,keyRef},{...ports,openDatabase:async()=>db}));
 const good=path.join(root,'set'),runtimeKeyReferences={PROMPT_OPTIMIZER_CREDENTIAL_KEY:'secret-store/prompt-key/v1'};await createBackup({directory:good,key,keyRef,runtimeKeyReferences},{...ports,openDatabase:async()=>db});const info=await inspectBackup({directory:good,key,keyRef});assert.deepEqual(info.manifest.runtimeKeyReferences,runtimeKeyReferences);assert.deepEqual(info.manifest.requiredKeys,['PROMPT_OPTIMIZER_CREDENTIAL_KEY']);let opened=false;await assert.rejects(restoreBackup({directory:good,key,keyRef,namespace:'t14a_0123456789abcdef'},{...ports,openDatabase:async()=>{opened=true;return fixture();}}),/Required runtime key/);assert.equal(opened,false);
}));

test('failed restore reports its private journal and supports authenticated read-only inspection',async()=>local(async root=>{
 const directory=path.join(root,'set'),recoveryDirectory=path.join(root,'recovery'),namespace='t14a_0123456789abcdef';await createBackup({directory,key,keyRef},ports);const db=fixture();db.identity={systemIdentifier:'999',database:'rag_restore_test_0123456789abcdef'};db.restore=async input=>{for await(const chunk of input)assert.ok(Buffer.isBuffer(chunk));};
 await assert.rejects(restoreBackup({directory,key,keyRef,namespace,recoveryDirectory},{...ports,openDatabase:async()=>{const file=path.join(directory,'database.bin');const bytes=await readFile(file);bytes[25]^=1;await writeFile(file,bytes);return db;},restoreIndices:async({onPlanned})=>{await onPlanned([{collectionName:'planned-new-resource'}]);throw new Error('unknown create outcome');}}),error=>error.journalDirectory===recoveryDirectory);
 await assert.rejects(inspectBackup({directory,key,keyRef}));
 const journal=await inspectRecoveryJournal({directory,key,keyRef,namespace,recoveryDirectory});assert.equal(journal.completion,null);assert.equal(journal.incomplete,false);assert.deepEqual(journal.entries.map(e=>e.kind),['target','planned','failed']);assert.equal(journal.entries[1].value[0].collectionName,'planned-new-resource');assert.equal(journal.productionActivated,false);
}));

test('backup resources stay pinned through durable completion, while RPC failure retains unknown protection',async()=>local(async root=>{
 const events=[],db=fixture();db.acquireBackupReferences=async(resources,pinId)=>{events.push('pin');return{mode:'managed-registry',pinId,async finish(outcome){events.push(outcome);if(outcome==='settled')assert.ok(await readFile(path.join(root,'set','complete.json')));}};};
 const pinPorts={...ports,openDatabase:async()=>db,snapshotIndices:async({beforeRead})=>{await beforeRead([]);events.push('rpc');return{resources:[]};}};await createBackup({directory:path.join(root,'set'),key,keyRef},pinPorts);assert.deepEqual(events,['pin','rpc','settled']);events.length=0;await assert.rejects(createBackup({directory:path.join(root,'failed'),key,keyRef},{...pinPorts,snapshotIndices:async({beforeRead})=>{await beforeRead([]);events.push('rpc');throw new Error('unknown remote read');}}));assert.deepEqual(events,['pin','rpc','unknown']);
}));
