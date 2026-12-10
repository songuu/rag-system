import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import ts from 'typescript';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});

test('query root protocol preserves existing parser identities without loading publisher SQL',async()=>{
  const protocol=await import('./corpus-root-protocol.ts');
  const publisher=await import('./corpus-root-publication.ts');
  for(const name of ['parseCorpusRoot','parseCorpusRootActor','parseCorpusRootScope','parseCorpusRootTrust','computeCorpusRootDigest'])assert.equal(protocol[name],publisher[name]);
  const source=await readFile(new URL('./corpus-root-protocol.ts',import.meta.url),'utf8');
  assert.doesNotMatch(source,/postgres\/client|queryPostgres|PostgresCorpusRootPublicationStore/);
  const candidate=await readFile(new URL('./corpus-candidate-read.ts',import.meta.url),'utf8');
  assert.doesNotMatch(candidate,/from ['"]\.\/corpus-root-publication['"]/);
});

test('application query graph cannot import private corpus publisher, dispatch or account mutation code',async()=>{
 const forbidden=new Set(['corpus-build-store.ts','corpus-prepared-feed.ts','corpus-streamed-manifest.ts','corpus-provider-dispatch.ts','corpus-provider-dispatch-store.ts','corpus-provider-owner-session.ts','corpus-provider-dispatch-runtime.ts','corpus-provider-adapters.ts','corpus-provider-milvus-completion.ts','corpus-seal-observer.ts','corpus-trusted-seals.ts','corpus-trusted-seal-service.ts','corpus-trusted-seal-rbac.ts','corpus-root-publication.ts','corpus-root-view.ts']);
 const visited=new Set();
 async function visit(url){
  if(visited.has(url.href)||!url.pathname.endsWith('.ts'))return;visited.add(url.href);
  assert.equal(forbidden.has(url.pathname.split('/').at(-1)),false,`Private writer entered query graph: ${url.pathname}`);
  const source=await readFile(url,'utf8'),output=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  for(const match of output.matchAll(/(?:from\s*|import\s*\()(['"])(\.[^'"\n]+)\1/g)){
   const target=new URL(match[2],url);if(!target.href.startsWith(new URL('../../',import.meta.url).href))continue;
   if(!/\.(?:json|[mc]?js|tsx?)$/.test(target.pathname))target.pathname+='.ts';
   if(target.pathname.endsWith('.ts'))await visit(target);
  }
 }
 await visit(new URL('./corpus-query-runtime.ts',import.meta.url));assert.ok(visited.size>10);
});
