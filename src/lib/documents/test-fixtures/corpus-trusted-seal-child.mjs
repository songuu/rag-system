import {registerHooks} from 'node:module';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'&&s.startsWith('.')&&!s.endsWith('.ts'))return next(s+'.ts',c);throw e;}}});
const {TrustedCorpusSealService}=await import('../corpus-trusted-seal-service.ts');
// The parent passes credentials over its private IPC pipe, never argv/env/logs.
process.once('message',async({config,request})=>{
 const started=performance.now();
 try{await new TrustedCorpusSealService(config).buildAndSeal(request);process.send?.({unexpectedSeal:true,serviceElapsedMs:performance.now()-started});}
 catch(error){process.send?.({code:typeof error?.code==='string'?error.code:'unexpected-error',serviceElapsedMs:performance.now()-started});}
 finally{process.disconnect();}
});
process.send?.({ready:true});
