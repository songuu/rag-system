import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const cliUrl = new URL('./cli.mjs', import.meta.url).href;
function runCreate(failBootstrap) {
  const modules = {
    './sandbox.mjs': `export function createSandbox(){events.push('allocate');return '0123456789abcdef01234567';}
      export function startSandbox(){events.push('start');}
      export function readSandboxConfig(id,options){if(options?.bootstrap!==true)throw Error('state missing');events.push('bootstrap-config');return {id,ports:{},fresh:true};}
      export function writeConnectionFiles(){if(events.at(-1)!=='verify-config')throw Error('unverified state');events.push('write-state');}
      export function stopSandbox(){events.push('stop');}export function destroySandbox(){throw Error('unexpected destroy');}`,
    './bootstrap.mjs': `export async function bootstrapSandbox(c){if(!c.fresh)throw Error('bad config');events.push('bootstrap');if(${failBootstrap})throw Error('sensitive SDK payload');}
      export async function verifySandbox(c){if(!c.fresh)throw Error('bad config');events.push('verify-config');return {productionAuthorized:false};}`,
    './verify.mjs': `export async function verifySandbox(){throw Error('initialized config required');}`,
    './publisher-db.mjs': `export function grantSandboxPublisher(){throw Error('unexpected grant');}`,
  };
  const code = `import {registerHooks} from 'node:module';globalThis.events=[];const modules=${JSON.stringify(modules)};
    registerHooks({resolve(s,c,n){if(c.parentURL===${JSON.stringify(cliUrl)}&&modules[s])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(modules[s])};return n(s,c);}});
    process.argv=[process.execPath,'cli.mjs','create'];await import(${JSON.stringify(cliUrl)});process.stdout.write(JSON.stringify(events)+String.fromCharCode(10));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
}

test('CLI verifies fresh configuration before persisting state', () => {
  const result = runCreate(false);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), ['allocate', 'start', 'bootstrap-config', 'bootstrap', 'verify-config', 'write-state']);
});

test('CLI bootstrap failure stops its new sandbox and does not persist unverified state or SDK details', () => {
  const result = runCreate(true);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout.trim()), ['allocate', 'start', 'bootstrap-config', 'bootstrap', 'stop']);
  assert.match(result.stderr, /Sandbox operation failed/);
  assert.doesNotMatch(result.stderr, /sensitive SDK payload/);
});
