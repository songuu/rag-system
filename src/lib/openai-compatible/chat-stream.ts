import {CHAT_MODEL_ALIAS} from './chat-contract';

export const CHAT_STREAM_LIMITS=Object.freeze({answerBytes:256*1024,eventBytes:4096,contentCharacters:512,deliveryTimeoutMs:30_000});
interface Options {created?:number;signal?:AbortSignal;deliveryTimeoutMs?:number}

/** A wire adapter for the final native Ask answer. It never accepts provider
 * drafts, evidence/configuration objects, or invented token observations. */
export function createFinalChatCompletionStream(requestId:string,answer:string,options:Options={}):ReadableStream<Uint8Array>{
  options.signal?.throwIfAborted();
  const created=options.created??Math.floor(Date.now()/1000),timeout=options.deliveryTimeoutMs??CHAT_STREAM_LIMITS.deliveryTimeoutMs;
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(requestId)||typeof answer!=='string'||!answer.trim()||Buffer.byteLength(answer,'utf8')>CHAT_STREAM_LIMITS.answerBytes
    ||!Number.isSafeInteger(created)||created<0||!Number.isSafeInteger(timeout)||timeout<1||timeout>CHAT_STREAM_LIMITS.deliveryTimeoutMs)throw new Error('Invalid final completion.');
  for(let i=0;i<answer.length;i++){
    const value=answer.charCodeAt(i);
    if(value>=0xd800&&value<=0xdbff){const next=answer.charCodeAt(++i);if(!(next>=0xdc00&&next<=0xdfff))throw new Error('Invalid final completion.');}
    else if(value>=0xdc00&&value<=0xdfff)throw new Error('Invalid final completion.');
  }
  const signal=options.signal,encoder=new TextEncoder(),expires=performance.now()+timeout;
  const identity={id:`chatcmpl-${requestId}`,object:'chat.completion.chunk',created,model:CHAT_MODEL_ALIAS};
  let phase:'role'|'content'|'finish'|'done'='role',offset=0,terminal=false;
  let timer:ReturnType<typeof setTimeout>|undefined,controller:ReadableStreamDefaultController<Uint8Array>|undefined;
  const cleanup=()=>{answer='';if(timer)clearTimeout(timer);signal?.removeEventListener('abort',interrupt);};
  const interrupt=()=>{if(terminal)return;terminal=true;cleanup();controller?.error(new Error('Chat completion stream interrupted.'));};
  const event=(delta:Record<string,string>,finish_reason:'stop'|null)=>{
    const bytes=encoder.encode('data: '+JSON.stringify({...identity,choices:[{index:0,delta,finish_reason,logprobs:null}]})+'\n\n');
    if(bytes.byteLength>CHAT_STREAM_LIMITS.eventBytes)throw new Error('Completion event exceeds its budget.');
    return bytes;
  };
  return new ReadableStream<Uint8Array>({
    start(value){
      controller=value;signal?.addEventListener('abort',interrupt,{once:true});
      timer=setTimeout(interrupt,timeout);if(signal?.aborted)interrupt();
    },
    pull(value){
      if(terminal)return;
      // A busy event loop must not let a delayed timer turn an expired stream into success.
      if(signal?.aborted||performance.now()>=expires){interrupt();return;}
      try{
        if(phase==='role'){value.enqueue(event({role:'assistant',content:''},null));phase='content';return;}
        if(phase==='content'){
          let end=Math.min(offset+CHAT_STREAM_LIMITS.contentCharacters,answer.length);
          if(end<answer.length&&answer.charCodeAt(end-1)>=0xd800&&answer.charCodeAt(end-1)<=0xdbff)end--;
          value.enqueue(event({content:answer.slice(offset,end)},null));offset=end;
          if(offset===answer.length)phase='finish';return;
        }
        if(phase==='finish'){value.enqueue(event({},'stop'));phase='done';return;}
        value.enqueue(encoder.encode('data: [DONE]\n\n'));terminal=true;cleanup();value.close();
      }catch{interrupt();}
    },
    cancel(){terminal=true;cleanup();},
  },{highWaterMark:0});
}
