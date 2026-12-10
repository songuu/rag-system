import {createHash} from 'node:crypto';
import {canonicalJson} from '../rag/eval/canonical-json';
import {captureConfluenceObservation} from './confluence-connector';
import {captureWebDavObservation} from './webdav-connector';
import {captureS3Observation} from './s3-connector';

type Code='CONNECTOR_IDENTITY_INVALID'|'CONNECTOR_IDENTITY_LIMIT';
export class ConnectorIdentityError extends Error {
  readonly code:Code;
  constructor(code:Code){super('Connector identity planning failed: '+code);this.name='ConnectorIdentityError';this.code=code;}
}
const fail=(code:Code):never=>{throw new ConnectorIdentityError(code);};
const hash=(value:unknown)=>'sha256:'+createHash('sha256').update(canonicalJson(value)).digest('hex');

function capture(input:unknown){
  try{
    // Reject executable properties and own a bounded JSON value before any
    // provider-specific reflection. The existing parsers own normalized fields.
    const value=JSON.parse(canonicalJson(input));
    switch(value?.schemaVersion){
      case 'confluence-observation/v1':return captureConfluenceObservation(value);
      case 'webdav-observation/v1':return captureWebDavObservation(value);
      case 's3-observation/v1':return captureS3Observation(value);
      default:return fail('CONNECTOR_IDENTITY_INVALID');
    }
  }catch{return fail('CONNECTOR_IDENTITY_INVALID');}
}

/** Logical source identities only. These are not T05 upload IDs or persisted mappings. */
export function createConnectorDocumentIdentities(input:unknown){
  const observation=capture(input),source=observation.source;
  const scope=Object.freeze({...source.scope}),common={scope,connectorId:source.connectorId,origin:source.origin};
  let provider:'confluence'|'webdav'|'s3',namespace:object,rows:Array<{sourceKey:string;metadata:unknown}>,ignoredContainers:string[],ignoredRootMarker:string|null=null;
  if(observation.schemaVersion==='confluence-observation/v1'){
    provider='confluence';namespace={...common,spaceId:observation.source.spaceId};
    rows=observation.pages.map(page=>({sourceKey:page.pageId,metadata:page}));ignoredContainers=[];
  }else if(observation.schemaVersion==='webdav-observation/v1'){
    provider='webdav';namespace={...common,collectionPath:observation.source.collectionPath};
    rows=observation.entries.filter(entry=>entry.kind==='file').map(entry=>({sourceKey:entry.href,metadata:entry}));
    ignoredContainers=observation.entries.filter(entry=>entry.kind==='collection').map(entry=>entry.href);
  }else{
    const s=observation.source;provider='s3';namespace={...common,bucket:s.bucket,region:s.region,prefix:s.prefix,expectedBucketOwner:s.expectedBucketOwner};
    rows=observation.entries.filter(entry=>entry.kind==='object').map(entry=>({sourceKey:entry.key,metadata:entry}));
    ignoredContainers=observation.entries.filter(entry=>entry.kind==='prefix').map(entry=>entry.key);ignoredRootMarker=observation.prefixMarker?.key??null;
  }
  // Permission/reader revisions are evidence, not document identity. Keeping
  // them out of the logical ID prevents credential rotation creating duplicates.
  const sourceIdentityDigest=hash(['connector-source-identity/v1',provider,namespace]);
  const documents=Object.freeze(rows.map(row=>Object.freeze({sourceKey:row.sourceKey,
    logicalDocumentId:'connector:'+hash(['connector-document-identity/v1',sourceIdentityDigest,row.sourceKey]).slice(7),
    observedMetadataDigest:hash(row.metadata)})));
  const base={schemaVersion:'connector-document-identities/v1' as const,identityPolicy:'scope-and-connector-location/v1' as const,
    status:'completed' as const,provider,scope,sourceIdentityDigest,observedSourceDigest:hash(source),observationDigest:observation.digest,
    documentCount:documents.length,documents,ignoredContainers:Object.freeze(ignoredContainers),ignoredRootMarker,
    mappingStatus:'unbound' as const,contentVerification:'not-read' as const,permissionMapping:'unverified' as const,
    persistenceVerified:false,knowledgeRevisionVerified:false,dispatchAllowed:false,queueDispatched:false,checkpointAdvanced:false,productionCapable:false};
  try{return Object.freeze({...base,manifestDigest:hash(base)});}catch{return fail('CONNECTOR_IDENTITY_LIMIT');}
}
