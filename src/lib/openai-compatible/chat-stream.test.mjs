import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,n){try{return n(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return n(s+'.ts',c);throw e;}}});
const {createFinalChatCompletionStream,CHAT_STREAM_LIMITS}=await import('./chat-stream.ts');
async function frames(stream){const result=[],reader=stream.getReader();for(;;){const {value,done}=await reader.read();if(done)break;result.push(new TextDecoder().decode(value));}return result;}
test('final answer becomes bounded SSE deltas with one stable identity and terminal DONE',async()=>{
  const answer='a'.repeat(511)+'🙂中文\n\ndata: [DONE]\r\n"quoted"'+'尾'.repeat(1500);
  const wire=await frames(createFinalChatCompletionStream('request-id',answer,{created:123}));
  assert.ok(wire.every(frame=>Buffer.byteLength(frame)<=CHAT_STREAM_LIMITS.eventBytes));assert.equal(wire.at(-1),'data: [DONE]\n\n');
  const events=wire.slice(0,-1).map(frame=>JSON.parse(frame.slice(6)));
  assert.ok(events.every(event=>event.id==='chatcmpl-request-id'&&event.created===123&&event.model==='rag'&&event.object==='chat.completion.chunk'));
  assert.equal(events[0].choices[0].delta.role,'assistant');assert.equal(events.at(-1).choices[0].finish_reason,'stop');
  assert.equal(events.map(event=>event.choices[0].delta.content??'').join(''),answer);
  assert.equal(wire.filter(frame=>frame==='data: [DONE]\n\n').length,1);assert.ok(events.every(event=>!Object.hasOwn(event,'usage')));
  for(const event of events)assert.equal((event.choices[0].delta.content??'').isWellFormed(),true);
});
test('invalid or oversized upstream answers reject before creating a successful stream',()=>{
  for(const answer of ['', ' ', '\ud800','x'.repeat(CHAT_STREAM_LIMITS.answerBytes+1)])assert.throws(()=>createFinalChatCompletionStream('id',answer));
  assert.throws(()=>createFinalChatCompletionStream('bad\nid','answer'));
});
test('cancellation and consumer close stop delivery without a fabricated successful terminal',async()=>{
  const controller=new AbortController(),stream=createFinalChatCompletionStream('id','answer'.repeat(500),{signal:controller.signal});
  const reader=stream.getReader();const first=new TextDecoder().decode((await reader.read()).value);assert.ok(first.includes('assistant'));
  controller.abort();await assert.rejects(reader.read(),/interrupted|cancel/i);
  const cancelled=createFinalChatCompletionStream('id','answer');await cancelled.cancel();assert.deepEqual(await frames(cancelled),[]);
  const aborted=new AbortController();aborted.abort();assert.throws(()=>createFinalChatCompletionStream('id','answer',{signal:aborted.signal}));
});
test('unconsumed delivery has a fixed lifetime and cannot retain a buffered answer indefinitely',async()=>{
  const stream=createFinalChatCompletionStream('id','answer',{deliveryTimeoutMs:10});
  await new Promise(resolve=>setTimeout(resolve,30));await assert.rejects(stream.getReader().read(),/interrupted|time/i);
});

test('a blocked event loop cannot let an expired delivery emit its first event',async()=>{
  const stream=createFinalChatCompletionStream('id','answer',{deliveryTimeoutMs:1});
  const until=performance.now()+5;while(performance.now()<until){}
  await assert.rejects(stream.getReader().read(),/interrupted/);
});
