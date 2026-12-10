import {fork} from 'node:child_process';

/** Test-only child: SDK loading and service deadlines are separate. Secrets
 * enter only the private IPC channel after the listener confirms readiness. */
export function startCorpusTrustedSealChild(config,request,{startupTimeoutMs=120000,serviceTimeoutMs=60000}={}){
 const child=fork(new URL('./corpus-trusted-seal-child.mjs',import.meta.url),[],{execArgv:['--experimental-strip-types'],silent:true,windowsHide:true});
 let result,stderr='',isReady=false,closed=false,stopping=false,serviceTimer;
 let resolveReady,rejectReady,resolveDone;
 const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
 // A child can fail before the caller reaches its await; preserve rejection
 // without creating an unhandled promise rejection in the parent test runner.
 void ready.catch(()=>{});
 const done=new Promise(resolve=>{resolveDone=resolve;});
 const startupTimer=setTimeout(()=>{
  if(isReady||closed)return;stopping=true;rejectReady(new Error('Private seal test child did not become ready.'));child.kill();
 },startupTimeoutMs);
 child.stdout.resume();child.stderr.on('data',data=>{stderr=(stderr+String(data)).slice(-65536);});
 child.on('message',message=>{
  if(message?.ready===true&&!isReady&&!closed&&!stopping){
   isReady=true;clearTimeout(startupTimer);serviceTimer=setTimeout(()=>{if(!closed)child.kill();},serviceTimeoutMs);
   child.send({config,request},error=>{if(error&&!closed)child.kill();});resolveReady();
  }else if(message&&message.ready!==true)result=message;
 });
 child.once('error',()=>{rejectReady(new Error('Private seal test child could not become ready.'));});
 child.once('exit',()=>{if(!isReady)rejectReady(new Error('Private seal test child exited before ready.'));});
 child.once('close',(code,signal)=>{
  closed=true;clearTimeout(startupTimer);clearTimeout(serviceTimer);
  resolveDone({code,signal,result,unhandled:/Unhandled 'error'|uncaughtException/.test(stderr)});
 });
 return {child,ready,done};
}
