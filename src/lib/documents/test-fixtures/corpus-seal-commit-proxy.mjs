import net from 'node:net';

/** Transparent local PG test relay. It drops only a final, already committed
 * trusted seal response; it never changes a query, credential, DTO or RPC. */
export async function createCorpusSealCommitProxy({host,port,dropCommitAck=true}){
 const sockets=new Set();let intercepted=0,preparedFeedQueries=0;
 const server=net.createServer(client=>{
  const upstream=net.connect({host,port});client.setNoDelay(true);upstream.setNoDelay(true);sockets.add(client);sockets.add(upstream);
  let front=Buffer.alloc(0),back=Buffer.alloc(0),startup=true,trusted=false,drop=false,committed=false,held=[];
  const stop=()=>{client.destroy();upstream.destroy();sockets.delete(client);sockets.delete(upstream);};
  client.on('error',stop);upstream.on('error',stop);client.on('close',stop);upstream.on('close',stop);
  client.on('data',chunk=>{
   upstream.write(chunk);front=Buffer.concat([front,chunk]);
   if(startup){if(front.length<4||front.length<front.readUInt32BE(0))return;front=front.subarray(front.readUInt32BE(0));startup=false;}
   while(front.length>=5&&front.length>=front.readUInt32BE(1)+1){const frame=front.subarray(0,front.readUInt32BE(1)+1);front=front.subarray(frame.length);
    if(frame[0]===80){let at=frame.indexOf(0,5)+1;const end=frame.indexOf(0,at),query=frame.subarray(at,end).toString();trusted=query.includes('public.rag_corpus_trusted_seal(');if(query.includes('public.rag_read_corpus_prepared_feed('))preparedFeedQueries++;}
    if(frame[0]===66&&trusted){let at=frame.indexOf(0,5)+1;at=frame.indexOf(0,at)+1;const formats=frame.readUInt16BE(at);at+=2+formats*2;const count=frame.readUInt16BE(at);at+=2;
     const params=[];for(let n=0;n<count;n++){const size=frame.readInt32BE(at);at+=4;params.push(size<0?null:frame.subarray(at,at+size).toString());if(size>0)at+=size;}
     if(dropCommitAck&&count===9&&params[7]==='seal')drop=true;
    }
   }
  });
  upstream.on('data',chunk=>{
   back=Buffer.concat([back,chunk]);while(back.length>=5&&back.length>=back.readUInt32BE(1)+1){const frame=back.subarray(0,back.readUInt32BE(1)+1);back=back.subarray(frame.length);
    if(!drop){client.write(frame);continue;}held.push(frame);
    if(frame[0]===68){const count=frame.readUInt16BE(5),size=frame.readInt32BE(7);if(count===1&&size>=0){try{const dto=JSON.parse(frame.subarray(11,11+size).toString());committed=dto.profile==='corpus-trusted-seal-action/v1'&&dto.attempt?.state==='sealed';}catch{}}}
    if(frame[0]===90){if(committed){intercepted++;stop();return;}for(const pending of held)client.write(pending);held=[];drop=false;}
   }
  });
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 return {port:server.address().port,get intercepted(){return intercepted;},get preparedFeedQueries(){return preparedFeedQueries;},async close(){for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));}};
}
