import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { open, mkdir, lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable, PassThrough } from 'node:stream';
import {assertDocumentBackupInventory} from './rag-backup-coverage.mjs';
const execFileAsync = promisify(execFile);
const MAGIC = Buffer.from('RAGBAK01');
const FORMAT = 'rag-consistent-backup/v1';
const MAX_FILE = 2 * 1024 * 1024 * 1024;
const MAX_JSON = 256 * 1024 * 1024;
const sha = /^[a-f0-9]{64}$/;
const namespacePattern = /^t14a_[a-f0-9]{16}$/;
function credentials(key, keyRef) {
    if (!Buffer.isBuffer(key) || key.length !== 32 || typeof keyRef !== 'string' || !/^[-A-Za-z0-9_./:]{1,256}$/.test(keyRef))
        throw new Error('A 32-byte backup key and a non-secret key reference are required.');
}
async function noLinks(target) {
    let current = path.resolve(target);
    while (true) {
        try {
            const info = await lstat(current);
            if (info.isSymbolicLink())
                throw new Error('Backup paths cannot contain symbolic links.');
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        const parent = path.dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
}
export async function createPrivateDirectory(directory) {
    await noLinks(directory);
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === 'win32') {
        const { stdout } = await execFileAsync('whoami', [], { windowsHide: true });
        await execFileAsync('icacls', [path.resolve(directory), '/inheritance:r', '/grant:r', `${stdout.trim()}:(OI)(CI)(F)`], { windowsHide: true });
    }
}
async function writePlainExclusive(filename, value) {
    const file = await open(filename, 'wx', 0o600);
    try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
    }
    finally {
        await file.close();
    }
}
async function safeOpen(filename) {
    await noLinks(filename);
    const handle = await open(filename, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 36 || stat.size > MAX_FILE) {
        await handle.close();
        throw new Error('Invalid encrypted backup file budget.');
    }
    return { handle, size: stat.size };
}
const aad = (header, kind) => Buffer.from(JSON.stringify([FORMAT, header.backupId, header.createdAt, kind]));
async function encryptFile(filename, input, key, associatedData) {
    const handle = await open(filename, 'wx', 0o600);
    const hash = createHash('sha256');
    let size = 0;
    async function put(bytes) {
        size += bytes.length;
        if (size > MAX_FILE)
            throw new Error('Backup encrypted file budget exceeded.');
        hash.update(bytes);
        await handle.writeFile(bytes);
    }
    try {
        const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(associatedData);
        await put(Buffer.concat([MAGIC, iv]));
        for await (const bytes of input)
            await put(cipher.update(bytes));
        await put(cipher.final());
        await put(cipher.getAuthTag());
        await handle.sync();
        return { sha256: hash.digest('hex'), bytes: size };
    }
    finally {
        await handle.close();
    }
}
async function* decryptFile(filename, key, associatedData) {
    const { handle, size } = await safeOpen(filename);
    try {
        const header = Buffer.alloc(20);
        await handle.read(header, 0, 20, 0);
        if (!header.subarray(0, 8).equals(MAGIC))
            throw new Error('Unknown backup encryption profile.');
        const tag = Buffer.alloc(16);
        await handle.read(tag, 0, 16, size - 16);
        const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(8));
        decipher.setAAD(associatedData);
        decipher.setAuthTag(tag);
        let position = 20;
        while (position < size - 16) {
            const buffer = Buffer.alloc(Math.min(1024 * 1024, size - 16 - position));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (bytesRead === 0)
                throw new Error('Backup file changed during read.');
            position += bytesRead;
            yield decipher.update(buffer.subarray(0, bytesRead));
        }
        yield decipher.final();
    }
    finally {
        await handle.close();
    }
}
async function fileFingerprint(filename) {
    const { handle, size } = await safeOpen(filename);
    try {
        const hash = createHash('sha256');
        let position = 0;
        while (position < size) {
            const buffer = Buffer.alloc(Math.min(1024 * 1024, size - position));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (!bytesRead)
                throw new Error('Backup file changed during fingerprint.');
            position += bytesRead;
            hash.update(buffer.subarray(0, bytesRead));
        }
        return { sha256: hash.digest('hex'), bytes: size };
    }
    finally {
        await handle.close();
    }
}
async function decryptedJson(filename, key, associatedData) {
    const chunks = [];
    let size = 0;
    for await (const chunk of decryptFile(filename, key, associatedData)) {
        size += chunk.length;
        if (size > MAX_JSON)
            throw new Error('Backup JSON budget exceeded.');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function encryptedJson(filename, value, key, associatedData) {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > MAX_JSON)
        throw new Error('Backup JSON budget exceeded.');
    return encryptFile(filename, Readable.from([bytes]), key, associatedData);
}
function headerFrom(value) {
    if (!value || value.format !== FORMAT || !/^t14a_[a-f0-9]{32}$/.test(value.backupId) || typeof value.createdAt !== 'string' || new Date(value.createdAt).toISOString() !== value.createdAt)
        throw new Error('Invalid backup envelope.');
    return { format: FORMAT, backupId: value.backupId, createdAt: value.createdAt };
}
function runtimeReferences(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 32) throw new Error('Invalid runtime key references.');
    const result = {};
    for (const [name, reference] of Object.entries(value)) {
        if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name) || typeof reference !== 'string' || !/^[-A-Za-z0-9_./:]{1,256}$/.test(reference)) throw new Error('Runtime keys require non-secret external references.');
        Object.defineProperty(result, name, { value: reference, enumerable: true });
    }
    return result;
}
function inventoryValid(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 10000 || value.some(item => !item || typeof item.tableName !== 'string' || !Number.isSafeInteger(item.count) || item.count < 0 || !/^sha256:[a-f0-9]{64}$/.test(item.digest)))
        throw new Error('Invalid backup table inventory.');
    return value;
}
async function defaults() { const pg = await import('./rag-backup-postgres.mjs'); const indices = await import('./rag-backup-indices.mjs'); return { openDatabase: pg.openBackupDatabase, snapshotIndices: indices.snapshotPublishedIndices, restoreIndices: indices.restorePublishedIndices, verifySnapshot: indices.verifySnapshotAgainstDatabase, createIndexClients }; }
function localEndpoint(value, kind) {
    const url = new URL(kind === 'milvus' && !value.includes('://') ? 'http://' + value : value);
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/')
        throw new Error('T14a index endpoints must be credential-free loopback origins.');
    return kind === 'milvus' ? url.host : url.origin;
}
async function createIndexClients(options) {
    const [{ MilvusClient }, { Client }] = await Promise.all([import('@zilliz/milvus2-sdk-node'), import('@elastic/elasticsearch')]);
    const milvus = new MilvusClient({ address: localEndpoint(options.milvus ?? '127.0.0.1:19530', 'milvus'), timeout: 30000 });
    const ready = milvus.connectPromise;
    ready?.catch(() => { });
    let elasticsearch;
    try {
        elasticsearch = new Client({ node: localEndpoint(options.elasticsearch ?? 'http://127.0.0.1:9200', 'elasticsearch'), requestTimeout: 30000, maxRetries: 0 });
        if (ready)
            await ready;
        return { milvus, elasticsearch, async close() {
                const results = await Promise.allSettled([Promise.resolve().then(() => milvus.closeConnection()), Promise.resolve().then(() => elasticsearch.close())]);
                if (results.some(r => r.status === 'rejected'))
                    throw new Error('Backup index clients failed to close.');
            } };
    }
    catch (error) {
        await Promise.allSettled([Promise.resolve().then(() => milvus.closeConnection()), Promise.resolve().then(() => elasticsearch?.close())]);
        throw error;
    }
}
async function closeAll(database, clients) {
    const results = await Promise.allSettled([Promise.resolve().then(() => database?.close()), Promise.resolve().then(() => clients?.close())]);
    if (results.some(r => r.status === 'rejected'))
        throw new Error('Backup resources failed to close.');
}
export async function createBackup(options, overrides) {
    credentials(options.key, options.keyRef);
    const ports = overrides ?? await defaults();
    await createPrivateDirectory(options.directory);
    const header = { format: FORMAT, backupId: 't14a_' + randomBytes(16).toString('hex'), createdAt: new Date().toISOString() };
    await writePlainExclusive(path.join(options.directory, 'pending.json'), header);
    let database, clients, backupPin, stage = 'source admission';
    let failure;
    try {
        database = await ports.openDatabase(options);
        clients = await ports.createIndexClients(options);
        stage = 'consistent snapshot';
        const snapshot = await database.beginSnapshot();
        const inventory = inventoryValid(await database.inventory());
        assertDocumentBackupInventory(inventory);
        const keyReferences = runtimeReferences(options.runtimeKeyReferences);
        const requiredKeys = database.keyRequirements ? await database.keyRequirements() : [];
        if (!Array.isArray(requiredKeys) || requiredKeys.some(name => !Object.hasOwn(keyReferences,name))) throw new Error('Required runtime encryption key references are missing.');
        stage = 'complete index verification';
        const indices = await ports.snapshotIndices({ pgClient: database.client, ...clients, beforeRead: async resources => {
            if (backupPin) throw new Error('Backup index resources were admitted more than once.');
            if (!database.acquireBackupReferences) throw new Error('Backup reference authority is unavailable.');
            const pinId = randomUUID();
            await writePlainExclusive(path.join(options.directory,'reference-pin.json'),{backupId:header.backupId,pinId,kind:'backup'});
            backupPin = await database.acquireBackupReferences(resources, pinId);
        } });
        if (indices.resources.length && !backupPin) throw new Error('Index backup skipped resource reference admission.');
        stage = 'encrypted PostgreSQL dump';
        const stream = new PassThrough();
        stream.on('error', () => { });
        const encryption = encryptFile(path.join(options.directory, 'database.bin'), stream, options.key, aad(header, 'database'));
        encryption.catch(error => stream.destroy(error));
        const dump = Promise.resolve().then(() => database.dump(snapshot, stream)).catch(error => { stream.destroy(error); throw error; });
        const outcomes = await Promise.allSettled([dump, encryption]);
        for (const outcome of outcomes)
            if (outcome.status === 'rejected')
                throw outcome.reason;
        const databaseFile = outcomes[1].value;
        stage = 'encrypted index archive';
        const indexFile = await encryptedJson(path.join(options.directory, 'indices.bin'), indices, options.key, aad(header, 'indices'));
        const manifest = { ...header, keyRef: options.keyRef, source: database.identity, inventory, referenceProtection: backupPin ? {mode:backupPin.mode,pinId:backupPin.mode==='managed-registry'?backupPin.pinId:null} : {mode:'no-index-resources',pinId:null}, runtimeKeyReferences: keyReferences, requiredKeys, files: { database: databaseFile, indices: indexFile }, quarantined: true, productionActivated: false };
        const manifestFile = await encryptedJson(path.join(options.directory, 'manifest.bin'), manifest, options.key, aad(header, 'manifest'));
        await database.releaseSnapshot();
        stage = 'backup completion';
        await closeAll(database, clients);
        database = clients = undefined;
        await writePlainExclusive(path.join(options.directory, 'complete.json'), { ...header, manifestSha256: manifestFile.sha256 });
        stage = 'backup reference finalization';
        if (backupPin) { await backupPin.finish('settled'); backupPin = undefined; }
        return { backupId: header.backupId, createdAt: header.createdAt, quarantined: true, tables: inventory.length, indexResources: indices.resources.length };
    }
    catch (cause) {
        failure = new Error(`RAG backup failed during ${stage}.`, { cause });
        if (backupPin) { try { await backupPin.finish('unknown'); } catch { /* The persistent pin remains protective. */ } }
        throw failure;
    }
    finally {
        try {
            await closeAll(database, clients);
        }
        catch (error) {
            if (!failure)
                throw error;
        }
    }
}
export async function inspectBackup({ directory, key, keyRef }) {
    credentials(key, keyRef);
    await noLinks(directory);
    const completePath = path.join(directory, 'complete.json');
    const stat = await lstat(completePath);
    if (!stat.isFile() || stat.size > 4096)
        throw new Error('Invalid backup completion marker.');
    const complete = JSON.parse(await readFile(completePath, 'utf8'));
    const header = headerFrom(complete);
    if (!sha.test(complete.manifestSha256))
        throw new Error('Invalid manifest digest.');
    if ((await fileFingerprint(path.join(directory, 'manifest.bin'))).sha256 !== complete.manifestSha256)
        throw new Error('Backup manifest changed.');
    const manifest = await decryptedJson(path.join(directory, 'manifest.bin'), key, aad(header, 'manifest'));
    if (JSON.stringify(headerFrom(manifest)) !== JSON.stringify(header) || manifest.keyRef !== keyRef || manifest.quarantined !== true || manifest.productionActivated !== false || !manifest.source || typeof manifest.source.systemIdentifier !== 'string' || typeof manifest.source.database !== 'string')
        throw new Error('Backup manifest identity mismatch.');
    inventoryValid(manifest.inventory);
    assertDocumentBackupInventory(manifest.inventory);
    const runtimeKeys = runtimeReferences(manifest.runtimeKeyReferences);
    if (!Array.isArray(manifest.requiredKeys) || manifest.requiredKeys.length > 32 || manifest.requiredKeys.some(name => !Object.hasOwn(runtimeKeys,name))) throw new Error('Invalid required runtime key inventory.');
    for (const kind of ['database', 'indices']) {
        const expected = manifest.files?.[kind];
        if (!expected || !sha.test(expected.sha256) || !Number.isSafeInteger(expected.bytes))
            throw new Error('Invalid backup artifact identity.');
        const actual = await fileFingerprint(path.join(directory, kind + '.bin'));
        if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes)
            throw new Error('Backup artifact changed.');
    }
    // Complete authentication is admission evidence, not a pg_restore commit barrier.
    // Restore uses a separately admitted owner-only copy to close the input swap window.
    for await (const chunk of decryptFile(path.join(directory, 'database.bin'), key, aad(header, 'database'))) {
        if (!Buffer.isBuffer(chunk))
            throw new Error('Invalid authenticated backup stream.');
    }
    const indices = await decryptedJson(path.join(directory, 'indices.bin'), key, aad(header, 'indices'));
    return { header, manifest, indices };
}
async function copyBoundedFile(source, destination) {
    await noLinks(source);
    const input = await open(source, 'r');
    let output;
    try {
        const stat = await input.stat();
        if (!stat.isFile() || stat.size > MAX_FILE || stat.size < 1)
            throw new Error('Backup copy budget exceeded.');
        output = await open(destination, 'wx', 0o600);
        let position = 0;
        while (position < stat.size) {
            const chunk = Buffer.alloc(Math.min(1024 * 1024, stat.size - position));
            const { bytesRead } = await input.read(chunk, 0, chunk.length, position);
            if (!bytesRead)
                throw new Error('Backup changed while copying.');
            await output.writeFile(chunk.subarray(0, bytesRead));
            position += bytesRead;
        }
        await output.sync();
    }
    finally {
        await input.close();
        await output?.close();
    }
}
export async function restoreBackup(options, overrides) {
    credentials(options.key, options.keyRef);
    if (!namespacePattern.test(options.namespace))
        throw new Error('Explicit new T14a recovery namespace required.');
    const started = performance.now();
    const admitted = await inspectBackup(options);
    const runtimeKeys = runtimeReferences(options.runtimeKeyReferences);
    if (admitted.manifest.requiredKeys.some(name => runtimeKeys[name] !== admitted.manifest.runtimeKeyReferences[name])) throw new Error('Required runtime key references do not match the backup set.');
    const ports = overrides ?? await defaults();
    const journal = options.recoveryDirectory ?? path.join(tmpdir(), 'rag-recovery-' + randomBytes(16).toString('hex'));
    await createPrivateDirectory(journal);
    const spool = path.join(journal, 'authenticated-input');
    await createPrivateDirectory(spool);
    // The source may live on shared storage. No plaintext reaches pg_restore from
    // that location: copy bounded ciphertext into a private, newly owned directory,
    // authenticate the complete copy, then read only that admitted private copy.
    for (const filename of ['database.bin', 'indices.bin', 'manifest.bin', 'complete.json']) {
        await copyBoundedFile(path.join(options.directory, filename), path.join(spool, filename));
    }
    const backup = await inspectBackup({ ...options, directory: spool });
    if (JSON.stringify(backup.manifest) !== JSON.stringify(admitted.manifest))
        throw new Error('Backup set changed while copying into private recovery storage.');
    let ordinal = 0;
    async function record(kind, value) { await encryptedJson(path.join(journal, String(ordinal++).padStart(6, '0') + '-' + kind + '.bin'), value, options.key, aad(backup.header, options.namespace + ':' + kind + ':' + (ordinal - 1))); }
    let database, clients, failure, stage = 'target admission';
    try {
        database = await ports.openDatabase(options);
        if (!/^rag_restore_test_[a-f0-9]{16}$/.test(database.identity.database) || database.identity.systemIdentifier === backup.manifest.source.systemIdentifier && database.identity.database === backup.manifest.source.database)
            throw new Error('Restore requires a different isolated empty target database.');
        await record('target', { identity: database.identity, backupId: backup.header.backupId, namespace: options.namespace, productionActivated: false });
        stage = 'PostgreSQL restore';
        await database.restore(Readable.from(decryptFile(path.join(spool, 'database.bin'), options.key, aad(backup.header, 'database'))));
        stage = 'PostgreSQL exact inventory';
        const restoredInventory = inventoryValid(await database.inventory());
        if (JSON.stringify(restoredInventory) !== JSON.stringify(backup.manifest.inventory))
            throw new Error('Restored PostgreSQL tables differ from backup snapshot.');
        stage = 'source and citation verification';
        if (ports.verifySnapshot)
            await ports.verifySnapshot({ pgClient: database.client, snapshot: backup.indices });
        clients = await ports.createIndexClients(options);
        stage = 'isolated index rebuild';
        const restored = await ports.restoreIndices({ snapshot: backup.indices, ...clients, namespace: options.namespace, onPlanned: value => record('planned', value), onCreated: value => record('created', value) });
        const result = { backupId: backup.header.backupId, namespace: options.namespace, journalDirectory: path.resolve(journal), quarantined: true, productionActivated: false, elapsedMs: performance.now() - started, tables: restoredInventory.length, indexRestoration: restored };
        stage = 'recovery completion';
        await closeAll(database, clients);
        database = clients = undefined;
        await encryptedJson(path.join(journal, 'complete.bin'), result, options.key, aad(backup.header, options.namespace + ':complete'));
        return result;
    }
    catch (cause) {
        failure = new Error(`RAG restore failed during ${stage}.`, { cause });
        failure.journalDirectory = path.resolve(journal);
        await record('failed', { stage, productionActivated: false }).catch(() => { });
        throw failure;
    }
    finally {
        try {
            await closeAll(database, clients);
        }
        catch (error) {
            if (!failure)
                throw error;
        }
    }
}
/** Read-only recovery evidence; incomplete encrypted writes never authorize cleanup. */
export async function inspectRecoveryJournal(options) {
    if (!namespacePattern.test(options.namespace)) throw new Error('Explicit recovery namespace required.');
    await noLinks(options.recoveryDirectory);
    const backup = await inspectBackup({ ...options, directory: path.join(options.recoveryDirectory, 'authenticated-input') });
    const files = await readdir(options.recoveryDirectory);
    if (files.length > 10000) throw new Error('Recovery journal exceeds its entry budget.');
    const names = files.filter(name => /^[0-9]{6}-(target|planned|created|failed)\.bin$/.test(name)).sort();
    const entries = [];
    let incomplete = false;
    for (const name of names) {
        const [, ordinal, kind] = /^([0-9]{6})-(target|planned|created|failed)\.bin$/.exec(name);
        if (Number(ordinal) !== entries.length) { incomplete = true; break; }
        try {
            const value = await decryptedJson(path.join(options.recoveryDirectory,name), options.key, aad(backup.header,options.namespace+':'+kind+':'+Number(ordinal)));
            entries.push({ordinal:Number(ordinal),kind,value});
        } catch { incomplete = true; break; }
    }
    let completion = null;
    if (files.includes('complete.bin')) completion = await decryptedJson(path.join(options.recoveryDirectory,'complete.bin'),options.key,aad(backup.header,options.namespace+':complete'));
    return {backupId:backup.header.backupId,entries,incomplete,completion,productionActivated:false};
}

