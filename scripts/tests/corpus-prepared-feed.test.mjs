import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,writeFile,unlink,rmdir} from 'node:fs/promises';
import path from 'node:path';
import {cleanupPreparedFeedDrill} from './corpus-prepared-feed-cleanup.mjs';

const migration=new URL('../../db/postgres/migrations/0040_corpus_prepared_feed.sql',import.meta.url);
test('prepared feed migration has a private bounded keyset port and header-only freshness',async()=>{
  const sql=await readFile(migration,'utf8');
  assert.match(sql,/create function public\.rag_read_corpus_prepared_feed\(/);
  assert.match(sql,/security definer set search_path=pg_catalog/);
  assert.match(sql,/revoke all on function public\.rag_read_corpus_prepared_feed\(uuid,text,text,uuid,bigint,integer,integer,jsonb\) from public/);
  assert.match(sql,/revoke all on function public\.rag_assert_corpus_feed_headers\(public\.corpus_build_requests\) from public/);
  assert.match(sql,/for share nowait/i);
  assert.match(sql,/limit 1001/i);
  assert.match(sql,/p_limit not between 1 and 64/);
  assert.match(sql,/262144/);
  assert.match(sql,/1048576/);
  assert.match(sql,/chunk_index>=expected_chunk/);
  assert.doesNotMatch(sql,/perform public\.rag_assert_corpus_build_current\(/);
  assert.doesNotMatch(sql,/rag_corpus_build_snapshot\(/);
  assert.doesNotMatch(sql,/grant .* to /i);
});

for(const fault of ['identity','stop','connection'])test('cleanup destroys drill credentials and records '+fault+' failure',async()=>{
  const base=path.resolve('.codex-tmp');await mkdir(base,{recursive:true});const directory=await mkdtemp(path.join(base,'feed-cleanup-'));
  const envPath=path.join(directory,'postgres.env'),reportPath=path.join(directory,'report.json'),report={status:'passed'};
  await writeFile(envPath,'synthetic temporary fixture secret');let stopped=false;
  const inspect={Id:'owned',Name:fault==='identity'?'/foreign':'/expected',Config:{Image:'postgres:17-bookworm'},
    HostConfig:{Tmpfs:{'/var/lib/postgresql/data':'rw,size=512m'}},Mounts:[]};
  const docker=(action)=>{
    if(action==='inspect')return JSON.stringify([inspect]);
    if(action==='stop'){stopped=true;if(fault==='stop')throw new Error('synthetic Docker failure');return 'owned';}
    return '';
  };
  try{
    await assert.rejects(cleanupPreparedFeedDrill({clients:[{end:async()=>{if(fault==='connection')throw new Error('synthetic connection failure');}}],
      containerId:'owned',containerName:'expected',envPath,reportPath,report,docker}),/cleanup failed/);
    await assert.rejects(readFile(envPath),error=>error.code==='ENOENT');
    const recorded=JSON.parse(await readFile(reportPath,'utf8'));assert.equal(recorded.status,'failed');assert.equal(recorded.testCredentialsDestroyed,true);
    assert.equal(stopped,fault!=='identity');assert.ok(!JSON.stringify(recorded).includes('secret'));
  }finally{await unlink(envPath).catch(()=>{});await unlink(reportPath).catch(()=>{});await rmdir(directory);}
});
