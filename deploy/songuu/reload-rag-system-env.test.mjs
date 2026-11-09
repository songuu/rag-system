import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const bash = process.platform === 'win32'
  ? ['C:/App/Git/bin/bash.exe', 'C:/Apps/Git/bin/bash.exe', 'C:/Program Files/Git/bin/bash.exe'].find(existsSync)
  : 'bash';
const skip = !bash;
const python = process.platform === 'win32' ? 'python' : 'python3';
const toBash = value => value.replaceAll('\\', '/').replace(/^([A-Za-z]):\//, (_, drive) => '/' + drive.toLowerCase() + '/');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const token = 'fixture-token-with-at-least-24-characters';

function fixture(policy, role, work) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rag-env-watch-')));
  const shared = path.join(root, 'shared');
  const bin = path.join(root, 'bin');
  const config = path.join(root, 'nginx.conf');
  const envFile = path.join(shared, '.env.prod');
  const lastGood = path.join(shared, '.env.prod.last-known-good');
  const log = path.join(root, 'calls.log');
  const patcher = path.join(shared, 'patch-nginx.py');
  const refresh = path.join(shared, 'refresh-rag-nginx-token.sh');
  mkdirSync(shared); mkdirSync(bin); writeFileSync(log, '');
  const writeExecutable = (filename, source) => { writeFileSync(filename, source.replace(/\r\n?/g, '\n')); chmodSync(filename, 0o700); };
  const envText = currentRole => [
    'RAG_SINGLE_TENANT_TOKEN=' + quote(token),
    ...(currentRole === undefined ? [] : ['RAG_SINGLE_TENANT_ROLE=' + quote(currentRole)]),
    'TEST_CHANGE=' + quote(currentRole === 'viewer' ? 'safe-candidate' : 'candidate'),
  ].join('\n') + '\n';
  const baseline = envText('viewer') + "BASELINE_MARKER='last-good'\n";
  writeFileSync(lastGood, baseline); writeFileSync(envFile, envText(role));
  writeFileSync(path.join(shared, '.env.prod.last-applied.sha256'), createHash('sha256').update(baseline).digest('hex') + '\n');
  writeFileSync(path.join(shared, '.env.defaults'), [
    'PORT=5182', 'HOSTNAME=127.0.0.1', 'RAG_ACCESS_MODE=single-tenant-token',
    'RAG_PERSISTENCE_BACKEND=postgres', "POSTGRES_URL='postgresql://fixture:fixture@127.0.0.1/fixture'",
    'RAG_DEFAULT_TENANT_ID=tenant-a', 'RAG_DEFAULT_CORPUS_ID=corpus-a',
    'MODEL_PROVIDER=ollama', 'EMBEDDING_PROVIDER=ollama',
    'RAG_ALLOWED_LLM_MODELS=llama3.1', 'RAG_ALLOWED_EMBEDDING_MODELS=nomic-embed-text',
  ].join('\n') + '\n');
  const guarded = policy === 'protected' ? '        if ($dm_authed = 0) { return 401; }\n' : '';
  const nginx = policy === 'absent' ? 'server { listen 80; }\n' : [
    'server {', '    location = /rag-system { return 200; }',
    '    location ^~ /rag-system/api/ { return 404; }',
    '    location ^~ /rag-system/ { return 200; }',
    '    location = /rag-api/health/live { return 200; }',
    '    location ^~ /rag-api/ {', guarded + `        proxy_set_header Authorization "Bearer ${token}";`,
    '        proxy_pass http://127.0.0.1:5182/rag-system/api/;', '    }', '}', '',
  ].join('\n');
  writeFileSync(config, nginx);
  writeFileSync(patcher, readFileSync(path.join(directory, 'patch-nginx.py')));
  writeExecutable(refresh, readFileSync(path.join(directory, 'refresh-rag-nginx-token.sh'), 'utf8'));
  const watcherSource = readFileSync(path.join(directory, 'reload-rag-system-env.sh'), 'utf8')
    .replace('readonly ROOT="/opt/rag-system"', 'readonly ROOT=' + quote(toBash(root)))
    .replace('readonly LOCK_FILE="/run/lock/rag-system-env-reload.lock"', 'readonly LOCK_FILE=' + quote(toBash(path.join(root, 'watch.lock'))));
  const watcher = path.join(root, 'watcher.sh'); writeExecutable(watcher, watcherSource);
  writeExecutable(path.join(shared, 'manage-rag-system-pm2.sh'), '#!/usr/bin/env bash\nprintf "runtime %s\\n" "$*" >> "$FIXTURE_CALLS"\n');
  for (const name of ['flock', 'sleep']) writeExecutable(path.join(bin, name), '#!/usr/bin/env bash\nexit 0\n');
  for (const name of ['nginx', 'systemctl', 'pm2']) writeExecutable(path.join(bin, name), '#!/usr/bin/env bash\nprintf "' + name + ' %s\\n" "$*" >> "$FIXTURE_CALLS"\n');
  writeExecutable(path.join(bin, 'curl'), '#!/usr/bin/env bash\nprintf \'{"success":true}\\n\'\n');
  const probe = spawnSync(python, ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  writeExecutable(path.join(bin, 'python3'), '#!/usr/bin/env bash\nprintf "policy-check\\n" >> "$FIXTURE_CALLS"\nexec ' + quote(toBash(probe.stdout.trim())) + ' "$@"\n');
  const run = (script, args = []) => spawnSync(bash, ['--noprofile', '--norc', '-c', 'PATH="$1:$PATH"; export PATH; shift; exec "$@"',
    'env-policy-fixture', toBash(bin), toBash(script), ...args.map(toBash)], {
    encoding: 'utf8', timeout: 15000,
    env: { ...process.env, RAG_ENV_FILE: toBash(envFile), RAG_NGINX_CONFIG: toBash(config),
      RAG_ENV_RELOAD_SETTLE_SECONDS: '0', FIXTURE_CALLS: toBash(log) },
  });
  try { return work({ run, watcher, refresh, patcher, shared, config, envFile, lastGood, log, nginx, baseline }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

for (const role of ['owner', undefined]) {
  test(`same-token public gateway rejects ${role ?? 'missing role'} before reload and restores last-good`, { skip }, () => {
    fixture('public', role, f => {
      const result = f.run(f.watcher);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(readFileSync(f.envFile, 'utf8'), f.baseline);
      assert.match(readFileSync(f.log, 'utf8'), /policy-check/);
      assert.doesNotMatch(readFileSync(f.log, 'utf8'), /runtime |nginx |systemctl |pm2 /);
      assert.equal(readFileSync(f.config, 'utf8'), f.nginx);
    });
  });
}

for (const [policy, role] of [['public', 'viewer'], ['protected', 'owner'], ['absent', 'owner']]) {
  test(`same-token ${policy}/${role} passes policy check before runtime reload`, { skip }, () => {
    fixture(policy, role, f => {
      const result = f.run(f.watcher);
      assert.equal(result.status, 0, result.stderr);
      const calls = readFileSync(f.log, 'utf8');
      assert(calls.indexOf('policy-check') >= 0 && calls.indexOf('policy-check') < calls.indexOf('runtime reload'), calls);
      assert.doesNotMatch(calls, /runtime restart|nginx |systemctl /);
      assert.equal(readFileSync(f.config, 'utf8'), f.nginx);
      assert.equal(readFileSync(f.lastGood, 'utf8'), readFileSync(f.envFile, 'utf8'));
    });
  });
  test(`refresh --check-access for ${policy} is read-only and needs no nginx/systemctl`, { skip }, () => {
    fixture(policy, role, f => {
      const result = f.run(f.refresh, [f.patcher, '--check-access']);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, new RegExp('access-policy=' + policy));
      assert.equal(readFileSync(f.config, 'utf8'), f.nginx);
      assert.doesNotMatch(readFileSync(f.log, 'utf8'), /nginx |systemctl |runtime |pm2 /);
      assert.equal(readdirSync(path.dirname(f.config)).filter(name => name.includes('.bak')).length, 0);
    });
  });
}

test('installer checks candidate before runtime handoff and guards rollback startup', () => {
  const source = readFileSync(path.join(directory, 'install-env-reload-host.sh'), 'utf8').replace(/\r\n?/g, '\n');
  const preflight = source.indexOf('"$TOKEN_REFRESH" "$PATCHER" --check-access');
  const reload = source.indexOf('PM2_HOME=/root/.pm2 "$PM2_MANAGER" reload');
  assert(preflight >= 0 && preflight < reload);
  assert(preflight < source.indexOf("bash -c '"), 'candidate policy is checked before evaluating env statements');
  const restore = source.slice(source.indexOf('restore() {'), source.indexOf('trap restore ERR'));
  assert.match(restore, /runtime_reload_started/);
  const guard = restore.indexOf('--check-access');
  assert(guard >= 0 && guard < restore.indexOf('pm2 start'));
});
