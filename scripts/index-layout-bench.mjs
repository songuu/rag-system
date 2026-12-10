import {createHash,randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const load=async specifier=>{const loadedModule=await import(specifier);return loadedModule.default??loadedModule;};
const hash=value=>createHash('sha256').update(value).digest('hex');
const LIMITS={documents:1000,chunks:100000,dimension:2048,samples:1000,concurrency:10,batch:128};
const integer=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max;
function localEndpoint(value,kind){
 const url=new URL(kind==='milvus'&&!value.includes('://')?'http://'+value:value);
 if(!['http:','https:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('Benchmark endpoints must be credential-free loopback origins.');
 return kind==='milvus'?url.host:url.origin;
}
export function parseBenchArguments(argv=[],env={}){
 const values=new Map();let execute=false;
 for(let i=0;i<argv.length;i++){
  const key=argv[i];if(key==='--execute'){if(execute)throw new Error('Duplicate benchmark argument.');execute=true;continue;}
  if(!['--namespace','--documents','--chunks-per-document','--dimension','--samples','--concurrency','--timeout-ms','--output'].includes(key)||values.has(key)||!argv[i+1]||argv[i+1].startsWith('--'))throw new Error('Invalid benchmark arguments.');
  values.set(key,argv[++i]);
 }
 const number=(key,fallback,min,max)=>{const raw=values.get(key);if(raw!==undefined&&!/^[1-9][0-9]*$/.test(raw))throw new Error('Invalid benchmark budget.');const n=raw===undefined?fallback:Number(raw);if(!integer(n,min,max))throw new Error('Invalid benchmark budget.');return n;};
 const namespace=values.get('--namespace')??'t08a_'+randomBytes(8).toString('hex');
 if(!/^t08a_[a-f0-9]{16}$/.test(namespace)||execute&&!values.has('--namespace'))throw new Error('Execution requires an explicit new t08a namespace.');
 const options={execute,namespace,documents:number('--documents',1000,1,LIMITS.documents),chunksPerDocument:number('--chunks-per-document',100,1,1000),dimension:number('--dimension',768,8,LIMITS.dimension),samples:number('--samples',100,10,LIMITS.samples),concurrency:number('--concurrency',10,1,LIMITS.concurrency),timeoutMs:number('--timeout-ms',900000,1000,1800000)};
 if(options.documents*options.chunksPerDocument>LIMITS.chunks)throw new Error('Benchmark chunk budget exceeded.');
 const output=values.get('--output');if(execute&&!output)throw new Error('Execution requires an explicit new benchmark JSON output.');if(output!==undefined){if(!/^\.codex-tmp\/[a-zA-Z0-9_-]+\.json$/.test(output))throw new Error('Benchmark output must be a new .codex-tmp JSON file.');options.output=output;}
 if(execute){options.milvus=localEndpoint(env.T08A_MILVUS_ADDRESS??'127.0.0.1:19530','milvus');options.elasticsearch=localEndpoint(env.T08A_ELASTICSEARCH_URL??'http://127.0.0.1:9200','elasticsearch');}
 return Object.freeze(options);
}
export function fixtureVector(documentId,chunkIndex,dimension){
 let state=Number.parseInt(hash(documentId+':'+chunkIndex).slice(0,8),16)>>>0;
 const vector=Array.from({length:dimension},()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)/0xffffffff-0.5;});
 const norm=Math.sqrt(vector.reduce((sum,v)=>sum+v*v,0));return vector.map(v=>Math.fround(v/norm));
}
export function fixtureContent(document,chunkIndex){return `Synthetic structural retrieval evidence topic${Number(document.documentId.slice(4))%17} ${document.documentId} chunk ${chunkIndex} version ${document.documentVersion}.`;}
async function plansFor(options){
 const {createIndexGenerationPlan,buildIndexGenerationFilters}=await load('../src/lib/documents/index-generation.ts');
 const scope={tenantId:'synthetic-'+options.namespace,corpusId:'structural-benchmark'};
 const embedding={model:'fixture-no-model',revision:'sha256:'+hash('fixture-v1:'+options.dimension),dimension:options.dimension,indexSchema:'milvus-publication/v1'};
 const documents=Array.from({length:options.documents},(_,i)=>({documentId:'doc-'+String(i).padStart(4,'0'),documentVersion:'sha256:'+hash('doc:'+i+':1'),manifestDigest:'sha256:'+hash('synthetic-manifest/v1:'+i+':1:'+options.chunksPerDocument+':'+options.dimension+':cjk:fixture-v1'),chunkCount:options.chunksPerDocument}));
 const layouts=[1,8].map(shardCount=>{
  const namespace='t08a_'+hash(options.namespace+':'+shardCount).slice(0,16);
  const initial=createIndexGenerationPlan({namespace,scope,generation:'1',embedding,documents,shardCount});
  const changed=documents.map((document,index)=>index===0?{...document,documentVersion:'sha256:'+hash('doc:0:2'),manifestDigest:'sha256:'+hash('synthetic-manifest/v1:0:2:'+options.chunksPerDocument+':'+options.dimension+':cjk:fixture-v1')}:document);
  return {shardCount,initial,incremental:createIndexGenerationPlan({namespace,scope,generation:'2',embedding,documents:changed,shardCount,previous:initial})};
 });
 return {layouts,scope,buildIndexGenerationFilters};
}
const percentile=(values,p)=>values.length?[...values].sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*p)-1)]:null;
function publicPlan(plan){return {profile:plan.profile,generation:plan.generation,planDigest:plan.planDigest,totalChunks:plan.totalChunks,resources:plan.resources.map(r=>({...r})),productionCapable:false};}

