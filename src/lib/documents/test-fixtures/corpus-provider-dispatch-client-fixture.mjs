import {createHash} from 'node:crypto';
import * as f from './corpus-shard-intents-client-fixture.mjs';
import {canonicalJson} from '../../rag/eval/canonical-json.ts';
import {createPublicationChunk} from '../milvus-publication-generation.ts';
import {corpusProviderOwnerMarker,corpusProviderBeginBody} from '../corpus-provider-dispatch.ts';
import {consumeCorpusProviderPermit} from '../corpus-provider-dispatch-runtime.ts';
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');

/** Trusted in-process test ports only. Production uses a physical PG owner. */
export function dispatchFixture({count=3,provider='milvus',wirePerRow=10000}={}){
 const member={...f.members()[0],chunkCount:count,preparedPayloadBytes:String(Math.max(8192,count*8192))},plan=f.plan({},[member]),shardId=member.shardId,slot=plan.shards[shardId][provider];
 const binding={requestId:plan.requestId,...f.scope,buildFence:plan.buildFence,attemptId:plan.attemptId,shardId,provider,operationId:slot.operationId,physicalGeneration:plan.shards[shardId].physicalGeneration,
  planDigest:plan.planDigest,snapshotDigest:plan.snapshotDigest,indexFingerprint:plan.indexFingerprint,reservedName:slot.reservedName,backendId:f.id(90),backendIdentity:'fixture-backend',resourceId:null};
 let operation={profile:'corpus-provider-operation/v1',...binding,ownerMarker:corpusProviderOwnerMarker(binding),publisherPinId:null,state:'open',expectedRowCount:count,acknowledgedRows:0,lastSequence:0,lastAcknowledgedSequence:0,lastPosition:null,observationCount:0,latestObservation:null,sealed:false,rootActivationAllowed:false,physicalDeletionAuthorized:false};
 const steps=[],rpc=[],checks=[],events=[],control=new AbortController();let closed=0,ownerLost=false;
 const bytes=Buffer.alloc(768*4);bytes.writeFloatLE(0.5,0);const metadataJson=canonicalJson({private:'NEVER_INDEX'});
 const rows=Array.from({length:count},(_,chunkIndex)=>{const content='Evidence '+chunkIndex,descriptorJson=canonicalJson({chunkIndex,trustLevel:'reviewed',source:'a.pdf',page:1,
   contentDigest:sha(content),embeddingDigest:sha(bytes),metadataDigest:sha(metadataJson)});
  return {member,source:{originalName:'a.pdf',sourceKind:'pdf',documentMetadata:{}},sourceCreatedAt:'2026-11-11T00:00:00.000Z',payload:{chunkIndex,content,embeddingBase64:bytes.toString('base64'),metadataJson,descriptorJson},sourceDescriptorDigest:sha(descriptorJson),
   logicalChunkId:createPublicationChunk({...f.scope,enforceIsolation:true,allowedTrustLevels:['reviewed']},{documentId:member.documentId,generation:1,documentVersion:member.contentVersion,trustLevel:'reviewed',chunkIndex,content,embedding:[0.5,...Array(767).fill(0)]},768).id};});
 const response=(step=null,issued=false)=>structuredClone({profile:'corpus-provider-dispatch/v1',operation,step,issued});
 const store={
  async open(){events.push('open');return response();},
  async begin({command}){events.push('begin:'+command.kind);const body=corpusProviderBeginBody(command),step={profile:'corpus-provider-step/v1',operationId:operation.operationId,...body,state:'started',resourceId:null,acknowledgementDigest:null};steps.push(step);operation={...operation,lastSequence:body.sequence};return response(step,true);},
  async check({sequence,commandDigest}){checks.push(sequence);events.push('check');const step=steps.find(x=>x.sequence===sequence);if(!step||step.commandDigest!==commandDigest)throw new Error('Changed command');return response(step);},
  async acknowledge({sequence,resourceId,acknowledgementDigest}){events.push('ack');const step=steps.find(x=>x.sequence===sequence);Object.assign(step,{state:'acknowledged',resourceId,acknowledgementDigest});
   operation={...operation,resourceId,publisherPinId:f.id(91),lastAcknowledgedSequence:sequence,acknowledgedRows:operation.acknowledgedRows+step.rowCount,lastPosition:step.last??operation.lastPosition};
   if(step.kind===(provider==='milvus'?'load':'write_block')&&operation.state!=='unknown')operation.state='completed';return response(step);},
  async unknown({sequence}){events.push('unknown');operation={...operation,state:'unknown'};const step=steps.find(x=>x.sequence===sequence);if(step&&step.state!=='acknowledged')step.state='unknown';return response(step??null);},
  async read({afterSequence=0,limit=50}){return structuredClone({profile:'corpus-provider-dispatch-page/v1',operation,steps:steps.filter(x=>x.sequence>afterSequence).slice(0,limit),nextAfterSequence:afterSequence+limit<steps.length?afterSequence+limit:null});},
  async observe(input){events.push('observe');operation={...operation,observationCount:operation.observationCount+1,latestObservation:{sequence:input.sequence,commandDigest:input.commandDigest,resourceId:input.resourceId,observation:input.observation,observationDigest:input.observationDigest}};return response();},
 };
 const owner={get signal(){return control.signal;},async bindOperation(){events.push('owner-bind');},async assertOwner(){events.push('owner-check');if(ownerLost||control.signal.aborted)throw new Error('Owner lost');},
  async execute(work){const value=await work(control.signal);await this.assertOwner();return value;},async close(){closed++;}};
 const port={provider,backend:{backendId:binding.backendId,backendIdentity:binding.backendIdentity},measure(command){return 200+wirePerRow*command.rows.length;},
  async execute(permit,command){await consumeCorpusProviderPermit(permit,command);events.push('rpc:'+command.kind);rpc.push(command);return {resourceId:provider==='milvus'?'12345':'local-test-index-uuid',acknowledgementDigest:sha(command.commandDigest)};},
  async observe(){return {resourceId:provider==='milvus'?'12345':'local-test-index-uuid',observation:'matching',observationDigest:sha('observed')};}};
 const buildStore={async readShardIntents(){return plan;},async readMembers(){return{items:[member],nextAfter:null};},async readPreparedFeed({limit=64,cursor}){const start=cursor?Number(cursor.slice(4)):0,items=rows.slice(start,start+limit);return {profile:'corpus-prepared-feed/v1',plan,embedding:f.knowledge().config.embedding,shardId,rows:items,nextCursor:start+items.length<rows.length?'row:'+(start+items.length):null};}};
 return{request:{scope:{...f.scope},requestId:f.requestId,token:f.token,fence:'1',shardId,ownerToken:f.id(99)},owner,store,buildStore,port,plan,rows,steps,rpc,checks,events,control,
  get operation(){return operation;},get closed(){return closed;},loseOwner(){ownerLost=true;},response};
}
