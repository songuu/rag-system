import {createHash,randomUUID} from 'node:crypto';

/** SQL-only summaries and synthetic seals for catalog pagination contracts.
 * No provider resources exist; this is not trusted publisher or quality evidence. */
export async function seedPublishedCatalogFixtures(client,{scope,count=1000,start=1,trustLevel='external'}={}) {
  if(!scope||!['tenantId','corpusId'].every(key=>typeof scope[key]==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(scope[key]))
    ||!Number.isSafeInteger(count)||count<1||count>1000||!Number.isSafeInteger(start)||start<1||start+count>1000000000
    ||!['trusted','reviewed','external','quarantined'].includes(trustLevel))throw new Error('Invalid isolated catalog SQL fixture.');
  const prefix=createHash('sha256').update(JSON.stringify([scope.tenantId,scope.corpusId])).digest('hex');
  const digest='sha256:'+'a'.repeat(64),diagnostic='sha256:'+'b'.repeat(64);
  const fixtures=Array.from({length:count},(_,index)=>{
    const n=start+index,identity=JSON.stringify([scope.tenantId,scope.corpusId,n]),hash=createHash('sha256').update(identity).digest('hex');
    return {id:prefix.slice(0,8)+'-'+prefix.slice(8,12)+'-4'+prefix.slice(13,16)+'-8'+prefix.slice(17,20)+'-'+String(n).padStart(12,'0'),
      document_id:'catalog-document-'+n,source_hash:'sha256:'+hash,physical_collection:'rag_publication_'+hash.slice(0,32),
      collection_id:(BigInt('0x'+hash.slice(0,15))+BigInt('1000000000000000000')).toString(),
      index_name:'codex-generation-seal-'+hash.slice(0,32),index_uuid:'catalog_'+hash.slice(0,24),operation_id:randomUUID(),marker:hash,
      original_name:'Catalog document '+n+'.txt',trust_level:trustLevel};
  });
  const fixtureJson=JSON.stringify(fixtures),recordset=`jsonb_to_recordset($1::jsonb) as f(id uuid,document_id text,source_hash text,physical_collection text,collection_id text,index_name text,index_uuid text,operation_id uuid,marker text,original_name text,trust_level text)`;
  await client.query('begin');
  try {
    await client.query('insert into public.tenants(id,name) values($1,$1) on conflict(id) do nothing',[scope.tenantId]);
    await client.query("insert into public.corpora(tenant_id,id,name,source_kind) values($1,$2,$2,'integration') on conflict(tenant_id,id) do nothing",[scope.tenantId,scope.corpusId]);
    await client.query(`insert into public.document_publication_heads(tenant_id,corpus_id,document_id,generation,revision) select $2,$3,f.document_id,1,1 from ${recordset}`,[fixtureJson,scope.tenantId,scope.corpusId]);
    await client.query(`insert into public.document_publication_collection_reservations(physical_collection) select f.physical_collection from ${recordset}`,[fixtureJson]);
    await client.query(`insert into public.document_publication_attempts(tenant_id,corpus_id,document_id,generation,idempotency_key,content_version,manifest_digest,physical_collection,required_providers,status,expected_revision)
      select $2,$3,f.document_id,1,f.document_id,f.source_hash,$4,f.physical_collection,array['milvus','elasticsearch'],'published',1 from ${recordset}`,[fixtureJson,scope.tenantId,scope.corpusId,digest]);
    await client.query(`insert into public.elasticsearch_publication_operations(operation_id,tenant_id,corpus_id,document_id,generation,revision,manifest_digest,physical_collection,content_version,index_name,owner_marker,state,index_uuid)
      select f.operation_id,$2,$3,f.document_id,1,1,$4,f.physical_collection,f.source_hash,f.index_name,f.marker,'bound',f.index_uuid from ${recordset}`,[fixtureJson,scope.tenantId,scope.corpusId,digest]);
    await client.query(`insert into public.document_publication_provider_seals(tenant_id,corpus_id,document_id,generation,provider,manifest_digest,resource_name,resource_id,verification_profile,configuration_digest,evidence_digest,provider_manifest_json,provider_manifest_digest)
      select $2,$3,f.document_id,1,p.provider,$4,case when p.provider='milvus' then f.physical_collection else f.index_name end,
        case when p.provider='milvus' then f.collection_id else f.index_uuid end,
        case when p.provider='milvus' then 'milvus-exclusive-strong-v1' else 'elasticsearch-write-block-pit-v1' end,$5,$5,'[]',$5
      from ${recordset} cross join (values('milvus'),('elasticsearch')) p(provider)`,[fixtureJson,scope.tenantId,scope.corpusId,digest,diagnostic]);
    await client.query(`insert into public.document_assets(id,tenant_id,corpus_id,external_document_id,original_name,content_type,byte_size,source_hash,metadata)
      select f.id,$2,$3,f.document_id,f.original_name,'text/plain',40,f.source_hash,
        jsonb_build_object('source_kind','text','persistence_status','ready','retrieval_enabled',true,'lifecycle','active','chunks',3,
          'document',jsonb_build_object('documentVersion',f.source_hash,'trustLevel',f.trust_level)) from ${recordset}`,[fixtureJson,scope.tenantId,scope.corpusId]);
    await client.query(`update public.document_publication_heads h set active_generation=1,revision=2 from ${recordset} where (h.tenant_id,h.corpus_id,h.document_id)=($2,$3,f.document_id)`,[fixtureJson,scope.tenantId,scope.corpusId]);
    await client.query('commit');
  } catch(error){await client.query('rollback').catch(()=>{});throw error;}
  return fixtures.map(row=>({id:row.id,documentId:row.document_id,sourceHash:row.source_hash,physicalCollection:row.physical_collection,indexName:row.index_name,indexUuid:row.index_uuid}));
}