/** Synthetic layout measurements exclude query Embedding, rerank, LLM and production publication authority. */
export async function runIndexLayoutBenchmark(options,ports,prepared){
 const {layouts,scope,buildIndexGenerationFilters}=prepared??await plansFor(options);
 const report={profile:'index-layout-benchmark/v1',executionMode:options.execute?'local-structural':'dry-run',namespace:options.namespace,documents:options.documents,chunks:options.documents*options.chunksPerDocument,dimension:options.dimension,productionQualityMeasured:false,productionCapable:false,verificationKind:'counts-and-bounded-samples-not-production-seals',queryStrategy:{densePerResourceK:10,denseGlobalTopK:10,denseMaxRawCandidatesPerQuery:80,lexicalCandidateBudget:10,lexical:'dfs_query_then_fetch-global',fusion:'RRF-60-global-top10',backendScheduling:'parallel',includesEmbedding:false,includesRerank:false,includesLlm:false},layouts:[]};
 if(!options.execute){report.layouts=layouts.map(l=>({shardCount:l.shardCount,initial:publicPlan(l.initial),incremental:publicPlan(l.incremental)}));return report;}
 if(!ports)throw new Error('Execution requires explicit benchmark ports.');
 const receipts=[],controller=new AbortController();const started=performance.now();
 const timer=setTimeout(()=>controller.abort(new Error('Benchmark deadline exceeded.')),options.timeoutMs);
 const step=async operation=>{controller.signal.throwIfAborted();let onAbort;const stopped=new Promise((_,reject)=>{onAbort=()=>reject(controller.signal.reason);controller.signal.addEventListener('abort',onAbort,{once:true});});try{return await Promise.race([Promise.resolve().then(()=>{controller.signal.throwIfAborted();return operation();}),stopped]);}finally{controller.signal.removeEventListener('abort',onAbort);}};
 let failure;
 try{
  const allResources=[...new Map(layouts.flatMap(l=>[...l.initial.resources,...l.incremental.resources]).map(r=>[r.collectionName,r])).values()];
  if(ports.persistPlanned)await ports.persistPlanned({...report,status:'pending',plannedResources:allResources,resourceAudit:ports.diagnostics?.()});
  await step(()=>ports.assertAbsent(allResources,controller.signal));
  for(const layout of layouts){
   const measured={shardCount:layout.shardCount,queryScenarios:[]};report.layouts.push(measured);
   for(const [label,plan] of [['initial',layout.initial],['incremental',layout.incremental]]){
    const buildStarted=performance.now(),details=[];let insertedChunks=0,estimatedVectorBytes=0,bodyBytes=0;
    for(const resource of plan.resources.filter(r=>!r.reused)){
     const times={},t0=performance.now();
     report.phase={layoutShards:layout.shardCount,generation:plan.generation,resource:resource.collectionName,step:'create'};
     const receipt=await step(()=>ports.create(resource,{plan,scope,signal:controller.signal}));receipts.push(receipt);times.createMs=performance.now()-t0;
     const documents=new Map(plan.documents.map(d=>[d.documentId,d]));let batch=[];const writeStarted=performance.now();
     const flushBatch=async()=>{if(!batch.length)return;const current=batch;batch=[];report.phase={layoutShards:layout.shardCount,generation:plan.generation,resource:resource.collectionName,step:'insert'};await step(()=>ports.insert(resource,current,{plan,scope,signal:controller.signal}));};
     for(const documentId of resource.documentIds){const document=documents.get(documentId);for(let chunkIndex=0;chunkIndex<document.chunkCount;chunkIndex++){
      const content=fixtureContent(document,chunkIndex),embedding=fixtureVector(documentId,chunkIndex,options.dimension);
      batch.push({document,chunkIndex,content,embedding});insertedChunks++;estimatedVectorBytes+=options.dimension*4;bodyBytes+=Buffer.byteLength(content,'utf8');
      if(batch.length===LIMITS.batch)await flushBatch();
     }}await flushBatch();times.writeMs=performance.now()-writeStarted;
     report.phase={layoutShards:layout.shardCount,generation:plan.generation,resource:resource.collectionName,step:'flush-index-load-refresh-verify'};
     const verified=await step(()=>ports.sealVerify(resource,{plan,scope,signal:controller.signal}));
     if(verified.count!==resource.chunkCount)throw new Error('Benchmark verified row count differs.');
     details.push({resource, ...times,...verified});
    }
    measured[label]={...publicPlan(plan),insertedChunks,estimatedVectorBytes,bodyBytes,buildMs:performance.now()-buildStarted,timeToSearchableIndexOnlyMs:performance.now()-buildStarted,details,shardDistribution:{counts:plan.resources.map(r=>({shardId:r.shardId,documents:r.documentIds.length,chunks:r.chunkCount})),maxChunks:Math.max(...plan.resources.map(r=>r.chunkCount)),meanChunks:plan.totalChunks/plan.resources.length},denseMaxRawCandidatesPerQuery:10*plan.resources.length};
    for(const withdrawnRatio of [0,0.1]){
     const withdrawnIds=plan.documents.slice(0,Math.floor(plan.documentCount*withdrawnRatio)).map(d=>d.documentId),withdrawn=new Set(withdrawnIds),filters=buildIndexGenerationFilters(plan,{...scope,allowedTrustLevels:['external']},withdrawnIds);
     report.phase={layoutShards:layout.shardCount,generation:plan.generation,withdrawnRatio,step:'query'};
     const latencies=[],failures=[];let cursor=0,denseCandidates=0,lexicalCandidates=0,shortResults=0;
     const documents=new Map(plan.documents.map(d=>[d.documentId,d]));
     const query=async index=>{
      const before=performance.now(),document=plan.documents[index*7919%plan.documents.length],request={scope,document,chunkIndex:index%document.chunkCount,vector:fixtureVector(document.documentId,index%document.chunkCount,options.dimension),text:'topic'+(Number(document.documentId.slice(4))%17),topK:10,signal:controller.signal};
      const [dense,lexical]=await Promise.all([
       Promise.all(filters.map(filter=>step(()=>ports.searchResource(plan.resources.find(r=>r.collectionName===filter.collectionName),filter,{...request,limit:10})))),
       ports.searchLexical?step(()=>ports.searchLexical(filters,request)):[],
      ]);
      const rows=dense.flatMap(r=>r.dense??[]),lexicalRows=lexical.length?lexical:dense.flatMap(r=>r.lexical??[]);denseCandidates+=rows.length;lexicalCandidates+=lexicalRows.length;
      for(const [backend,candidates] of [['dense',rows],['lexical',lexicalRows]])for(const row of candidates){
       const expected=documents.get(row.documentId),resource=plan.resources.find(r=>r.documentIds.includes(row.documentId));
       const reason=!expected||!resource?'UNKNOWN_DOCUMENT':!Number.isFinite(row.score)?'INVALID_SCORE':!integer(row.chunkIndex,0,expected.chunkCount-1)?'INVALID_CHUNK':withdrawn.has(row.documentId)?'TOMBSTONE_LEAK':row.tenantId!==scope.tenantId||row.corpusId!==scope.corpusId||row.trustLevel!=='external'?'SCOPE_MISMATCH':row.documentVersion!==expected.documentVersion||String(row.generation)!==resource.generation?'SNAPSHOT_MISMATCH':undefined;
       if(reason)throw Object.assign(new Error('Benchmark result violated snapshot scope or tombstones.'),{code:'BENCHMARK_'+backend.toUpperCase()+'_'+reason});
      }
      const fused=new Map();for(const group of [rows.sort((a,b)=>b.score-a.score).slice(0,10),lexicalRows])for(const [rank,row]of group.entries()){const key=row.documentId+':'+row.chunkIndex;fused.set(key,(fused.get(key)??0)+1/(60+rank+1));}
      const ranked=[...fused.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,10);
      if(ranked.length<10)shortResults++;latencies.push(performance.now()-before);
     };
     const workers=Array.from({length:Math.min(options.concurrency,options.samples)},async()=>{for(;;){controller.signal.throwIfAborted();const index=cursor++;if(index>=options.samples)return;try{await query(index);}catch(error){failures.push({sample:index,code:'QUERY_FAILED'});controller.abort(error);throw error;}}});
     const outcomes=await Promise.allSettled(workers),failed=outcomes.find(result=>result.status==='rejected');
     if(failed)throw failed.reason;
     measured.queryScenarios.push({generation:plan.generation,withdrawnRatio,withdrawnDocuments:withdrawn.size,samples:latencies.length,concurrency:options.concurrency,p50Ms:percentile(latencies,0.5),p95Ms:percentile(latencies,0.95),failures:failures.length,tombstoneLeaks:0,shortResults,denseCandidates,lexicalCandidates,latenciesMs:latencies});
    }
   }
  }
  report.status='completed';
 }catch(error){failure=error;report.status='failed';report.errorCode='INDEX_LAYOUT_BENCHMARK_FAILED';report.failure={phase:report.phase,errorName:['Error','AbortError','TimeoutError'].includes(error?.name)?error.name:'Error',providerCode:typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)?error.code:'UNAVAILABLE'};}
 finally{
  clearTimeout(timer);report.cleanup=[];
  for(const receipt of receipts.reverse()){try{report.cleanup.push(await ports.cleanup(receipt));}catch{report.cleanup.push({removed:false,reason:'ownership-check-or-cleanup-failed'});}}
  if(ports.cleanupPending){try{report.cleanup.push(...await ports.cleanupPending());}catch{report.cleanup.push({removed:false,reason:'pending-cleanup-failed'});}}
  if(ports.diagnostics)report.resourceAudit=ports.diagnostics();
  try{await ports.close();}catch{report.closeFailed=true;}
  if(report.cleanup.some(entry=>!entry.removed)||report.closeFailed){failure??=new Error('Benchmark cleanup did not fully complete.');report.status='failed';}
  report.elapsedMs=performance.now()-started;
 }
 if(failure)throw Object.assign(new Error('Index layout benchmark failed; inspect its bounded report.'),{cause:failure,report});
 return report;
}
export async function main(argv=process.argv.slice(2),env=process.env,dependencies={}){
 const options=parseBenchArguments(argv,env),prepared=await plansFor(options);
 const output=options.output?await reserveOutput(options.output,dependencies):undefined;
 let ports,result;
 try {
  if(options.execute){
   ports=await(dependencies.createPorts??(async()=>{const {createLocalBenchmarkPorts}=await load('./lib/index-layout-bench-adapters.mjs');return createLocalBenchmarkPorts(options);}))(options);
   ports.persistPlanned=report=>output.write(report);
  }
  try{result=await runIndexLayoutBenchmark(options,ports,prepared);}catch(error){if(error.report&&output)await output.write(error.report);throw error;}
  if(output)await output.write(result);
  (dependencies.report??(value=>process.stdout.write(JSON.stringify({executionMode:value.executionMode,status:value.status??'planned',documents:value.documents,chunks:value.chunks,layouts:value.layouts.map(l=>({shardCount:l.shardCount,initialChunks:l.initial.totalChunks,incrementalChunks:l.incremental.resources.filter(r=>!r.reused).reduce((sum,r)=>sum+r.chunkCount,0)}))})+'\n')))(result);return result;
 } finally {await output?.close();}
}
async function reserveOutput(filename,dependencies){
 if(dependencies.writeOutput)return {write:result=>dependencies.writeOutput(filename,result),async close(){}};
 const{open,mkdir,realpath,lstat}=await import('node:fs/promises');
 const directory=path.resolve('.codex-tmp');await mkdir(directory,{recursive:true});
 if((await lstat(directory)).isSymbolicLink()||await realpath(directory)!==directory)throw new Error('Unsafe benchmark output directory.');
 const file=await open(path.resolve(filename),'wx',0o600);
 return {async write(result){
  const text=JSON.stringify(result,null,2);
  if(result.status==='pending'&&Array.isArray(result.plannedResources)){
   // Commit the ownership recovery evidence once before any resource mutation.
   // Rewriting the final report must never erase this immutable pending journal.
   const journal=await open(path.resolve(filename)+'.pending','wx',0o600);
   try{await journal.writeFile(text,'utf8');await journal.sync();}finally{await journal.close();}
  }
  await file.truncate(0);await file.write(text,0,'utf8');await file.sync();
 },close:()=>file.close()};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{process.stderr.write(JSON.stringify({error:'INDEX_LAYOUT_BENCHMARK_FAILED'})+'\n');process.exitCode=1;});
