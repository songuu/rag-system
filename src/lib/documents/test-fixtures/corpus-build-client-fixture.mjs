import { createDefaultKnowledgeBaseConfig,knowledgeConfigDigest,knowledgeIndexFingerprint } from '../../knowledge/config-schema.ts';
import {computeCorpusBuildDigests,summarizeCorpusBuildMembers,corpusBuildShardId} from '../corpus-build-protocol.ts';
export const scope={tenantId:'corpus-build-tenant',corpusId:'corpus-build-corpus'};
export const requestId='11111111-1111-4111-8111-111111111111';
export const token='22222222-2222-4222-8222-222222222222';
export const sha=letter=>'sha256:'+letter.repeat(64);
export function knowledge(){const config=createDefaultKnowledgeBaseConfig();config.embedding.revision=sha('a');return {scope:{...scope},source:'active',headVersion:'1',revision:'1',config,configDigest:knowledgeConfigDigest(config),indexFingerprint:knowledgeIndexFingerprint(config)};}
export function members(){return [{documentId:'doc-1',documentGeneration:'1',headRevision:'2',assetId:'33333333-3333-4333-8333-333333333333',assetRevision:'12',contentVersion:sha('b'),manifestDigest:sha('c'),canonicalMetadataDigest:sha('d'),chunkCount:1,shardId:corpusBuildShardId('doc-1'),sourceBytes:'42',metadataBytes:'64',preparedPayloadBytes:'8192',manifestBytes:'512'}];}
export function receipt(extra={}){const k=knowledge();const base={profile:'corpus-build-foundation/v1',requestId,...scope,state:'pending',layoutMode:'document',activeRootId:null,providerDispatchAllowed:false,physicalDeletionAuthorized:false,configHeadVersion:k.headVersion,configRevision:k.revision,configDigest:k.configDigest,indexFingerprint:k.indexFingerprint,embedding:{...k.config.embedding},hashProfile:'sha256-docid/v1',shardCount:8,...summarizeCorpusBuildMembers(members()),fence:'0',leaseExpiresAt:null};return {...base,...computeCorpusBuildDigests(base),...extra};}
export function leased(extra={}){const r=receipt({state:'building',fence:'1',leaseExpiresAt:'2026-11-11T02:00:00.000Z',...extra});return {receipt:r,lease:{token,fence:r.fence,expiresAt:r.leaseExpiresAt}};}
