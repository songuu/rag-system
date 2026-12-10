export const CORPUS_BACKUP_FUNCTIONS=Object.freeze([
 'rag_acquire_corpus_backup_pin(uuid,uuid,text,text,jsonb)',
 'rag_read_corpus_backup_pin(uuid,uuid,text,text,boolean)',
 'rag_finish_corpus_backup_pin(uuid,uuid,text,text,boolean)',
]);
export const CORPUS_BACKUP_PRIVATE_TABLES=Object.freeze(['corpus_backup_pins']);
export const CORPUS_BACKUP_PRIVATE_HELPERS=Object.freeze([
 'rag_keep_corpus_backup_pin()',
 'rag_assert_corpus_backup_root(uuid)',
 'rag_corpus_backup_inventory_digest(uuid,text,text,jsonb,jsonb)',
 'rag_corpus_backup_inventory(uuid,text,text,uuid[])',
 'rag_corpus_backup_pin_receipt(public.corpus_backup_pins)',
 'rag_finish_publication_resource_pin_before_corpus_backup_guard(uuid,text,text,text,boolean)',
 'rag_reconcile_publication_resource_pin_before_corpus_backup_guard(uuid,text)',
]);
