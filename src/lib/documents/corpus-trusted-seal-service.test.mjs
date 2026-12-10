import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {TrustedCorpusSealService,recordVerifiedCorpusTrustedSeal}=await import('./corpus-trusted-seal-service.ts');
test('trusted service rejects injected clients, callbacks, plaintext ES and transport overrides before constructing clients',()=>{
 const pg={host:'127.0.0.1',port:5432,database:'test',user:'operator',password:'private-password'};
 const config={enabled:true,operatorPostgres:pg,coordinatorPostgres:{...pg,user:'coordinator'},milvus:{address:'127.0.0.1:19530',admin:{username:'root',password:'changed-password'},backend:{backendId:'11111111-1111-4111-8111-111111111111',backendIdentity:'fixture'}},elasticsearch:{node:'https://127.0.0.1:9200',ca:'CA',admin:{username:'elastic',password:'changed-password'},backend:{backendId:'22222222-2222-4222-8222-222222222222',backendIdentity:'elasticsearch-cluster:fixture'}}};
 assert.ok(new TrustedCorpusSealService(config));
 for(const patch of [{client:{}},{assertWriterDrained:()=>true},{enabled:false},{operatorPostgres:{...pg,connectionString:'postgres://bad'}},{elasticsearch:{...config.elasticsearch,node:'http://127.0.0.1:9200'}}])assert.throws(()=>new TrustedCorpusSealService({...config,...patch}));
});
test('copied data-only observation and claimed settled flags cannot record a trusted seal',async()=>{
 let calls=0;await assert.rejects(recordVerifiedCorpusTrustedSeal({async action(){calls++;}}, {writerDrained:true,productionAuthorized:true}));assert.equal(calls,0);
});

test('empty reader inventory retains the C42 hash; normalized public inventory changes only its authority digest',async()=>{
 const {corpusTrustedSealConfigurationDigest}=await import('./corpus-trusted-seal-service.ts');
 const pg={host:'127.0.0.1',port:5432,database:'test',user:'operator',password:'private-password'};
 const config={enabled:true,operatorPostgres:pg,coordinatorPostgres:{...pg,user:'coordinator'},milvus:{address:'127.0.0.1:19530',admin:{username:'root',password:'changed-password'},backend:{backendId:'11111111-1111-4111-8111-111111111111',backendIdentity:'fixture'}},elasticsearch:{node:'https://127.0.0.1:9200',ca:'CA',admin:{username:'elastic',password:'changed-password'},backend:{backendId:'22222222-2222-4222-8222-222222222222',backendIdentity:'elasticsearch-cluster:fixture'}}};
 const original='sha256:93d6cdf63554388a7d152afd5a185948dc68277098425a4481e8813609f0b2de';assert.equal(corpusTrustedSealConfigurationDigest(config),original);assert.equal(corpusTrustedSealConfigurationDigest({...config,expectedReaders:[]}),original);
 const reader={provider:'milvus',...config.milvus.backend,username:'rag_reader',role:'rag_read_role',resources:['rag_corpus_00000000000040008000000000000002','rag_corpus_00000000000040008000000000000001']};
 const digest=corpusTrustedSealConfigurationDigest({...config,expectedReaders:[reader]});assert.notEqual(digest,original);assert.equal(corpusTrustedSealConfigurationDigest({...config,expectedReaders:[{...reader,resources:[...reader.resources].reverse()}]}),digest);
 assert.throws(()=>new TrustedCorpusSealService({...config,expectedReaders:[{...reader,backendIdentity:'different-backend'}]}));
 assert.throws(()=>new TrustedCorpusSealService({...config,expectedReaders:[{...reader,password:'untrusted secret'}]}));
});

test('dedicated backup inventory binds C42 authority without changing the empty historical digest',async()=>{
 const {corpusTrustedSealConfigurationDigest}=await import('./corpus-trusted-seal-service.ts');
 const pg={host:'127.0.0.1',port:5432,database:'test',user:'operator',password:'private-password'};
 const config={enabled:true,operatorPostgres:pg,coordinatorPostgres:{...pg,user:'coordinator'},milvus:{address:'127.0.0.1:19530',admin:{username:'root',password:'changed-password'},backend:{backendId:'11111111-1111-4111-8111-111111111111',backendIdentity:'fixture'}},elasticsearch:{node:'https://127.0.0.1:9200',ca:'CA',admin:{username:'elastic',password:'changed-password'},backend:{backendId:'22222222-2222-4222-8222-222222222222',backendIdentity:'elasticsearch-cluster:fixture'}}};
 const original=corpusTrustedSealConfigurationDigest(config);
 assert.equal(corpusTrustedSealConfigurationDigest({...config,expectedBackupReaders:[]}),original);
 const reader={provider:'milvus',...config.milvus.backend,username:'backup_reader',role:'backup_role',resources:Array.from({length:100},(_,i)=>'rag_publication_'+i.toString(16).padStart(32,'0'))};
 const digest=corpusTrustedSealConfigurationDigest({...config,expectedBackupReaders:[reader]});assert.notEqual(digest,original);
 assert.equal(corpusTrustedSealConfigurationDigest({...config,expectedBackupReaders:[{...reader,resources:[...reader.resources].reverse()}]}),digest);
 const query={...reader,resources:['rag_corpus_00000000000040008000000000000001']};
 assert.throws(()=>new TrustedCorpusSealService({...config,expectedReaders:[query],expectedBackupReaders:[reader]}));
 assert.throws(()=>new TrustedCorpusSealService({...config,expectedBackupReaders:[{...reader,password:'private'}]}));
 assert.throws(()=>new TrustedCorpusSealService({...config,expectedBackupReaders:[{...reader,backendIdentity:'other'}]}));
});
