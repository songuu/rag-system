// A separate private reader profile: never extend the four-entry root reader.
export const CORPUS_CANDIDATE_READER_FUNCTIONS=Object.freeze([
 'rag_read_corpus_candidate_view(text,text,jsonb,text[])',
 'rag_acquire_corpus_candidate_reader_pin(uuid,uuid,text,text,jsonb,text[],jsonb)',
 'rag_read_corpus_candidate_reader_pin(uuid,uuid,text,text,boolean)',
 'rag_finish_corpus_candidate_reader_pin(uuid,uuid,text,text,boolean)',
 'rag_read_corpus_candidate_chunks(uuid,uuid,text,text,jsonb)',
]);
export const CORPUS_CANDIDATE_PRIVATE_TABLES=Object.freeze(['corpus_candidate_reader_pins']);
export const CORPUS_CANDIDATE_PRIVATE_HELPERS=Object.freeze([
 'rag_assert_corpus_candidate_snapshot(uuid,text,text)',
 'rag_corpus_candidate_view(text,text,jsonb,text[])',
 'rag_corpus_candidate_reader_pin_receipt(public.corpus_candidate_reader_pins)',
 'rag_keep_corpus_candidate_reader_pin()',
]);
