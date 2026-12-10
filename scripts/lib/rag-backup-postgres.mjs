import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';

const exec = promisify(execFile);
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const RESTORE_DATABASE = /^rag_restore_test_[a-f0-9]{16}$/;
const SNAPSHOT = /^[0-9A-F]{8}-[0-9A-F]{8}-[1-9][0-9]*$/;
const quote = identifier => `"${identifier.replaceAll('"', '""')}"`;
const TABLES_SQL = `select c.relname as table_name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition order by c.relname`;

function checkedOptions(options) {
  let url;
  try { url = new URL(options?.databaseUrl); } catch { throw new Error('Invalid local PostgreSQL URL configuration.'); }
  const database = decodeURIComponent(url.pathname.slice(1));
  const user = decodeURIComponent(url.username);
  const port = Number(url.port || 5432);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    || url.search || url.hash || !SAFE_IDENTIFIER.test(database) || !SAFE_IDENTIFIER.test(user)
    || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PostgreSQL URL must name an explicit loopback database without URL options.');
  if (!/^[a-f0-9]{64}$/.test(options?.containerId ?? '')) throw new Error('Exact PostgreSQL Docker container ID required.');
  const timeoutMs = options.timeoutMs ?? 600000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 14400000) throw new Error('Invalid PostgreSQL backup timeout.');
  if (options.allowLegacyMaintenance !== undefined && typeof options.allowLegacyMaintenance !== 'boolean') throw new Error('Invalid backup maintenance mode.');
  return { database, user, port, timeoutMs, databaseUrl: options.databaseUrl, containerId: options.containerId, allowLegacyMaintenance: options.allowLegacyMaintenance === true };
}

