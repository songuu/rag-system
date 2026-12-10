import {CORPUS_CANDIDATE_READER_FUNCTIONS} from './corpus-candidate-protocol-sql.mjs';
export const CORPUS_CANDIDATE_FILTER_FUNCTIONS=Object.freeze([
 'rag_read_corpus_candidate_filter_documents(uuid,uuid,text,text)',
]);
// The old candidate role remains a closed five-entry profile.
export const CORPUS_FILTERED_READER_FUNCTIONS=Object.freeze([...CORPUS_CANDIDATE_READER_FUNCTIONS,...CORPUS_CANDIDATE_FILTER_FUNCTIONS]);
