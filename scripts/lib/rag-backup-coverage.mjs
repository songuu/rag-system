// v1 archives contain document publication pairs only. Empty shared schemas and
// preparation-only plans are compatible; durable external side effects are not.
const SHARED_EFFECT_TABLES=Object.freeze(['corpus_provider_operations','corpus_trusted_seal_attempts',
  'corpus_provider_trusted_seals','corpus_trusted_seal_events','corpus_publication_operations',
  'corpus_publication_roots','corpus_backup_pins']);
const unsupported='RAG document backup v1 cannot cover shared corpus state; root-aware backup v2 is required.';

export function assertDocumentBackupInventory(inventory){
  if(inventory.some(entry=>SHARED_EFFECT_TABLES.includes(entry.tableName.replace(/^public\./,''))&&entry.count>0))throw new Error(unsupported);
}

export async function assertDocumentBackupCoverage(pgClient){
  // Older document-only schemas need not contain any of these tables. Resolve
  // names inside the same fixed snapshot, never by catching permission errors.
  await pgClient.query(`/* rag_backup_document_coverage */
do $rag_document_coverage$
declare name text;present boolean;
begin
 foreach name in array array[${SHARED_EFFECT_TABLES.map(name=>"'"+name+"'").join(',')}] loop
  if pg_catalog.to_regclass(pg_catalog.format('public.%I',name)) is not null then
   execute pg_catalog.format('select exists(select 1 from public.%I)',name) into present;
   if present then raise exception '${unsupported}' using errcode='0A000';end if;
  end if;
 end loop;
 if pg_catalog.to_regclass('public.publication_resource_roots') is not null then
  execute 'select exists(select 1 from public.publication_resource_roots where root_kind=''corpus'')' into present;
  if present then raise exception '${unsupported}' using errcode='0A000';end if;
 end if;
end $rag_document_coverage$;`);
}
