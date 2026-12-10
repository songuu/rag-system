import {CORPUS_FILTERED_READER_FUNCTIONS} from './corpus-prefilter-protocol-sql.mjs';
export const CORPUS_QUERY_RESOURCE_FUNCTIONS=Object.freeze(['rag_read_corpus_query_resource_proofs(uuid,uuid,text,text)']);
export const CORPUS_QUERY_READER_FUNCTIONS=Object.freeze([...CORPUS_FILTERED_READER_FUNCTIONS,...CORPUS_QUERY_RESOURCE_FUNCTIONS]);
