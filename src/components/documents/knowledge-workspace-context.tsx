'use client';
import {createContext,useContext,useLayoutEffect,useRef} from 'react';
import type {KnowledgeWorkspaceSelection} from '../../lib/security/knowledge-workspace-client';
import type {PublicationStorage} from './publication-storage';

export interface KnowledgeWorkspaceRuntime {
  selection:KnowledgeWorkspaceSelection;
  fetcher:typeof fetch;
  storage:PublicationStorage;
  storageEventMatches:(key:string|null)=>boolean;
  allowInitialFilters:boolean;
  href:(path:string)=>string;
  setNavigationBlocker:(owner:symbol,blocked:boolean)=>void;
  isNavigationBlocked:()=>boolean;
}
export const KnowledgeWorkspaceContext=createContext<KnowledgeWorkspaceRuntime|null>(null);
export const useKnowledgeWorkspace=()=>useContext(KnowledgeWorkspaceContext);

export function useKnowledgeNavigationBlocker(blocked:boolean){
  const workspace=useKnowledgeWorkspace(),owner=useRef(Symbol('workspace editor'));
  const update=workspace?.setNavigationBlocker;
  useLayoutEffect(()=>{
    update?.(owner.current,blocked);
    const selected=owner.current;
    return()=>update?.(selected,false);
  },[blocked,update]);
}

export function knowledgeWorkspaceHref(path:string,selection:KnowledgeWorkspaceSelection):string{
  const url=new URL(path,'https://workspace.invalid');
  if(url.origin!=='https://workspace.invalid'||!['/documents','/document-search'].includes(url.pathname))throw new Error('无效的知识库工作区链接。');
  if(selection.tenantId&&selection.corpusId){url.searchParams.set('workspaceId',selection.tenantId);url.searchParams.set('corpusId',selection.corpusId);}
  return url.pathname+url.search+url.hash;
}
