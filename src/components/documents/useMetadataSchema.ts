'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {ragAuthFetch} from '@/lib/security/auth-client';
import {parseMetadataSchema,type MetadataSchema} from '@/lib/documents/metadata-form-contract';
import {useKnowledgeWorkspace} from './knowledge-workspace-context';

async function readSchema(fetcher:typeof fetch,signal:AbortSignal){
  const response=await fetcher('/rag-api/documents/metadata-schema',{signal,cache:'no-store'});
  if(!response.ok)throw new Error('元数据字段读取失败，请刷新后重试。');
  return parseMetadataSchema(await response.json());
}
export function useMetadataSchema(){
  const workspace=useKnowledgeWorkspace(),fetcher=workspace?.fetcher??ragAuthFetch;
  const tenantId=workspace?.selection.tenantId,corpusId=workspace?.selection.corpusId;
  const [schema,setSchema]=useState<MetadataSchema|null>(null),[error,setError]=useState('');
  const controller=useRef<AbortController|null>(null);
  const load=useCallback(()=>{
    controller.current?.abort();const current=new AbortController();controller.current=current;
    return readSchema(fetcher,current.signal).then(parsed=>{
      if(current.signal.aborted||controller.current!==current)return;
      if(parsed.enabled&&tenantId&&corpusId&&(parsed.scope.tenantId!==tenantId||parsed.scope.corpusId!==corpusId))throw new Error('元数据字段与当前知识库不一致，请重新读取授权。');
      setSchema(parsed);
    }).catch(error=>{if(!current.signal.aborted&&controller.current===current){setSchema(null);setError(error instanceof Error?error.message:'元数据字段读取失败。');}});
  },[fetcher,tenantId,corpusId]);
  const reload=useCallback(()=>{setSchema(null);setError('');return load();},[load]);
  useEffect(()=>{void load();return()=>controller.current?.abort();},[load]);
  return {schema,error,reload};
}
