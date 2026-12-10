import {Client,type ClientConfig} from 'pg';
import type {PostgresQueryClient,PostgresQueryResult} from '../postgres/client';
import {CORPUS_BUILD_OPERATOR_CAPABILITY_SQL} from './corpus-build-capability-sql.mjs';
import {CORPUS_PROVIDER_DISPATCH_SQL,CORPUS_PROVIDER_DISPATCH_READ_SQL,CorpusProviderDispatchError} from './corpus-provider-dispatch-store';
import {corpusDispatchUuid} from './corpus-provider-dispatch';

export const CORPUS_PROVIDER_OWNER_CHECK_SQL=`with owner_key as(select hashtextextended('corpus-provider-owner/v1:'||$1::uuid::text,0) value)
 select exists(select 1 from pg_catalog.pg_locks l,owner_key k
 where l.locktype='advisory' and l.pid=pg_backend_pid() and l.granted and l.objsubid=1
 and l.classid=((k.value>>32)&4294967295)::oid and l.objid=(k.value&4294967295)::oid) as held`;
const PRIVATE_READS=new Set([
  'select public.rag_read_corpus_build($1::uuid,$2,$3) as result',
  'select public.rag_read_corpus_build_members($1::uuid,$2,$3,$4,$5::integer) as result',
  'select public.rag_read_corpus_shard_intents($1::uuid,$2,$3,$4::bigint) as result',
  'select public.rag_read_corpus_prepared_feed($1::uuid,$2,$3,$4::uuid,$5::bigint,$6::integer,$7::integer,$8::jsonb) as result',
]);

/** A private non-pooled physical connection. Its advisory lock coordinates
 * trusted processes; an already issued external RPC cannot be fenced by PG. */