/** Local recovery adapter. Its restored database remains owner-only and cannot serve traffic. */
export async function openBackupDatabase(options, injected = {}) {
  const config = checkedOptions(options);
  const createClient = injected.createClient ?? (async configuration => {
    const { default: pg } = await import('pg');
    return new pg.Client(configuration);
  });
  const runCommand = injected.runCommand ?? (async (command, args) => (await exec(command, args,
    { windowsHide: true, timeout: config.timeoutMs, maxBuffer: 262144, encoding: 'utf8' })).stdout);
  const spawnCommand = injected.spawnCommand ?? spawn;
  const client = await createClient({ connectionString: config.databaseUrl, ssl: false,
    application_name: 'rag-backup-quarantine', connectionTimeoutMillis: Math.min(10000, config.timeoutMs),
    statement_timeout: config.timeoutMs, query_timeout: config.timeoutMs });
  let activeSnapshot, snapshotSequences, closed = false;
  async function command(args) {
    try { return await runCommand('docker', args); }
    catch { throw new Error('PostgreSQL container verification command failed.'); }
  }
  async function listTables() {
    const result = await client.query(TABLES_SQL);
    if (result.rows.length > 4096 || result.rows.some(row => typeof row.table_name !== 'string' || Buffer.byteLength(row.table_name) > 63)) throw new Error('PostgreSQL table inventory exceeds the supported capacity.');
    return result.rows.map(row => row.table_name);
  }
  async function sequenceInventory() {
    const sequences = (await client.query("select c.relname as sequence_name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='S' order by c.relname")).rows;
    if (sequences.length > 4096) throw new Error('PostgreSQL sequence inventory exceeds its capacity.');
    const result = [];
    for (const sequence of sequences) {
      const name = sequence.sequence_name;
      if (typeof name !== 'string' || Buffer.byteLength(name) > 63) throw new Error('Invalid PostgreSQL sequence identity.');
      // pg_dump restores setval(last_value,is_called); WAL log_cnt is physical bookkeeping.
      const digest = (await client.query(`SELECT encode(sha256(convert_to(jsonb_build_object('last_value',s.last_value,'is_called',s.is_called)::text,'UTF8')),'hex') AS row_digest FROM public.${quote(name)} s`)).rows[0]?.row_digest;
      if (!/^[a-f0-9]{64}$/.test(digest ?? '')) throw new Error('Invalid PostgreSQL sequence digest.');
      result.push({ tableName: name, kind: 'sequence', count: 1, digest: `sha256:${digest}` });
    }
    return result;
  }
  async function stableSequences() {
    const sequences = await sequenceInventory();
    if (snapshotSequences !== undefined && JSON.stringify(sequences) !== JSON.stringify(snapshotSequences)) throw new Error('PostgreSQL sequences changed during backup; quiesce every writer and retry.');
    return sequences;
  }
  try {
    await client.connect();
    const rows = (await client.query(`select system_identifier::text, current_database() as database, current_user as "user", current_setting('server_version_num') as server_version from pg_catalog.pg_control_system()`)).rows;
    const row = rows[0];
    if (rows.length !== 1 || row.database !== config.database || row.user !== config.user
      || !/^[1-9][0-9]{0,19}$/.test(row.system_identifier ?? '') || Math.floor(Number(row.server_version) / 10000) !== 17) throw new Error('PostgreSQL instance identity or version mismatch.');
    const inspected = JSON.parse(await command(['inspect', config.containerId]));
    const container = inspected?.[0];
    const ports = container?.NetworkSettings?.Ports?.['5432/tcp'];
    if (!Array.isArray(inspected) || inspected.length !== 1 || container.Id !== config.containerId
      || container.State?.Running !== true || !/^postgres:17(?:[.-]|$)/.test(container.Config?.Image ?? '')
      || !Array.isArray(ports) || ports.length !== 1 || !['127.0.0.1', '::1'].includes(ports[0].HostIp)
      || Number(ports[0].HostPort) !== config.port) throw new Error('PostgreSQL container or loopback port proof failed.');
    const containerSystem = (await command(['exec', config.containerId, 'psql', '-X', '-A', '-t', '--no-password', '--username', config.user,
      '--dbname', config.database, '--command', 'select system_identifier::text from pg_catalog.pg_control_system()'])).trim();
    if (containerSystem !== row.system_identifier) throw new Error('PostgreSQL container belongs to a different instance identity.');
    const identity = Object.freeze({ systemIdentifier: row.system_identifier, database: row.database, user: row.user,
      serverVersion: row.server_version, containerId: config.containerId });

    async function streamCommand(tool, extra, readable, writable) {
      let child;
      try { child = spawnCommand('docker', ['exec', '-i', config.containerId, tool, '--no-password', '--username', config.user,
        '--dbname', config.database, ...extra], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { throw new Error(`PostgreSQL ${tool} failed to start.`); }
      let stderrBytes = 0, timeout;
      const completion = new Promise((resolve, reject) => {
        child.once('error', () => reject(new Error(`PostgreSQL ${tool} failed to start.`)));
        child.once('close', (code, signal) => code === 0 && !signal ? resolve() : reject(new Error(`PostgreSQL ${tool} failed.`)));
        child.stderr.on('data', chunk => { stderrBytes += chunk.length; if (stderrBytes > 65536) { reject(new Error(`PostgreSQL ${tool} diagnostic budget exceeded.`)); child.kill(); } });
        timeout = setTimeout(() => { reject(new Error(`PostgreSQL ${tool} timed out.`)); child.kill(); }, config.timeoutMs);
        timeout.unref?.();
      });
      // Observe process errors before constructing the stream pipeline.
      void completion.catch(() => {});
      let transfer;
      if (readable) { child.stdout.resume(); transfer = pipeline(readable, child.stdin); }
      else { child.stdin.end(); transfer = pipeline(child.stdout, writable); }
      try { await Promise.all([completion, transfer]); }
      catch {
        child.kill(); child.stdin.destroy(); child.stdout.destroy();
        readable?.destroy(); writable?.destroy();
        await Promise.allSettled([completion, transfer]);
        throw new Error(`PostgreSQL ${tool} failed; the destination remains quarantined.`);
      } finally { clearTimeout(timeout); }
    }

    const handle = {
      client, identity,
      async beginSnapshot() {
        if (closed || activeSnapshot) throw new Error('PostgreSQL snapshot is already active or closed.');
        try {
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
          await client.query("select pg_advisory_xact_lock(hashtext('rag-system'), hashtext('schema-migrations'))");
          await client.query("SET LOCAL lock_timeout = '10000ms'");
          await client.query("SET LOCAL timezone = 'UTC'");
          await client.query("SET LOCAL datestyle = 'ISO, YMD'");
          await client.query("SET LOCAL bytea_output = 'hex'");
          await client.query('SET LOCAL extra_float_digits = 3');
          const supported = (await client.query(`/* rag_backup_source_guard */ select
            not exists(select 1 from pg_catalog.pg_namespace where nspname not in ('public','pg_catalog','information_schema') and nspname !~ '^pg_(toast|temp|toast_temp)(_[0-9]+)?$')
            and not exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('f','m'))
            and not exists(select 1 from pg_catalog.pg_extension where extname<>'plpgsql')
            and not exists(select 1 from pg_catalog.pg_event_trigger)
            and not exists(select 1 from pg_catalog.pg_publication)
            and not exists(select 1 from pg_catalog.pg_subscription)
            and not exists(select 1 from pg_catalog.pg_foreign_server)
            and not exists(select 1 from pg_catalog.pg_foreign_data_wrapper)
            and not exists(select 1 from pg_catalog.pg_largeobject_metadata) as supported
          `)).rows[0]?.supported;
          if (supported !== true) throw new Error('PostgreSQL source has schema or external data outside the supported public-table inventory.');
          const tables = await listTables();
          // Pins commit on an independent connection after this fixed snapshot.
          // Exclude only those operational tables; the dump/inventory still use
          // the complete MVCC snapshot. All resource/root rows remain locked.
          const lockedTables = tables.filter(table => !['publication_resource_pins','publication_resource_pin_members','corpus_publication_reader_pins','corpus_candidate_reader_pins','corpus_backup_pins'].includes(table));
          if (lockedTables.length) await client.query(`LOCK TABLE ${lockedTables.map(table => `public.${quote(table)}`).join(', ')} IN SHARE MODE`);
          const snapshot = (await client.query('select pg_export_snapshot() as snapshot')).rows[0]?.snapshot;
          if (typeof snapshot !== 'string' || !SNAPSHOT.test(snapshot)) throw new Error('PostgreSQL returned an invalid snapshot identity.');
          snapshotSequences = await sequenceInventory();
          activeSnapshot = snapshot; return snapshot;
        } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      },
      async inventory() {
        const ownsSnapshot = !activeSnapshot;
        if (ownsSnapshot) await handle.beginSnapshot();
        try {
        const inventory = [];
        for (const table of await listTables()) {
          const hash = createHash('sha256'); let count = 0;
          await client.query(`DECLARE rag_backup_inventory NO SCROLL CURSOR FOR SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS row_digest FROM public.${quote(table)} t ORDER BY row_digest`);
          try {
            for (;;) {
              const result = await client.query('FETCH FORWARD 1000 FROM rag_backup_inventory');
              if (!result.rows.length) break;
              for (const row of result.rows) {
                if (!/^[a-f0-9]{64}$/.test(row.row_digest ?? '')) throw new Error('Invalid PostgreSQL inventory row digest.');
                hash.update(row.row_digest + '\n'); count++;
                if (!Number.isSafeInteger(count)) throw new Error('PostgreSQL inventory count exceeds its budget.');
              }
            }
          } finally { await client.query('CLOSE rag_backup_inventory'); }
          inventory.push({ tableName: table, count, digest: `sha256:${hash.digest('hex')}` });
        }
        return [...inventory, ...await stableSequences()].sort((left, right) => left.tableName.localeCompare(right.tableName));
        } finally { if (ownsSnapshot) await handle.releaseSnapshot(); }
      },
      async acquireBackupReferences(resources, pinId) {
        if (!activeSnapshot || !Array.isArray(resources) || resources.length > 4096 || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pinId ?? '')) throw new Error('A fixed snapshot and explicit backup reference identity are required.');
        if (resources.length === 0) return {mode:'no-index-resources',pinId,async finish(){}};
        const capability=(await client.query(`/* rag_backup_reference_capability */ select
          to_regprocedure('public.rag_acquire_publication_backup_pin(uuid,jsonb)') is not null as available,
          to_regclass('public.publication_resource_pins') is not null as present`)).rows[0];
        if (capability?.available !== true || capability?.present !== true) {
          if (capability?.available === false && capability?.present === false && config.allowLegacyMaintenance) return {mode:'legacy-maintenance',pinId,async finish(){}};
          throw new Error('Backup resource reference protocol is unavailable; pre-protocol backups require explicit legacy maintenance mode.');
        }
        async function pinnedQuery(sql,values,expectedState) {
          const authority=await createClient({connectionString:config.databaseUrl,ssl:false,application_name:'rag-backup-resource-pin',
            connectionTimeoutMillis:Math.min(10000,config.timeoutMs),statement_timeout:config.timeoutMs,query_timeout:config.timeoutMs});
          try {
            await authority.connect();
            const actual=(await authority.query('select system_identifier::text, current_database() as database from pg_catalog.pg_control_system()')).rows[0];
            if(actual?.system_identifier!==identity.systemIdentifier || actual?.database!==identity.database)throw new Error('Backup reference connection belongs to another database authority.');
            const response=await authority.query(sql,values),pin=response.rows[0]?.result;
            if(response.rows.length!==1||pin?.pinId!==pinId||pin.kind!=='backup'||pin.state!==expectedState||pin.physicalDeletionAuthorized!==false||!Number.isSafeInteger(pin.resourceCount)||pin.resourceCount<0)throw new Error('Backup resource pin receipt is inconsistent.');
          } finally {await authority.end();}
        }
        await pinnedQuery('select public.rag_acquire_publication_backup_pin($1::uuid,$2::jsonb) as result',[pinId,JSON.stringify(resources)],'active');
        return {mode:'managed-registry',pinId,async finish(outcome){
          if(outcome!=='settled'&&outcome!=='unknown')throw new Error('Invalid backup resource completion.');
          await pinnedQuery('select public.rag_finish_publication_backup_pin($1::uuid,$2::boolean) as result',[pinId,outcome==='settled'],outcome==='settled'?'released':'unknown');
        }};
      },
      async keyRequirements() {
        if (!activeSnapshot) throw new Error('A held PostgreSQL snapshot is required for key inventory.');
        const result = await client.query('select exists(select 1 from public.prompt_optimizer_model_profiles where credential_envelope is not null) as required');
        if (typeof result.rows[0]?.required !== 'boolean') throw new Error('Runtime key requirements could not be read.');
        return result.rows[0].required ? ['PROMPT_OPTIMIZER_CREDENTIAL_KEY'] : [];
      },
      async dump(snapshot, writable) {
        if (!activeSnapshot || snapshot !== activeSnapshot) throw new Error('A matching held PostgreSQL snapshot is required for dump.');
        await stableSequences();
        await streamCommand('pg_dump', ['--format=custom', '--no-owner', '--no-acl', `--snapshot=${snapshot}`], undefined, writable);
        await stableSequences();
      },
      async restore(readable) {
        if (closed || activeSnapshot || !RESTORE_DATABASE.test(identity.database)) throw new Error('Restore requires an isolated fresh restore database.');
        const guard = (await client.query(`/* rag_restore_target_guard */
          with target_database as (select oid,datdba,datacl from pg_catalog.pg_database where datname=current_database()),
               target_schema as (select oid,nspowner,nspacl from pg_catalog.pg_namespace where nspname='public')
          select
            coalesce((select datdba=current_user::regrole::oid from target_database),false) as owner_matches,
            coalesce((select nspowner in (d.datdba,'pg_database_owner'::regrole::oid) from target_schema s cross join target_database d),false) as schema_owner_matches,
            not exists(select 1 from pg_catalog.pg_namespace where nspname not in ('public','pg_catalog','information_schema') and nspname !~ '^pg_(toast|temp|toast_temp)(_[0-9]+)?$')
            and not exists(select 1 from pg_catalog.pg_depend where refclassid='pg_catalog.pg_namespace'::regclass and refobjid=(select oid from target_schema) and deptype='n')
            and not exists(select 1 from pg_catalog.pg_extension where extname<>'plpgsql')
            and not exists(select 1 from pg_catalog.pg_default_acl)
            and not exists(select 1 from pg_catalog.pg_event_trigger)
            and not exists(select 1 from pg_catalog.pg_publication)
            and not exists(select 1 from pg_catalog.pg_subscription)
            and not exists(select 1 from pg_catalog.pg_foreign_server)
            and not exists(select 1 from pg_catalog.pg_foreign_data_wrapper)
            and not exists(select 1 from pg_catalog.pg_largeobject_metadata) as empty,
            not exists(select 1 from target_database d cross join lateral pg_catalog.aclexplode(coalesce(d.datacl,pg_catalog.acldefault('d',d.datdba))) a where a.grantee not in (0,d.datdba))
            and not exists(select 1 from target_schema s cross join target_database d cross join lateral pg_catalog.aclexplode(coalesce(s.nspacl,pg_catalog.acldefault('n',s.nspowner))) a where a.grantee not in (0,s.nspowner,d.datdba))
            and not exists(select 1 from pg_catalog.pg_auth_members m cross join target_database d where m.roleid=d.datdba) as acl_clean
        `)).rows[0];
        if (!guard || guard.owner_matches !== true || guard.schema_owner_matches !== true) throw new Error('Isolated restore target must be owned by the current role.');
        if (guard.empty !== true) throw new Error('Isolated restore target must be empty of user schemas and objects.');
        if (guard.acl_clean !== true) throw new Error('Isolated restore target has non-owner privileges or grants.');
        await client.query(`REVOKE ALL PRIVILEGES ON DATABASE ${quote(identity.database)} FROM PUBLIC`);
        await client.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
        // Schema-local revocation cannot subtract the built-in global PUBLIC default.
        // Remove both before importing SECURITY DEFINER functions, including failed imports.
        await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${quote(identity.user)} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
        await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${quote(identity.user)} IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
        const otherConnections = (await client.query('select count(*)::int as n from pg_catalog.pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()')).rows[0]?.n;
        if (otherConnections !== 0) throw new Error('Isolated restore database has other active connections.');
        await streamCommand('pg_restore', ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl'], readable);
        // --no-acl deliberately avoids importing unknown role grants; it also omits REVOKE.
        // Keep every restored SECURITY DEFINER entry point owner-only until a separate release gate.
        await client.query('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC');
        await client.query('REVOKE ALL ON ALL PROCEDURES IN SCHEMA public FROM PUBLIC');
        await client.query('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC');
        await client.query('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC');
      },
      async releaseSnapshot() { if (activeSnapshot) { activeSnapshot = undefined; snapshotSequences = undefined; await client.query('ROLLBACK'); } },
      async close() {
        if (closed) return;
        try { await handle.releaseSnapshot(); } finally { closed = true; await client.end(); }
      },
    };
    return handle;
  } catch (error) { await client.end().catch(() => {}); throw error; }
}
