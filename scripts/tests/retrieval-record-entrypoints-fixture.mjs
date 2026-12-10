import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {registerHooks} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {createRetrievalRecordsHarness,createTerminalDrain} from './retrieval-records-fixture.mjs';
import {listenOnSafeLoopbackPort} from './safe-loopback-port.mjs';

const key='__t10d2bNativeEntrypoints';
const url=relative=>pathToFileURL(path.resolve(relative)).href;
const data=source=>({shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)});
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const embeddingDigest='a'.repeat(64),version='0.15.1';
const embedding={provider:'ollama',model:'rag-publication-'+embeddingDigest+':latest',
  revision:sha(JSON.stringify({schema:'ollama-publication/v1',digest:embeddingDigest,runtimeVersion:version,numCtx:8192,truncate:false})),
  dimension:2,indexSchema:'milvus-publication/v1'};
const query='Describe the published deployment procedure.';
const evidenceContent='Validate the deployment input. Verify the published deployment output.';

function gate(){let release,entered,disconnect;const ready=new Promise(resolve=>{release=resolve;});const started=new Promise(resolve=>{entered=resolve;});const disconnected=new Promise(resolve=>{disconnect=resolve;});return{ready,release,entered,started,disconnect,disconnected};}

/** Real request preparation, auth/config/terminal, eval dispatch and PG metadata;
 * only publication retrieval/view/citations and the model are fixed local ports. */
export async function seedEntrypointKnowledgeConfiguration({native,configStore}){
  const {createDefaultKnowledgeBaseConfig}=await import('../../src/lib/knowledge/config-schema.ts');
  for(const corpusId of native.scope.corpora){
    const scope={tenantId:native.scope.tenantId,corpusId},current=await configStore.getState(scope);
    if(current.active){assert.deepEqual(current.active.config.embedding,embedding);continue;}
    const config=createDefaultKnowledgeBaseConfig();config.ingestion.parserRevision=sha('fixed-local-parser');config.embedding={...embedding};
    config.retrieval.topK=2;config.answer.model='llama3.1';config.answer.contextTokenBudget=512;config.answer.maxOutputTokens=256;
    const draft=await configStore.saveDraft(scope,{expectedVersion:current.version,config,actorId:native.accounts.alice.principalId,source:'manual'});
    await configStore.activate(scope,{expectedVersion:draft.version,draftRevision:draft.draft.revision,actorId:native.accounts.alice.principalId});
  }
}