export class CorpusProviderOwnerSession implements PostgresQueryClient {
  readonly #client:Client;readonly #abort=new AbortController();readonly #timeoutMs:number;
  #state:'new'|'active'|'failed'|'closed'='new';#operationId?:string;#busy=false;#pending?:Promise<unknown>;#ending?:Promise<void>;
  constructor(config:ClientConfig,timeoutMs=30000,dependencies:{createClient?:(config:ClientConfig)=>Client}={}){
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<50||timeoutMs>300000)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_INVALID');
    this.#timeoutMs=timeoutMs;const selected={...config,connectionTimeoutMillis:timeoutMs,application_name:'rag-corpus-provider-owner'};
    this.#client=dependencies.createClient?.(selected)??new Client(selected);
    this.#client.on('error',()=>this.#lost());this.#client.on('end',()=>this.#lost());
  }
  get signal():AbortSignal{return this.#abort.signal;}
  async start():Promise<void>{
    if(this.#state!=='new')throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT');this.#state='failed';
    try{await bounded(this.#client.connect(),this.#timeoutMs);if(this.signal.aborted)throw new Error('Owner unavailable.');this.#state='active';}
    catch{this.#lost();await this.#end();throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNAVAILABLE');}
  }
  async bindOperation(operationId:string):Promise<void>{
    corpusDispatchUuid(operationId);if(this.#state!=='active'||this.#operationId&&this.#operationId!==operationId)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT');
    this.#operationId=operationId;await this.assertOwner();
  }
  async query<T>(text:string,values?:unknown[]):Promise<PostgresQueryResult<T>>{
    const action=text===CORPUS_PROVIDER_DISPATCH_SQL&&Array.isArray(values)&&values.length===10?values[8]:undefined;
    const historical=action==='ack'||action==='unknown'||action==='observe';
    // Configuration admission uses the existing fixed read-only STATE_SELECT;
    // the connected operator role independently forbids every table mutation.
    const configurationRead=text.startsWith('select h.version::text as version,h.draft_revision::text,h.active_revision::text,')
      &&text.endsWith('where h.tenant_id=$1 and h.corpus_id=$2')&&!text.includes(';')&&Array.isArray(values)&&values.length===2;
    const allowed=PRIVATE_READS.has(text)||text===CORPUS_PROVIDER_DISPATCH_SQL||text===CORPUS_PROVIDER_DISPATCH_READ_SQL||text===CORPUS_BUILD_OPERATOR_CAPABILITY_SQL||configurationRead;
    if(!allowed||this.#state!=='active'&&!(this.#state==='failed'&&historical))throw new CorpusProviderDispatchError('CORPUS_DISPATCH_FORBIDDEN');
    try{const result=await bounded(this.#client.query(text,values),this.#timeoutMs,historical?undefined:this.signal);return {rows:result.rows as T[],rowCount:result.rowCount};}
    catch(error){
      // SQL business failures preserve their closed domain mapping in the store.
      // A connection failure poisons this physical owner for every later begin.
      if(this.signal.aborted||error&&typeof error==='object'&&'code'in error&&['ECONNRESET','EPIPE','57P01','08006'].includes(String(error.code)))this.#lost();
      throw error;
    }
  }
  async assertOwner():Promise<void>{
    if(this.#state!=='active'||this.signal.aborted||!this.#operationId)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT');
    try{const result=await bounded(this.#client.query<{held:boolean}>(CORPUS_PROVIDER_OWNER_CHECK_SQL,[this.#operationId]),this.#timeoutMs,this.signal);
      if(result.rows.length!==1||result.rows[0]?.held!==true||this.signal.aborted)throw new Error('Owner lost.');
    }catch{this.#lost();throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNAVAILABLE');}
  }
  /** One callback includes its single RPC and historical ACK. A timeout aborts
   * future mutations but keeps the connection/lock until that callback settles. */
  async execute<T>(work:(signal:AbortSignal)=>Promise<T>):Promise<T>{
    if(this.#busy)throw new CorpusProviderDispatchError('CORPUS_DISPATCH_CONFLICT');this.#busy=true;
    try{await this.assertOwner();let settled=false;
      const pending=Promise.resolve().then(()=>work(this.signal)).finally(()=>{settled=true;});this.#pending=pending;
      try{const result=await bounded(pending,this.#timeoutMs,this.signal);this.#pending=undefined;await this.assertOwner();return result;}
      catch{this.#lost();if(!settled)void pending.then(()=>this.#afterPending(pending),()=>this.#afterPending(pending));else this.#pending=undefined;throw new CorpusProviderDispatchError('CORPUS_DISPATCH_UNKNOWN');}
    }finally{this.#busy=false;}
  }
  async close():Promise<void>{
    this.#lost();const pending=this.#pending;
    if(pending){
      // Never release the cooperation lock merely because a local wait expired.
      void pending.then(()=>this.#afterPending(pending),()=>this.#afterPending(pending));
      await bounded(pending.catch(()=>undefined),this.#timeoutMs).catch(()=>undefined);return;
    }
    await this.#end();
  }
  #lost(){if(this.#state!=='closed')this.#state='failed';this.#abort.abort();}
  async #afterPending(pending:Promise<unknown>){if(this.#pending===pending)this.#pending=undefined;await this.#end();}
  async #end(){this.#state='closed';this.#ending??=this.#client.end().catch(()=>undefined);await bounded(this.#ending,this.#timeoutMs).catch(()=>undefined);}
}
async function bounded<T>(promise:Promise<T>,timeoutMs:number,signal?:AbortSignal):Promise<T>{
  let timer:ReturnType<typeof setTimeout>|undefined,onAbort:(()=>void)|undefined;
  try{return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Corpus provider owner timed out.')),timeoutMs);
    if(signal){onAbort=()=>reject(new Error('Corpus provider owner was lost.'));signal.addEventListener('abort',onAbort,{once:true});if(signal.aborted)onAbort();}})]);}
  finally{if(timer)clearTimeout(timer);if(onAbort)signal?.removeEventListener('abort',onAbort);}
}