export function parseStateArguments(argv = [], env = {}, operation = 'backup') {
    let execute = false;
    const values = new Map();
    for (let i = 0; i < argv.length; i++) {
        const name = argv[i];
        if (name === '--legacy-maintenance') { if (values.has(name)) throw new Error('Duplicate legacy maintenance flag.'); values.set(name,'true'); continue; }
    if (name === '--execute' && !execute) {
            execute = true;
            continue;
        }
        if (!['--output', '--backup', '--namespace', '--recovery-output'].includes(name) || values.has(name) || !argv[i + 1] || argv[i + 1].startsWith('--'))
            throw new Error('Invalid backup or recovery arguments.');
        values.set(name, argv[++i]);
    }
    if (!['backup', 'restore'].includes(operation))
        throw new Error('Invalid recovery operation.');
    if (operation === 'backup' && (values.has('--backup') || values.has('--namespace') || values.has('--recovery-output')) || operation === 'restore' && (values.has('--output') || values.has('--legacy-maintenance')))
        throw new Error('Arguments do not match operation.');
    if (!execute)
        return { execute: false, operation, quarantined: true };
    const directory = values.get(operation === 'backup' ? '--output' : '--backup');
    if (!directory)
        throw new Error('An explicit backup directory is required.');
    if (!/^[a-fA-F0-9]{64}$/.test(env.RAG_BACKUP_KEY ?? ''))
        throw new Error('RAG_BACKUP_KEY must be a 32-byte hex key.');
    const key = Buffer.from(env.RAG_BACKUP_KEY, 'hex'), keyRef = env.RAG_BACKUP_KEY_REF;
    credentials(key, keyRef);
    const databaseUrl = env[operation === 'backup' ? 'RAG_BACKUP_DATABASE_URL' : 'RAG_RESTORE_DATABASE_URL'];
    const containerId = env[operation === 'backup' ? 'RAG_BACKUP_PG_CONTAINER' : 'RAG_RESTORE_PG_CONTAINER'];
    if (!databaseUrl || !/^[a-f0-9]{64}$/.test(containerId ?? ''))
        throw new Error('An explicit local PostgreSQL URL and exact container ID are required.');
    const namespace = values.get('--namespace');
    if (operation === 'restore' && !namespacePattern.test(namespace ?? ''))
        throw new Error('Restore requires an explicit new namespace.');
    return { execute: true, operation, directory: path.resolve(directory), key, keyRef, databaseUrl, containerId, namespace, allowLegacyMaintenance: values.has('--legacy-maintenance'), runtimeKeyReferences: runtimeReferences(JSON.parse(env.RAG_BACKUP_RUNTIME_KEY_REFS ?? '{}')), recoveryDirectory: values.has('--recovery-output') ? path.resolve(values.get('--recovery-output')) : undefined, milvus: localEndpoint(env.T14A_MILVUS_ADDRESS ?? '127.0.0.1:19530', 'milvus'), elasticsearch: localEndpoint(env.T14A_ELASTICSEARCH_URL ?? 'http://127.0.0.1:9200', 'elasticsearch') };
}
export async function stateMain(operation, argv = process.argv.slice(2), env = process.env) {
    try {
        const options = parseStateArguments(argv, env, operation);
        if (!options.execute) {
            process.stdout.write(JSON.stringify({ operation, dryRun: true, quarantined: true, requirements: ['explicit --execute and backup directory', 'local PostgreSQL17 exact container identity', 'external AES-256 key and reference', 'fresh isolated restore DB and index namespace'], productionActivated: false }) + '\n');
            return;
        }
        const result = await (operation === 'backup' ? createBackup : restoreBackup)(options);
        process.stdout.write(JSON.stringify({ operation, backupId: result.backupId, quarantined: true, productionActivated: false, journalDirectory: result.journalDirectory ?? null, elapsedMs: result.elapsedMs ?? null }) + '\n');
    }
    catch (error) {
        process.stderr.write(JSON.stringify({ operation, error: error.message.startsWith('RAG ') ? error.message : 'Backup/recovery input or authentication rejected.', journalDirectory: error.journalDirectory ?? null, productionActivated: false }) + '\n');
        process.exitCode = 1;
    }
}
