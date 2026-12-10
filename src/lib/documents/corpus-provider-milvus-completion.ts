import {setTimeout as delay} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';
import type {MilvusClient} from '@zilliz/milvus2-sdk-node';

interface CompletionInput {collectionName:string;signal:AbortSignal;timeoutMs?:number;assertCurrent?:()=>Promise<void>}
interface CompletionClock {remaining:()=>number;bounded:<T>(work:()=>Promise<T>)=>Promise<T>;checkpoint:()=>Promise<void>;pause:()=>Promise<void>}
async function withCompletionDeadline({collectionName,signal,timeoutMs=30000,assertCurrent=async()=>{}}:CompletionInput,work:(clock:CompletionClock)=>Promise<void>):Promise<void>{
 if(!/^rag_corpus_[a-z0-9_]+$/.test(collectionName)||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000)throw invalid();
 const deadline=performance.now()+timeoutMs;
 const remaining=()=>{const value=Math.floor(deadline-performance.now());if(signal.aborted||value<1)throw invalid();return value;};
 const bounded=async<T>(work:()=>Promise<T>):Promise<T>=>{
  const ms=remaining();let timer:ReturnType<typeof setTimeout>|undefined,onAbort:(()=>void)|undefined;
  try{
   const cancellation=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(invalid()),ms);onAbort=()=>reject(invalid());signal.addEventListener('abort',onAbort,{once:true});
    if(signal.aborted)onAbort();
   });
   const result=await Promise.race([Promise.resolve().then(work),cancellation]);remaining();return result;
  }finally{if(timer)clearTimeout(timer);if(onAbort)signal.removeEventListener('abort',onAbort);}
 };
 await work({remaining,bounded,checkpoint:()=>bounded(assertCurrent),pause:()=>bounded(()=>delay(Math.min(100,remaining()),undefined,{signal}))});
}

/** Private transport primitive, invoked only after the dispatch permit is consumed.
 * The pinned flushSync drops collection_name and ignores failed poll statuses;
 * exact-resource writers need an explicit, bounded read-only completion check. */
export async function flushCorpusMilvusOnce(input:CompletionInput&{client:Pick<MilvusClient,'flush'|'getFlushState'>}):Promise<void>{
 const {client,collectionName}=input;
 await withCompletionDeadline(input,async({remaining,bounded,checkpoint,pause})=>{
 await checkpoint();
 // One Flush mutation only. A timeout leaves the journal unknown, even if a
 // delayed server response later arrives; polling never repeats the mutation.
 const response=object(await bounded(()=>client.flush({collection_names:[collectionName],timeout:remaining()})));success(response);
 const byCollection=object(response.coll_segIDs);
 if(Object.keys(byCollection).length!==1||!Object.hasOwn(byCollection,collectionName))throw invalid();
 const raw=object(byCollection[collectionName]).data;
 if(!Array.isArray(raw)||raw.length>13500)throw invalid();
 const segments=raw.map(value=>{
  if(typeof value==='number'&&(!Number.isSafeInteger(value)||value<1))throw invalid();
  const decimal=String(value);if(!/^[1-9][0-9]{0,18}$/.test(decimal)||BigInt(decimal)>BigInt('9223372036854775807'))throw invalid();return decimal;
 });
 if(new Set(segments).size!==segments.length)throw invalid();
 for(;;){
  await checkpoint();
  // SDK typings incorrectly restrict int64 IDs to number[]. Keep the genuine
  // decimal strings accepted by its proto-loader to avoid precision loss.
  const state=object(await bounded(()=>Reflect.apply(client.getFlushState,client,[{
   collection_name:collectionName,db_name:'default',segmentIDs:segments,timeout:remaining(),
  }]) as Promise<unknown>));success(state);
  if(typeof state.flushed!=='boolean')throw invalid();
  if(state.flushed){await checkpoint();return;}
  await pause();
 }
 });
}
/** loadCollectionSync also polls indefinitely in the pinned SDK. Keep the
 * single LoadCollection mutation distinct from bounded progress reads. */
export async function loadCorpusMilvusOnce(input:CompletionInput&{client:Pick<MilvusClient,'loadCollectionAsync'|'getLoadingProgress'>}):Promise<void>{
 const {client,collectionName}=input;
 await withCompletionDeadline(input,async({remaining,bounded,checkpoint,pause})=>{
  await checkpoint();success(object(await bounded(()=>client.loadCollectionAsync({collection_name:collectionName,timeout:remaining()}))));
  for(;;){
   await checkpoint();const state=object(await bounded(()=>client.getLoadingProgress({collection_name:collectionName,db_name:'default',timeout:remaining()})));success(state);
   const raw=state.progress;if(typeof raw!=='number'&&typeof raw!=='string'||!/^\d{1,3}$/.test(String(raw)))throw invalid();
   const progress=Number(raw);if(progress>100)throw invalid();
   if(progress===100){await checkpoint();return;}await pause();
  }
 });
}
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function success(value:Record<string,unknown>){const status=object(value.status??value);if(status.error_code!=='Success'||status.code!==undefined&&Number(status.code)!==0)throw invalid();}
function invalid(){return new Error('The exact-resource Milvus operation could not be verified.');}