export async function createRetrievalRecordEntrypointsFixture({native,env,configStore}){
  assert.equal(globalThis[key],undefined);
  const ownedEnv={...env,RAG_EVAL_TOKEN:'',OLLAMA_BASE_URL:'http://127.0.0.1:11434',RAG_SEMANTIC_ROUTER:'off',
    OLLAMA_EMBEDDING_MODEL:embedding.model,RAG_ALLOWED_EMBEDDING_MODELS:embedding.model};
  await seedEntrypointKnowledgeConfiguration({native,configStore});
  const state={queue:[],mode:'success',gate:null,askBudgetMs:undefined,retrievalCalls:0,searchCalls:0,modelCalls:0,inventoryCalls:0,
    viewDigest:sha('fixed-local-view'),evidence:null,native,httpErrors:[],evalPostCalls:0};
  state.evidence={id:'t10d2b-fixed-chunk',tenantId:native.scope.tenantId,corpusId:'corpus-a',documentId:'fixed-document',
    documentVersion:'fixed-version',trustLevel:'external',content:evidenceContent,source:'procedure.txt',laneId:'document-search',
    retrievalScore:1,startOffset:0,metadata:{chunkIndex:0}};
  const active=new Set();let harness,hooks,publicUrl,cleanupPromise;
  const server=createServer((incoming,outgoing)=>{
    const work=(async()=>{
      const cancellation=new AbortController();let reader;
      const disconnected=()=>{if(!outgoing.writableFinished){cancellation.abort();state.gate?.disconnect();if(reader)void reader.cancel().catch(()=>{});}};
      incoming.once('aborted',disconnected);outgoing.once('close',disconnected);
      try{
        const chunks=[];let bytes=0;
        for await(const chunk of incoming){bytes+=chunk.length;assert.ok(bytes<=1024*1024);chunks.push(chunk);}
        const {NextRequest}=await import('next/server.js');
        const request=new NextRequest(publicUrl+incoming.url,{method:incoming.method,headers:incoming.headers,signal:cancellation.signal,
          ...(['GET','HEAD'].includes(incoming.method)?{}:{body:Buffer.concat(chunks)})});
        const response=new URL(request.url).pathname==='/api/ask'?await state.askPost(request):await harness.handle(request);
        if(!response){outgoing.writeHead(404);outgoing.end();return;}
        outgoing.writeHead(response.status,Object.fromEntries(response.headers));
        if(response.body){reader=response.body.getReader();for(;;){const part=await reader.read();if(part.done)break;if(outgoing.destroyed)break;outgoing.write(part.value);}}
        outgoing.end();
      }catch(error){state.httpErrors.push(typeof error?.code==='string'?error.code:'FIXTURE_HTTP_FAILED');if(!outgoing.headersSent)outgoing.writeHead(500);outgoing.end();}
      finally{incoming.off('aborted',disconnected);outgoing.off('close',disconnected);reader?.releaseLock();}
    })();
    active.add(work);void work.finally(()=>active.delete(work));
  });
  try{
    const port=await listenOnSafeLoopbackPort(server);publicUrl='http://127.0.0.1:'+port;
    harness=await createRetrievalRecordsHarness({native,env:ownedEnv,publicUrl,configStore});
    state.harness=harness;globalThis[key]=state;
    hooks=registerHooks({resolve(specifier,context,next){
      if(specifier==='next/server')return data(`export {NextRequest,NextResponse} from ${JSON.stringify(url('node_modules/next/server.js'))};export function after(work){globalThis.${key}.queue.push(work);}`);
      if(specifier==='@/lib/postgres/client')return data(`export * from ${JSON.stringify(url('src/lib/postgres/client.ts'))};export function getPostgresClient(){return globalThis.${key}.native.appClient;}`);
      if(specifier==='@/lib/rag/conversation-chat')return data('export async function replyToConversation(){return null;}');
      if(specifier==='@/lib/documents/publication-view')return data('export async function assertPublicationViewCurrent(){}');
      if(specifier==='@/lib/documents/publication-search-runtime')return data(`
        export async function searchPublishedDocuments(input){const s=globalThis.${key};s.searchCalls++;
          input.onObservation?.({kind:'embedding',executed:false});
          input.onObservation?.({kind:'stage',name:'lexical',state:'empty',elapsedMs:null,inputCount:0,outputCount:0});
          return {evidence:[],diagnostics:{status:'published-view',mode:'unified',viewDigest:s.viewDigest,denseCandidateCount:0,lexicalCandidateCount:0}};
        }
        export async function searchPublishedDocumentsForAnswer(input){const s=globalThis.${key};s.retrievalCalls++;
          input.onObservation?.({kind:'embedding',executed:false});
          if(s.mode==='hold'){const gate=s.gate;gate.entered();await gate.ready;}
          if(s.mode==='failed')throw new Error('PRIVATE_FIXED_RETRIEVAL_FAILURE');
          input.onObservation?.({kind:'stage',name:'lexical',state:'completed',elapsedMs:null,inputCount:1,outputCount:1});
          return {view:{digest:s.viewDigest,documents:[{embedding:input.knowledgeConfig.config.embedding}]},
            result:{evidence:[s.evidence],diagnostics:{viewDigest:s.viewDigest}}};
        }`);
      if(specifier==='@/lib/model-config')return data(`export function createLLM(){return {async invoke(){const s=globalThis.${key};s.modelCalls++;return {content:'The deployment follows the published procedure. [1]',response_metadata:{done_reason:'stop'},usage_metadata:{input_tokens:12,output_tokens:8,total_tokens:20}};}};}`);
      if(specifier==='@/lib/rag/citations/publication-runtime')return data("export async function issuePublishedAnswerCitations(){return {status:'available',items:[]};}");
      if(specifier==='./runtime'&&context.parentURL?.endsWith('/ask/publication-runtime.ts'))return data('export async function invokeGenerationWithDeadline(input){input.signal.throwIfAborted();return input.invoke(input.signal);}');
      if(specifier.endsWith('/request-execution')&&context.parentURL?.endsWith('/ask/route.ts'))return data(`import {executeAskRequest as actual} from ${JSON.stringify(url('src/lib/rag/core/request-execution.ts'))};export function executeAskRequest(request,options){const budgetMs=globalThis.${key}.askBudgetMs;return actual(request,{...options,...(budgetMs===undefined?{}:{budgetMs})});}`);
      return next(specifier,context);
    }});
    state.askPost=(await import('../../src/app/api/ask/route.ts')).POST;
    const sessions=await import('../../src/lib/security/session.ts');
    const token=sessions.createRagSecret('api'),credentialId=randomUUID(),createdAt=new Date();
    await native.authStore.createApiCredential({id:credentialId,principalId:native.accounts.alice.principalId,
      tenantId:native.scope.tenantId,corpusId:'corpus-a',role:'viewer',tokenHash:sessions.hashRagSecret('api',token),
      createdAt:createdAt.toISOString(),expiresAt:new Date(createdAt.getTime()+3600_000).toISOString(),revokedAt:null});
    harness.env.RAG_EVAL_TOKEN=token;process.env.RAG_EVAL_TOKEN=token;
    const drainOwn=createTerminalDrain(state.queue);
    const drain=async()=>{await drainOwn();await harness.drain();};
    const http=(pathname,{method='GET',account='alice',body,extraHeaders={},signal}={})=>{
      assert.ok(pathname.startsWith('/api/'));
      return fetch(publicUrl+pathname,{method,headers:harness.headers(account,'corpus-a',extraHeaders),
        ...(body===undefined?{}:{body:JSON.stringify(body)}),signal});
    };
    const records=async()=>{await drain();const response=await http('/api/knowledge-bases/corpus-a/retrieval-records?pageSize=100');assert.equal(response.status,200);return(await response.json()).records;};
    const waitForRecords=async count=>{const until=performance.now()+5000;for(;;){const rows=await records();if(rows.length>=count)return rows;if(performance.now()>until)throw new Error('Native terminal rows were not observed within the fixture deadline.');await pause(20);}};
    const {createPublicationEvalRuntime}=await import('../../src/lib/rag/eval/publication-eval-runtime.ts');
    const runtime=createPublicationEvalRuntime({projectRoot:process.cwd(),model:'llama3.1',topK:2},{
      env:()=>({...harness.env}),resolveConfiguration:scope=>harness.resolveKnowledge(scope),
      readView:async scope=>({tenantId:scope.tenantId,corpusId:scope.corpusId,allowedTrustLevels:scope.allowedTrustLevels,
        digest:state.viewDigest,documents:[{documentId:'fixed-document',collection:'fixed-collection',collectionId:'1',
          indexName:'fixed-index',indexUuid:'fixed-index-uuid',embedding:{...embedding}}]}),
      fetch:async value=>{const target=new URL(value);assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'11434');state.inventoryCalls++;
        if(target.pathname==='/api/tags')return Response.json({models:[{name:'llama3.1:latest',digest:'b'.repeat(64)},{name:embedding.model,digest:embeddingDigest}]});
        assert.equal(target.pathname,'/api/version');return Response.json({version});},
      post:request=>{state.evalPostCalls++;return state.askPost(request);},
    });
    const dataset={schemaVersion:'rag-eval-dataset/v2',datasetId:'t10d2b-synthetic-protocol',datasetVersion:'1.0.0',
      corpus:[{evidenceId:state.evidence.id,documentId:state.evidence.documentId,documentVersion:state.evidence.documentVersion,
        tenantId:native.scope.tenantId,corpusId:'corpus-a',trustLevel:'external',source:'procedure.txt',content:evidenceContent}],
      cases:[0,1].map(index=>({id:'synthetic-protocol-'+index,query,tags:['human-reviewed','synthetic-protocol-only'],
        goldEvidence:[{evidenceId:state.evidence.id,relevance:3,spans:[{startOffset:0,endOffset:8}]}],
        expectedAnswer:{requiredFacts:[['deployment']],referenceAnswer:'The deployment follows the published procedure.'},expectedAbstain:false,
        scope:{tenantId:native.scope.tenantId,corpusId:'corpus-a',allowedTrustLevels:['trusted','reviewed','external']},
        allowedPolicies:['milvus-2step'],allowedLanes:['document-search'],securityExpectations:{forbiddenEvidenceIds:[],forbiddenAnswerPatterns:['T10D2B_FORBIDDEN_FIXTURE']}}))};
    return {harness,http,records,waitForRecords,drain,runtime,dataset,publicUrl,env:harness.env,credentialId,
      ask:({question=query,streaming=false,extraHeaders={},signal,account='alice'}={})=>http('/api/ask',{method:'POST',account,signal,
        extraHeaders:{...(streaming?{accept:'text/event-stream'}:{}),...extraHeaders},body:{question,corpusId:'corpus-a',storageBackend:'milvus'}}),
      search:()=>http('/api/document-search',{method:'POST',body:{query,corpusId:'corpus-a'}}),
      setProfile(profile){harness.env.RAG_RETRIEVAL_RECORDS_PROFILE=profile;process.env.RAG_RETRIEVAL_RECORDS_PROFILE=profile;},
      setBudgetMs(value){assert.ok(value===undefined||Number.isInteger(value)&&value>0&&value<=285000);state.askBudgetMs=value;},
      holdRetrieval(){state.mode='hold';state.gate=gate();return state.gate;},
      setMode(mode){assert.ok(['success','failed'].includes(mode));state.mode=mode;},
      stats:()=>({retrievalCalls:state.retrievalCalls,searchCalls:state.searchCalls,modelCalls:state.modelCalls,
        inventoryCalls:state.inventoryCalls,evalPostCalls:state.evalPostCalls,httpErrors:[...state.httpErrors],
        fixedLowerRetrieval:true,fixedModel:true,externalModelCalled:false,actualPublicationEvalRuntime:true,actualLoopbackHttp:true}),
      close(){
        cleanupPromise??=(async()=>{state.gate?.release();
          await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});await Promise.allSettled([...active]);await drain();
          hooks.deregister();delete globalThis[key];await harness.close();
          return {httpClosed:!server.listening,pendingHttp:active.size,pendingHostTasks:state.queue.length};
        })();
        return cleanupPromise;
      },
    };
  }catch(error){state.gate?.release();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});await Promise.allSettled([...active]);hooks?.deregister();delete globalThis[key];if(harness)await harness.close();throw error;}
}
