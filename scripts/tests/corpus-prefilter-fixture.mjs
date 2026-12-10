import {randomBytes} from 'node:crypto';
import pg from 'pg';
import * as migration from '../migrate-postgres.mjs';
import {withCorpusCandidateFixture,createCorpusCandidateContext} from './corpus-candidate-fixture.mjs';

export const CORPUS_PREFILTER_FUNCTION='rag_read_corpus_candidate_filter_documents(uuid,uuid,text,text)';

/** Independent six-port test LOGIN. Metadata seals remain synthetic. */
export async function createCorpusPrefilterContext(input){
 const ctx=input.candidateReader?input:await createCorpusCandidateContext(input);
 const suffix=randomBytes(6).toString('hex'),filteredRole='filtered_reader_'+suffix,password=randomBytes(32).toString('hex');
 await ctx.db.query(`create role "${filteredRole}" login password '${password}' nosuperuser nocreatedb nocreaterole noinherit`);
 await migration.grantCorpusFilteredReaderRole(ctx.db,filteredRole);
 const filteredOptions={...ctx.options,user:filteredRole,password},filteredReader=new pg.Client(filteredOptions),peerFilteredReader=new pg.Client(filteredOptions);
 for(const client of [filteredReader,peerFilteredReader]){ctx.addClient(client);await client.connect();}
 const readFilterDocuments=({pinId,secret},client=filteredReader)=>(client.query('select public.rag_read_corpus_candidate_filter_documents($1,$2,$3,$4) result',[pinId,secret,ctx.scope.tenantId,ctx.scope.corpusId])).then(r=>r.rows[0].result);
 ctx.report.profile='t08-corpus-prefilter-pg/v1';ctx.report.providerCalls=0;ctx.report.syntheticCoordinatorEvidence=true;
 return {...ctx,filteredRole,filteredOptions,filteredReader,peerFilteredReader,readFilterDocuments};
}
export function withCorpusPrefilterFixture(run,options={chunks:1}){
 return withCorpusCandidateFixture(async ctx=>run(await createCorpusPrefilterContext(ctx)),options);
}
