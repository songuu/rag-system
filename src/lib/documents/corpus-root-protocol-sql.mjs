export const CORPUS_ROOT_PUBLISHER_FUNCTIONS=Object.freeze([
 'rag_read_corpus_publication_head(text,text,jsonb)',
 'rag_prepare_corpus_publication(uuid,uuid,text,text,uuid,bigint,jsonb)',
 'rag_commit_corpus_publication(uuid,text,text,uuid,bigint,text)',
 'rag_read_corpus_publication(uuid,text,text)',
]);
export const CORPUS_SHARED_READER_FUNCTIONS=Object.freeze([
 'rag_read_corpus_root_view(text,text,jsonb,text[])',
 'rag_acquire_corpus_reader_pin(uuid,uuid,text,text,jsonb,text[],jsonb)',
 'rag_read_corpus_reader_pin(uuid,uuid,text,text,boolean)',
 'rag_finish_corpus_reader_pin(uuid,uuid,text,text,boolean)',
]);
export const CORPUS_ROOT_PRIVATE_TABLES=Object.freeze([
 'corpus_publication_heads','corpus_publication_operations','corpus_publication_roots',
 'corpus_publication_root_members','corpus_publication_root_shards','corpus_publication_reader_pins',
]);
export const CORPUS_ROOT_PRIVATE_HELPERS=Object.freeze([
 'rag_assert_corpus_root_actor(jsonb,text,text,boolean,text[])',
 'rag_corpus_root_head_receipt(public.corpus_publication_heads,text)',
 'rag_corpus_root_operation_receipt(public.corpus_publication_operations)',
 'rag_corpus_root_resource_vector(uuid)',
 'rag_corpus_root_binding_digest(uuid)',
 'rag_corpus_root_intent_digest(uuid)',
 'rag_corpus_root_view_receipt(public.corpus_publication_roots,public.corpus_publication_heads,jsonb,text[],text)',
 'rag_assert_corpus_root_sources(uuid,text,text,boolean)',
 'rag_assert_corpus_root_resources(uuid,boolean)',
 'rag_corpus_reader_pin_receipt(public.corpus_publication_reader_pins)',
 'rag_keep_corpus_root_head()',
 'rag_keep_corpus_root_operation()',
 'rag_keep_corpus_root_identity()',
 'rag_keep_corpus_root_reader_pin()',
 'rag_bump_corpus_root_visibility()',
 'rag_register_publication_resource_root_before_corpus_root_guard(uuid,text,text,text,text,bigint,text,jsonb,boolean)',
 'rag_retire_publication_resource_root_before_corpus_root_guard(uuid,text)',
 'rag_set_publication_root_retention_before_corpus_root_guard(uuid,timestamptz,text)',
 'rag_release_publication_resource_root_before_corpus_root_guard(uuid,text)',
 'rag_finish_publication_resource_pin_before_corpus_root_guard(uuid,text,text,text,boolean)',
]);
