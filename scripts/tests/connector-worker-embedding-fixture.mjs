import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {listenOnSafeLoopbackPort} from './safe-loopback-port.mjs';

/** Protocol oracle only: deterministic vectors, no model process or remote IO. */
export async function createConnectorWorkerEmbeddingFixture(){
 const digest='b'.repeat(64),model='rag-publication-'+digest+':latest',runtimeVersion='0.13.0';
 const revision='sha256:'+createHash('sha256').update(JSON.stringify({schema:'ollama-publication/v1',digest,runtimeVersion,numCtx:8192,truncate:false})).digest('hex');
 const counts={tags:0,version:0,embed:0,unexpected:0};
 const state={mode:'normal',afterEmbed:undefined};
 const server=createServer(async(req,res)=>{
  const json=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  try{
   if(req.method==='GET'&&req.url==='/api/tags'){counts.tags++;const current=state.mode==='identity-changed'?'d'.repeat(64):digest;return json(200,{models:[{name:'nomic-embed-text:latest',digest:current},{name:model,digest:current}]});}
   if(req.method==='GET'&&req.url==='/api/version'){counts.version++;return json(200,{version:runtimeVersion});}
   if(req.method!=='POST'||req.url!=='/api/embed'){counts.unexpected++;req.resume();return json(404,{error:'Fixture route unavailable'});}
   let size=0;const chunks=[];
   for await(const chunk of req){size+=chunk.length;if(size>128*1024)return json(413,{error:'Fixture input limit'});chunks.push(chunk);}
   let body;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return json(400,{error:'Fixture input invalid'});}
   if(body.model!==model||body.truncate!==false||body.options?.num_ctx!==8192||!Array.isArray(body.input)||body.input.length<1||body.input.length>16||body.input.some(text=>typeof text!=='string'||!text))return json(400,{error:'Fixture input invalid'});
   counts.embed++;await state.afterEmbed?.();
   if(state.mode==='provider-error')return json(503,{error:'Synthetic provider unavailable'});
   return json(200,{model,embeddings:body.input.map(()=>Array(state.mode==='dimension-mismatch'?767:768).fill(0.125))});
  }catch{if(!res.headersSent)json(500,{error:'Fixture operation failed'});else res.destroy();}
 });
 const port=await listenOnSafeLoopbackPort(server);
 return {baseUrl:'http://127.0.0.1:'+port,embedding:Object.freeze({model,revision,dimension:768}),
  get mode(){return state.mode;},set mode(value){if(!['normal','identity-changed','dimension-mismatch','provider-error'].includes(value))throw Error('Unknown fixture mode');state.mode=value;},
  set afterEmbed(value){if(value!==undefined&&typeof value!=='function')throw Error('Invalid fixture hook');state.afterEmbed=value;},
  counts:()=>({...counts}),async close(){server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}};
}
