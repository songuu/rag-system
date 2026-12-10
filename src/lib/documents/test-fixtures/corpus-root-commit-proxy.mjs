import net from 'node:net';

/** Test-only transparent relay: discard one root receipt only after the real
 * PostgreSQL connection reports its implicit transaction has committed. */
export async function createCorpusRootCommitProxy({host,port}){
 const sockets=new Set();let intercepted=0;
 const server=net.createServer(client=>{
  const upstream=net.connect({host,port});client.setNoDelay(true);upstream.setNoDelay(true);sockets.add(client);sockets.add(upstream);
  let front=Buffer.alloc(0),back=Buffer.alloc(0),startup=true,rootCommit=false,drop=false,committed=false,held=[];
  const stop=()=>{client.destroy();upstream.destroy();sockets.delete(client);sockets.delete(upstream);};
  client.on('error',stop);upstream.on('error',stop);client.on('close',stop);upstream.on('close',stop);
  client.on('data',chunk=>{
   upstream.write(chunk);front=Buffer.concat([front,chunk]);
   if(startup){if(front.length<4||front.length<front.readUInt32BE(0))return;front=front.subarray(front.readUInt32BE(0));startup=false;}
   while(front.length>=5&&front.length>=front.readUInt32BE(1)+1){
    const frame=front.subarray(0,front.readUInt32BE(1)+1);front=front.subarray(frame.length);
    if(frame[0]===80){const at=frame.indexOf(0,5)+1,end=frame.indexOf(0,at);rootCommit=frame.subarray(at,end).toString().includes('public.rag_commit_corpus_publication(');}
    if(frame[0]===66&&rootCommit)drop=true;
   }
  });
  upstream.on('data',chunk=>{
   back=Buffer.concat([back,chunk]);while(back.length>=5&&back.length>=back.readUInt32BE(1)+1){
    const frame=back.subarray(0,back.readUInt32BE(1)+1);back=back.subarray(frame.length);
    if(!drop){client.write(frame);continue;}held.push(frame);
    if(frame[0]===68){const count=frame.readUInt16BE(5),size=frame.readInt32BE(7);if(count===1&&size>=0){try{const dto=JSON.parse(frame.subarray(11,11+size).toString());committed=dto.profile==='corpus-publication-operation/v1'&&dto.state==='committed'&&dto.root?.profile==='corpus-publication-root/v1';}catch{}}}
    if(frame[0]===90){
     if(committed&&frame[5]===73){intercepted++;stop();return;}
     for(const pending of held)client.write(pending);held=[];drop=false;committed=false;
    }
   }
  });
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 return {port:server.address().port,get intercepted(){return intercepted;},async close(){for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));}};
}
