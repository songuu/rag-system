'use client';

import Link from 'next/link';
import dynamic from 'next/dynamic';
import { ragAuthFetch } from '@/lib/security/auth-client';
import {
  ArrowUpRight,
  CheckCircle2,
  FilePlus2,
  FileText,
  Globe2,
  LoaderCircle,
  RefreshCw,
  Search,
  Trash2,
  Type,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react';
import styles from './KnowledgeWorkspace.module.css';
import {useMetadataSchema} from './useMetadataSchema';
import {DocumentMetadataFields,MetadataSchemaStatus} from './DocumentMetadataFields';
import IngestionTasksPanel from './IngestionTasksPanel';
import DocumentLifecyclePanel from './DocumentLifecyclePanel';

const KnowledgeSettingsPanels = dynamic(() => import('./KnowledgeSettingsPanels'), { ssr: false });
import {createLifecycleClient} from './lifecycle-client';
import type {LifecycleDocument} from './lifecycle-state';
import type {PublicationStorage} from './publication-storage';
import {createIngestionTaskClient,IngestionTaskReadSupersededError,type IngestionTaskSnapshot} from './ingestion-task-client';
import {useKnowledgeWorkspace,useKnowledgeNavigationBlocker} from './knowledge-workspace-context';
import {metadataDraftValues,type MetadataDraft} from '@/lib/documents/metadata-form-contract';
import type { PublicationCatalogDocument, PublicationCatalogSummary, PublicationCatalogPage } from '@/lib/documents/publication-catalog-contract';
import { catalogReadWithin, createCatalogRequestGate, parseCatalogResponse } from './catalog-client';
import { dismissPublicationRecord, isPublicationPending, loadPublicationRecords,
  savePublicationRecords, previewPublicationFile, submitPreviewedPublicationFile, submitStoredPublicationFile, validatePublicationFile, type PreviewedPublicationFile,
  PUBLICATION_ACCEPTED_FILES, PUBLICATION_PREVIEW_MAX_BYTES, PUBLICATION_RECORD_PREFIX, PUBLICATION_STORAGE_KEY, fetchDocumentWorkspace, parsePublicationRecords, type PublicationCapability, type PublicationRecord } from './publication-client';

type SourceTab = 'file' | 'url' | 'text';
type IndexStatus = 'ready' | 'pending' | 'failed' | 'disabled' | 'unknown' | 'stale';

type CatalogDocument = PublicationCatalogDocument;
interface CatalogTarget { cursors: (string | undefined)[]; index: number }
const firstCatalogTarget = (): CatalogTarget => ({ cursors: [undefined], index: 0 });

interface WorkspaceRuntime {
  milvus: 'ready' | 'unavailable' | 'checking' | 'published';
  elasticsearch: 'ready' | 'shadow' | 'disabled' | 'unavailable' | 'checking' | 'published';
  embeddingModel: string;
}

const API_ROOT = '/rag-api';
const ACCEPTED_FILES = '.txt,.md,.markdown,.pdf,.docx,.xlsx,.xls,.csv,.json,.epub,.mobi';
const FORMATS = ['PDF', 'DOCX', 'XLSX', 'CSV', 'MD', 'TXT', 'JSON', 'EPUB', 'MOBI'];

export default function DocumentManagementWorkspace() {
  const workspace=useKnowledgeWorkspace();
  const canIngest=workspace?.selection.role!=='viewer';
  const canManage=!workspace||workspace.selection.mode==='legacy'||workspace.selection.role==='admin'||workspace.selection.role==='owner';
  const fetch=workspace?.fetcher??ragAuthFetch;
  const getStorage=useCallback(()=>workspace?.storage??window.localStorage,[workspace?.storage]);
  // Defer browser storage access until an action/effect, including during SSR.
  const operationStorage=useMemo<PublicationStorage>(()=>({
    get length(){return getStorage().length;},key:index=>getStorage().key(index),getItem:key=>getStorage().getItem(key),
    setItem:(key,value)=>getStorage().setItem(key,value),removeItem:key=>getStorage().removeItem(key),
    listKeys:()=>{
      const storage:PublicationStorage=getStorage();
      if(typeof storage.listKeys==='function')return storage.listKeys();
      const count=storage.length;
      if(!Number.isSafeInteger(count)||count<0||count>4096)throw new Error('本地操作记录过多，请先核对已有请求。');
      return Array.from({length:count},(_,index)=>storage.key(index)).filter((key):key is string=>key!==null);
    },
  }),[getStorage]);
  const recoveryMode=workspace?.selection.mode,recoveryPrincipal=workspace?.selection.principalId;
  const recoveryTenant=workspace?.selection.tenantId,recoveryCorpus=workspace?.selection.corpusId;
  const taskClient=useMemo(()=>createIngestionTaskClient({fetcher:fetch,storage:operationStorage,
    recovery:recoveryMode?{scope:{mode:recoveryMode,principalId:recoveryPrincipal??null,tenantId:recoveryTenant??null,corpusId:recoveryCorpus??null}}:undefined}),
  [fetch,operationStorage,recoveryMode,recoveryPrincipal,recoveryTenant,recoveryCorpus]);
  const activeTaskClient=useRef(taskClient);
  useLayoutEffect(()=>{activeTaskClient.current=taskClient;},[taskClient]);
  const lifecycleClient=useMemo(()=>createLifecycleClient({fetcher:fetch,storage:operationStorage}),[fetch,operationStorage]);
  const [lifecycleTarget,setLifecycleTarget]=useState<LifecycleDocument|null>(null);
  const [lifecycleBlocked,setLifecycleBlocked]=useState(false);
  const mounted=useRef(false),mutationController=useRef<AbortController|null>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;mutationController.current?.abort();};},[]);
  const inputRef = useRef<HTMLInputElement>(null);
  const [documents, setDocuments] = useState<CatalogDocument[]>([]);
  const [summary, setSummary] = useState<PublicationCatalogSummary>(emptyCatalogSummary);
  const [summaryScope, setSummaryScope] = useState<'page' | 'catalog'>('catalog');
  const [catalogPage, setCatalogPage] = useState<PublicationCatalogPage['page'] | null>(null);
  const [catalogPageNumber, setCatalogPageNumber] = useState(1);
  const catalogTarget = useRef<CatalogTarget>(firstCatalogTarget());
  const [catalogRequests] = useState(createCatalogRequestGate);
  const catalogBusy = useRef(false);
  const [runtime, setRuntime] = useState<WorkspaceRuntime>({
    milvus: 'checking',
    elasticsearch: 'checking',
    embeddingModel: '读取中',
  });
  const [activeTab, setActiveTab] = useState<SourceTab>('file');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [sourceName, setSourceName] = useState('');
  const [chunkSize, setChunkSize] = useState(500);
  const [chunkOverlap, setChunkOverlap] = useState(50);
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<PreviewedPublicationFile | null>(null);
  const [previewPage, setPreviewPage] = useState(0);
  const sourceRevision = useRef(0);
  const [notice, setNotice] = useState('');
  const invalidatePreview = useCallback(() => { sourceRevision.current++; setPreview(null); setPreviewPage(0); setNotice(''); },[]);
  const uploadInFlight = useRef(false);
  const [error, setError] = useState('');
  const [publicationCapability, setPublicationCapability] = useState<PublicationCapability | null>(null);
  const metadata=useMetadataSchema();
  const reloadMetadata=metadata.reload;
  const [metadataDraft,setMetadataDraft]=useState<MetadataDraft>({});
  const [metadataChanging,setMetadataChanging]=useState(false);
  const [panelBlocked,setPanelBlocked]=useState(false);
  const [taskBlocked,setTaskBlocked]=useState(false);
  const [taskSnapshots,setTaskSnapshots]=useState<{client:typeof taskClient;values:Record<string,IngestionTaskSnapshot>}>({client:taskClient,values:{}});
  const taskSnapshotsRef=useRef<Record<string,IngestionTaskSnapshot>>({});
  const taskSnapshotOwner=useRef(taskClient);
  const refreshMetadata=useCallback(()=>{invalidatePreview();setMetadataDraft({});void reloadMetadata();},[invalidatePreview,reloadMetadata]);
  const onMetadataWrite=useCallback((operation:'initialize'|'import'|'save'|'activate')=>{setMetadataChanging(true);if(operation==='activate'){invalidatePreview();setMetadataDraft({});}},[invalidatePreview]);
  const onMetadataResolved=useCallback((message:string,refresh=true)=>{setMetadataChanging(false);if(refresh)refreshMetadata();setNotice(message);},[refreshMetadata]);
  const [publications, setPublications] = useState<PublicationRecord[]>([]);
  const [publicationCheck,setPublicationCheck]=useState({client:taskClient,busy:false});
  const checkingPublications=publicationCheck.client===taskClient&&publicationCheck.busy;
  const publicationsRef = useRef<PublicationRecord[]>([]);
  const publicationCheckInFlight = useRef({client:taskClient,busy:false});
  const publicationController = useRef<AbortController | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const mutationInFlight = useRef(false);
  const [deleteTarget, setDeleteTarget] = useState<CatalogDocument | null>(null);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    if (deleteTarget && !dialog.open) dialog.showModal();
    else if (!deleteTarget && dialog.open) dialog.close();
  }, [deleteTarget]);

  const mutateDocument = async (document: CatalogDocument, method: 'PATCH' | 'DELETE') => {
    if (mutationInFlight.current) return;
    mutationInFlight.current = true;
    setMutatingId(document.id);
    setError('');
    setNotice('');
    let failure = '';
    const controller=new AbortController();mutationController.current=controller;
    try {
      const response = await fetch(`${API_ROOT}/documents`, {
        method,signal:controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: document.id, ...(method === 'PATCH' ? { enabled: !document.enabled } : {}) }),
      });
      const payload = await response.json();
      if(!mounted.current||controller.signal.aborted)return;
      if (!response.ok || payload.success !== true) throw new Error(readApiError(payload, '文档操作失败'));
      setNotice(method === 'DELETE' ? `已删除 ${document.name}` : `已${document.enabled ? '禁用' : '启用'} ${document.name}`);
      setDeleteTarget(null);
    } catch (mutationError) {
      if(!mounted.current||controller.signal.aborted)return;
      failure = mutationError instanceof Error ? mutationError.message : '文档操作失败';
    } finally {
      if(mounted.current){await loadWorkspace();if(mounted.current){if (failure) setError(failure);setMutatingId(null);}}
      if(mutationController.current===controller)mutationController.current=null;
      mutationInFlight.current = false;
    }
  };

  const loadWorkspace = useCallback(async (signal?: AbortSignal, target?: CatalogTarget) => {
    if(!mounted.current)return;
    const request = catalogRequests.begin(signal);
    if (!request.current()) return;
    const requestedTarget = target ?? catalogTarget.current;
    // Polling refreshes must follow a pending navigation rather than its old page.
    catalogTarget.current = requestedTarget;
    catalogBusy.current = true;
    setLoading(true);
    setError('');
    setDocuments([]);
    setSummary(emptyCatalogSummary());
    setCatalogPageNumber(requestedTarget.index + 1);
    try {
      const responses = await catalogReadWithin(() => fetchDocumentWorkspace(fetch, request.signal, {
        pageSize: 50, cursor: requestedTarget.cursors[requestedTarget.index],includeInactive:canIngest,
      }), request.signal);
      const [catalog, health, milvus, pipeline] = await catalogReadWithin(() => Promise.all([
        responses.catalog.json(), responses.health.json(), responses.milvus?.json(), responses.pipeline?.json(),
      ]), request.signal);
      if (!request.current()) return;
      if (!responses.catalog.ok || catalog.success !== true) {
        throw new Error(readApiError(catalog, '文档目录暂不可用'));
      }
      const parsed = parseCatalogResponse(catalog, responses.capability.mode);
      setPublicationCapability(responses.capability);
      setDocuments(parsed.documents);
      setSummary(parsed.summary);
      setSummaryScope(parsed.summaryScope);
      setCatalogPage(parsed.page);
      if (!parsed.page) { catalogTarget.current = firstCatalogTarget(); setCatalogPageNumber(1); }
      const elasticsearchMode = health.elasticsearch?.mode;
      setRuntime({
        milvus: responses.capability.mode === 'unified' ? 'published' : milvus?.connected === true ? 'ready' : 'unavailable',
        elasticsearch: responses.capability.mode === 'unified' ? 'published' : elasticsearchMode === 'off'
          ? 'disabled'
          : health.elasticsearch?.connected !== true
            ? 'unavailable'
            : elasticsearchMode === 'shadow'
              ? 'shadow'
              : 'ready',
        embeddingModel: pipeline?.pipeline?.config?.embeddingModel || health.modelConfig?.embedding?.model || '未配置',
      });
    } catch (loadError) {
      if (!request.latest()) return;
      // A revoked or failed page must not leave the old protected catalog visible.
      setDocuments([]);
      setSummary(emptyCatalogSummary());
      setCatalogPage(null);
      setCatalogPageNumber(1);
      catalogTarget.current = firstCatalogTarget();
      setError(request.signal.aborted ? '目录读取已取消，请刷新后重试。' : loadError instanceof Error ? loadError.message : '读取文档工作区失败');
      setPublicationCapability(null);
      setRuntime(current => ({ ...current, milvus: 'unavailable', elasticsearch: 'unavailable' }));
    } finally {
      if (request.latest()) { catalogBusy.current = false; setLoading(false); }
    }
  }, [catalogRequests,fetch,canIngest]);

  const nextCatalogPage = () => {
    if (catalogBusy.current || !catalogPage?.hasMore || !catalogPage.nextCursor) return;
    const target = catalogTarget.current;
    void loadWorkspace(undefined, { index: target.index + 1,
      cursors: [...target.cursors.slice(0, target.index + 1), catalogPage.nextCursor] });
  };
  const previousCatalogPage = () => {
    if (catalogBusy.current || catalogTarget.current.index === 0) return;
    const target = catalogTarget.current;
    void loadWorkspace(undefined, { index: target.index - 1, cursors: target.cursors.slice(0, target.index) });
  };

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void loadWorkspace(controller.signal); }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      catalogRequests.cancel();
    };
  }, [loadWorkspace, catalogRequests]);

  const savePublications = useCallback((next: PublicationRecord[]) => {
    // Save the request identity before any upload. An unknown request is
    // recovered by querying it, never by automatically resending the file.
    const changed = next.filter(item => JSON.stringify(publicationsRef.current.find(previous => previous.requestId === item.requestId)) !== JSON.stringify(item));
    const saved = savePublicationRecords(getStorage(), changed);
    publicationsRef.current = saved;
    setPublications(saved);
  }, [getStorage]);

  useEffect(() => {
    const reload = () => {
      try {
        const saved = loadPublicationRecords(getStorage());
        publicationsRef.current = saved;
        setPublications(saved);
      } catch { setError('无法读取本地发布记录，请检查浏览器存储设置。'); }
    };
    const onStorage = (event: StorageEvent) => {
      if (workspace?workspace.storageEventMatches(event.key):event.key === null || event.key === PUBLICATION_STORAGE_KEY || event.key.startsWith(PUBLICATION_RECORD_PREFIX) || event.key.startsWith('rag.ingestion-cancel.v1:') || event.key.startsWith('rag.ingestion-retry.v1:')) reload();
    };
    const timer = window.setTimeout(reload, 0);
    window.addEventListener('storage', onStorage);
    return () => { window.clearTimeout(timer); window.removeEventListener('storage', onStorage); publicationController.current?.abort(); };
  }, [getStorage,workspace]);

  const dismissPublication = (requestId: string) => {
    if(activeTaskClient.current!==taskClient)return;
    try {
      const record=publicationsRef.current.find(item=>item.requestId===requestId);
      if(record&&taskClient.cancellation(record).blocked)throw new Error('取消结果待核对，请先查询原请求。');
      if(record&&typeof taskClient.recovery==='function'){
        const recovery=taskClient.recovery(record);
        if(recovery.blocked)throw new Error('恢复结果待核对，请先查询原请求。');
        const related=recovery.child;
        const observed=taskSnapshotOwner.current===taskClient?taskSnapshotsRef.current[requestId]?.recovery?.child:undefined;
        const childId=observed?.retryRequestId??related?.requestId,createdAt=observed?.createdAt??related?.createdAt;
        if(childId&&!publicationsRef.current.some(item=>item.requestId===childId&&item.documentId===`upload:${childId}`&&item.name===record.name&&item.createdAt===createdAt))
          throw new Error('新任务尚未保存到任务列表，请先核对原请求。');
      }
      const saved = dismissPublicationRecord(getStorage(), requestId);
      publicationsRef.current = saved;
      setPublications(saved);
    } catch (storageError) { setError(storageError instanceof Error ? storageError.message : '无法移除发布记录。'); }
  };

  const acceptRecoveredChild=useCallback((parent:PublicationRecord,child:PublicationRecord)=>{
    if(!mounted.current||activeTaskClient.current!==taskClient)return;
    const current=publicationsRef.current.find(item=>item.requestId===parent.requestId&&item.documentId===parent.documentId
      &&item.name===parent.name&&item.createdAt===parent.createdAt);
    if(!current)return;
    try{
      const checked=parsePublicationRecords(JSON.stringify([child]))[0];
      if(!checked||checked.requestId===parent.requestId||checked.documentId!==`upload:${checked.requestId}`||checked.name!==parent.name
        ||!['pending','failed'].includes(checked.phase))throw new Error('新任务关联身份无效。');
      const existing=publicationsRef.current.find(item=>item.requestId===checked.requestId);
      if(existing){
        if(existing.documentId!==checked.documentId||existing.name!==checked.name||existing.createdAt!==checked.createdAt)throw new Error('本地新任务身份冲突。');
        return;
      }
      // The journal retains the server-timestamp child if this list write fails.
      savePublications([...publicationsRef.current,checked]);
      setNotice('已确认关联的新任务；处理与发布状态请查看任务列表，原失败记录已保留。');
    }catch{
      setError('新任务关联已确认，但任务列表未能保存。请恢复浏览器存储或清理已完成记录后核对原请求。');
    }
  },[savePublications,taskClient]);

  const acceptTaskSnapshot=useCallback((snapshot:IngestionTaskSnapshot)=>{
    if(!mounted.current||activeTaskClient.current!==taskClient||!publicationsRef.current.some(item=>item.requestId===snapshot.requestId&&item.documentId===snapshot.record.documentId))return;
    const owned=taskSnapshotOwner.current===taskClient?taskSnapshotsRef.current:{};
    const previous=owned[snapshot.requestId];
    if(previous&&previous.sequence>=snapshot.sequence)return;
    taskSnapshotOwner.current=taskClient;
    taskSnapshotsRef.current={...owned,[snapshot.requestId]:snapshot};
    setTaskSnapshots({client:taskClient,values:taskSnapshotsRef.current});
    const latest=publicationsRef.current;
    if(latest.some(item=>item.requestId===snapshot.requestId&&item.phase!==snapshot.phase)){
      const wasPublished=latest.some(item=>item.requestId===snapshot.requestId&&item.phase==='published');
      savePublications(latest.map(item=>item.requestId===snapshot.requestId?{...item,phase:snapshot.phase}:item));
      if(snapshot.phase==='published'&&!wasPublished){setNotice('文档已发布，可在知识库中检索。');void workspaceLoader.current();}
    }
    const association=snapshot.recovery?.child;
    if(snapshot.recovery?.parentRequestId===snapshot.requestId&&snapshot.recovery.eligibility.reason==='ALREADY_RETRIED'&&association){
      acceptRecoveredChild(snapshot.record,{requestId:association.retryRequestId,documentId:`upload:${association.retryRequestId}`,
        name:snapshot.record.name,createdAt:association.createdAt,phase:['failed','cancelled'].includes(association.ingestionState)?'failed':'pending'});
    }
  },[savePublications,acceptRecoveredChild,taskClient]);

  const workspaceLoader = useRef(loadWorkspace);
  const refreshPublications = useCallback(async (signal?: AbortSignal,selected?:PublicationRecord) => {
    if(activeTaskClient.current!==taskClient||publicationCheckInFlight.current.client===taskClient&&publicationCheckInFlight.current.busy)return;
    publicationCheckInFlight.current={client:taskClient,busy:true};
    setPublicationCheck({client:taskClient,busy:true});
    try {
      const original = publicationsRef.current;
      // Keep background status traffic bounded, independently of file upload.
      const candidates=selected?original.filter(item=>item.requestId===selected.requestId):signal
        ?original.filter(item=>isPublicationPending(item)||taskClient.cancellation(item).blocked
          ||typeof taskClient.recovery==='function'&&taskClient.recovery(item).blocked):original;
      for (const item of candidates.slice(0, 20)) {
        signal?.throwIfAborted();
        try {
          const snapshot=await taskClient.read(item,signal);
          if(!signal?.aborted&&mounted.current&&activeTaskClient.current===taskClient)acceptTaskSnapshot(snapshot);
        } catch (statusError) {
          if (signal?.aborted) throw statusError;
          if(statusError instanceof IngestionTaskReadSupersededError)continue;
          if(mounted.current&&activeTaskClient.current===taskClient){
            const next={...(taskSnapshotOwner.current===taskClient?taskSnapshotsRef.current:{})};delete next[item.requestId];taskSnapshotOwner.current=taskClient;taskSnapshotsRef.current=next;setTaskSnapshots({client:taskClient,values:next});
            setError('入库状态读取失败，请核对原请求。');
          }
        }
      }
      if (signal?.aborted||!mounted.current||activeTaskClient.current!==taskClient) return;
    } catch (statusError) {
      if (!signal?.aborted&&mounted.current&&activeTaskClient.current===taskClient) setError(statusError instanceof Error ? statusError.message : '发布状态查询失败，请稍后查询。');
    } finally {
      // This single-flight owner must release loading even when completing the
      // last task aborts the polling effect; no replacement read can start yet.
      if(publicationCheckInFlight.current.client===taskClient)publicationCheckInFlight.current={client:taskClient,busy:false};
      if(mounted.current&&activeTaskClient.current===taskClient)setPublicationCheck({client:taskClient,busy:false});
    }
  }, [taskClient,acceptTaskSnapshot]);

  const hasPendingPublications = publications.some(isPublicationPending);
  useEffect(() => {
    if ((!hasPendingPublications&&!taskBlocked) || !canIngest || publicationCapability?.mode !== 'unified') return;
    const controller = new AbortController();
    let checks = 0;
    const timer = window.setInterval(() => {
      if (++checks > 40) { window.clearInterval(timer); return; }
      void refreshPublications(controller.signal);
    }, 3_000);
    const initialTimer = window.setTimeout(() => { void refreshPublications(controller.signal); }, 0);
    return () => { window.clearTimeout(initialTimer); window.clearInterval(timer); controller.abort(); };
  }, [hasPendingPublications,taskBlocked,canIngest, publicationCapability?.mode, refreshPublications]);

  const filteredDocuments = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return documents.filter(document => {
      const matchesText = !normalized
        || document.name.toLowerCase().includes(normalized)
        || document.documentId.toLowerCase().includes(normalized);
      const matchesType = typeFilter === 'all' || normalizeSourceKind(document.sourceKind) === typeFilter;
      return matchesText && matchesType;
    });
  }, [documents, query, typeFilter]);

  const unifiedPublication = publicationCapability?.mode === 'unified';
  const asyncSource = useMemo(() => activeTab === 'file'
    ? (selectedFiles[0]?.size ?? 0) > PUBLICATION_PREVIEW_MAX_BYTES
    : activeTab === 'text' && new Blob([text]).size > PUBLICATION_PREVIEW_MAX_BYTES, [activeTab, selectedFiles, text]);
  const hasSource = activeTab === 'file'
    ? selectedFiles.length > 0
    : activeTab === 'url'
      ? /^https?:\/\//i.test(url.trim())
      : text.trim().length > 0;
  const canSubmit = hasSource && publicationCapability?.acceptsUploads === true
    && !metadataChanging && !taskBlocked && (!unifiedPublication || metadata.schema?.enabled===true && activeTab !== 'url' && (activeTab !== 'file' || selectedFiles.length === 1));
  useKnowledgeNavigationBlocker(panelBlocked||taskBlocked||lifecycleBlocked||metadataChanging||uploading||mutatingId!==null||deleteTarget!==null||hasSource||Object.keys(metadataDraft).length>0||publications.some(item=>item.phase==='unknown'));

  const addFiles = (incoming: File[]) => {
    if (uploadInFlight.current) return;
    invalidatePreview();
    const accepted = incoming.filter(file => {
      if (!unifiedPublication) return supportedFilename(file.name);
      try { validatePublicationFile(file); return true; } catch { return false; }
    });
    setSelectedFiles(current => {
      const unique = new Map(current.map(file => [fileKey(file), file]));
      for (const file of accepted) unique.set(fileKey(file), file);
      return unifiedPublication ? [...unique.values()].slice(0, 1) : [...unique.values()];
    });
    if (accepted.length !== incoming.length) {
      setError(unifiedPublication ? '请选择一个不超过 50MiB 的 PDF、DOCX、XLSX、CSV、Markdown、TXT 或 JSON 文件。'
        : '已忽略不支持的文件；仅接收 PDF、Word、Excel、CSV、Markdown、TXT、JSON、EPUB 和 MOBI。');
    } else {
      setError('');
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    addFiles(Array.from(event.dataTransfer.files));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || uploadInFlight.current) return;
    uploadInFlight.current = true;
    setUploading(true);
    setError('');
    setNotice('');
    const controller=new AbortController();publicationController.current=controller;
    try {
      if (!publicationCapability) throw new Error('无法确认发布服务状态，请刷新后重试。');
      if (publicationCapability.mode === 'unified') {
        if (!publicationCapability.acceptsUploads) throw new Error('发布服务暂不可受理文档。');
        if(!metadata.schema?.enabled)throw new Error('请先读取当前知识库的元数据字段。');
        const metadataInput={schema:metadata.schema,values:metadataDraftValues(metadata.schema.fields,metadataDraft)};
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(preview || asyncSource ? 125_000 : 35_000)]);
        if (!preview) {
          const revision = sourceRevision.current;
          const file = activeTab === 'file' ? selectedFiles[0]
            : new File([text], `${sourceName.trim().replace(/\.txt$/i, '') || `粘贴文本-${new Date().toISOString().slice(0, 10)}`}.txt`, { type: 'text/plain' });
          validatePublicationFile(file);
          const requestId = crypto.randomUUID();
          const record: PublicationRecord = { requestId, documentId: `upload:${requestId}`, name: file.name,
            createdAt: new Date().toISOString(), phase: 'unknown' };
          if (file.size > PUBLICATION_PREVIEW_MAX_BYTES) {
            const { phase, records: saved } = await submitStoredPublicationFile(file, record, getStorage(), fetch, signal,metadataInput);
            if(!mounted.current||signal.aborted)return;
            publicationsRef.current = saved; setPublications(saved);
            setNotice(phase === 'pending' ? '文档已受理，后台解析与发布完成后可检索。' : '受理结果尚未确认，请查询此请求状态。');
            setSelectedFiles([]); setText(''); setSourceName('');
            if (inputRef.current) inputRef.current.value = '';
            return;
          }
          setPreviewing(true);
          const snapshot = await previewPublicationFile(file, record, fetch, signal,metadataInput);
          if (mounted.current&&!signal.aborted&&revision === sourceRevision.current) {
            setPreview(snapshot); setPreviewPage(0); setNotice('分块预览已生成，请检查后确认发布。');
          }
          return;
        }
        // Preserve every unresolved identity; never evict a request merely to
        // make room for another upload whose completion may also be unknown.
        const snapshot = preview; setPreview(null);
        const { phase, records: saved } = await submitPreviewedPublicationFile(snapshot, getStorage(), fetch, signal);
        if(!mounted.current||signal.aborted)return;
        publicationsRef.current = saved; setPublications(saved);
        setNotice(phase === 'pending' ? '文档已受理，后台解析与发布完成后可检索。' : '受理结果尚未确认，请查询此请求状态。');
        setSelectedFiles([]); setText(''); setSourceName('');
        if (inputRef.current) inputRef.current.value = '';
        return;
      }
      const response = activeTab === 'file'
        ? await uploadFiles(controller.signal)
        : await uploadRemoteSource(controller.signal);
      const payload = await response.json();
      if(!mounted.current||controller.signal.aborted)return;
      const succeeded = Number(payload.successful ?? (payload.success === true ? 1 : 0));
      if (!response.ok || payload.success !== true || succeeded < 1) {
        throw new Error(readApiError(payload, '文档未能写入知识库'));
      }
      const chunks = Number(payload.totalChunks ?? payload.chunks ?? 0);
      setNotice(`导入完成：${succeeded} 个文档，${chunks} 个文档块已提交到索引链路。`);
      setSelectedFiles([]);
      setUrl('');
      setText('');
      setSourceName('');
      if (inputRef.current) inputRef.current.value = '';
      await loadWorkspace();
      if(!mounted.current)return;
      if (Number(payload.failed) > 0) setError(readApiError(payload, '部分文档导入失败'));
    } catch (uploadError) {
      if(!mounted.current||controller.signal.aborted)return;
      try { const saved = loadPublicationRecords(getStorage()); publicationsRef.current = saved; setPublications(saved); }
      catch { /* Existing identities remain visible if browser storage is unavailable. */ }
      const message = uploadError instanceof Error
        ? (uploadError.name === 'TimeoutError' || /signal timed out/i.test(uploadError.message)
            ? '文档处理超时（后台索引或模型队列繁忙），请稍后重试或刷新列表确认导入结果。'
            : uploadError.message)
        : '文档导入失败';
      setError(message);
    } finally {
      publicationController.current = null;
      uploadInFlight.current = false;
      if(mounted.current){setUploading(false);setPreviewing(false);}
    }
  };

  const uploadFiles = (signal:AbortSignal) => {
    const form = new FormData();
    selectedFiles.forEach(file => form.append('files', file));
    form.append('chunkSize', String(chunkSize));
    form.append('chunkOverlap', String(chunkOverlap));
    return fetch(`${API_ROOT}/pipeline`, { method: 'POST', body: form,signal });
  };

  const uploadRemoteSource = (signal:AbortSignal) => {
    const isYoutube = activeTab === 'url' && /(?:youtube\.com|youtu\.be)/i.test(url);
    const body = activeTab === 'url'
      ? {
          action: isYoutube ? 'process-youtube' : 'process-url',
          ...(isYoutube ? { videoUrl: url.trim() } : { url: url.trim() }),
          chunkSize,
          chunkOverlap,
        }
      : {
          action: 'process-text',
          text: text.trim(),
          source: sourceName.trim() || `粘贴文本-${new Date().toISOString().slice(0, 10)}.txt`,
          chunkSize,
          chunkOverlap,
        };
    return fetch(`${API_ROOT}/pipeline`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  };

  return (
    <main className={styles.main}>
      <section className={styles.hero}>
        <div>
          <div className={styles.eyebrow}>Document operations</div>
          <h1>文档进入知识库的统一入口</h1>
          <p className={styles.heroCopy}>
            {unifiedPublication?'文件与粘贴文本经解析、分块和向量化，完成 Elasticsearch、Milvus 与 Neo4j 核验后统一发布。目录和搜索使用同一已发布版本。':
              '文件、网页、视频与粘贴文本通过统一 RAG 管道处理，写入语义索引并按部署模式同步关键词索引和资产目录。'}
          </p>
        </div>
        <div className={styles.backendRail} aria-label="文档索引链路">
          <BackendNode step="01 / INGEST" label="Canonical Pipeline" detail={runtime.embeddingModel} />
          <BackendNode step="02 / SEMANTIC" label="Milvus" detail={runtimeLabel(runtime.milvus)} />
          <BackendNode step="03 / LEXICAL" label="Elasticsearch" detail={runtimeLabel(runtime.elasticsearch)} />
        </div>
      </section>

      <section className={styles.metricGrid} aria-label={summaryScope === 'page' ? '当前页文档统计' : '文档统计'}>
        <Metric label={summaryScope === 'page' ? '当前页文档' : '文档资产'} value={loading ? '—' : String(summary.documentCount)}
          detail={loading ? undefined : `已启用 ${summary.enabledDocumentCount} · 已停用 ${summary.disabledDocumentCount}`} />
        <Metric label={summaryScope === 'page' ? '当前页可检索块' : '可检索文档块'} value={loading ? '—' : formatChunkCount(summary.searchableChunkCount)}
          detail={loading ? undefined : `已存储 ${formatChunkCount(summary.chunkCount)} · 已停用 ${formatChunkCount(summary.disabledChunkCount)}`} />
        <Metric label={summaryScope === 'page' ? '当前页资料体积' : '原始资料体积'} value={loading ? '—' : formatBytes(summary.byteSize)} detail={unifiedPublication?'当前已发布原件大小':'包含保留的已停用文档'} />
        <Metric label={unifiedPublication?'当前页已发布文档':'关键词投影完成'} value={loading ? '—' : `${summary.lexicalProjectedCount}/${summary.documentCount}`} detail={unifiedPublication?'发布时已核验；实时差异通过三库对账检查':'队列确认当前版本；未核验后端实际内容'} />
      </section>

      <div className={styles.managementGrid}>
        {canIngest?<section className={styles.panel}>
          <div className={styles.panelHeader}>
            <div>
              <h2>导入文档</h2>
              <p>{unifiedPublication ? '原文件保存后后台处理，发布核验通过后可检索' : '上传后直接进入当前受保护语料库'}</p>
            </div>
            <FilePlus2 size={20} strokeWidth={1.6} />
          </div>
          <form className={styles.panelBody} onSubmit={handleSubmit}>
            <fieldset className={styles.ingestFields} disabled={uploading||metadataChanging} onChange={invalidatePreview}>
            <div className={styles.sourceTabs} role="tablist" aria-label="导入来源">
              <SourceTabButton active={activeTab === 'file'} icon={UploadCloud} label="文件上传" onClick={() => { invalidatePreview(); setActiveTab('file'); }} />
              <SourceTabButton active={activeTab === 'url'} icon={Globe2} label="网页地址" onClick={() => { invalidatePreview(); setActiveTab('url'); }} />
              <SourceTabButton active={activeTab === 'text'} icon={Type} label="粘贴文本" onClick={() => { invalidatePreview(); setActiveTab('text'); }} />
            </div>

            {activeTab === 'file' && (
              <>
                <input
                  ref={inputRef}
                  type="file"
                  accept={unifiedPublication ? PUBLICATION_ACCEPTED_FILES : ACCEPTED_FILES}
                  multiple={!unifiedPublication}
                  hidden
                  onChange={event => addFiles(Array.from(event.target.files ?? []))}
                />
                <div
                  className={`${styles.dropzone} ${dragActive ? styles.dropzoneActive : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => inputRef.current?.click()}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click();
                  }}
                  onDragEnter={event => { event.preventDefault(); setDragActive(true); }}
                  onDragOver={event => event.preventDefault()}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={handleDrop}
                >
                  <div>
                    <span className={styles.dropIcon}><UploadCloud size={24} /></span>
                    <strong>拖拽文档到这里，或点击选择</strong>
                    <p>{unifiedPublication ? '每次选择一个不超过 50MiB 的文件；小文件可先预览，大文件异步入库。' : '支持多文件导入，单次请求最大 10MB；文档会自动解析、分块并生成向量。'}</p>
                  </div>
                </div>
                {selectedFiles.length > 0 && (
                  <div className={styles.selectedFiles} aria-label="待上传文件">
                    {selectedFiles.map(file => (
                      <div className={styles.selectedFile} key={fileKey(file)}>
                        <FileText size={14} />
                        <span>{file.name}</span>
                        <span>{formatBytes(file.size)}</span>
                        <button type="button" onClick={() => { if(inputRef.current)inputRef.current.value='';invalidatePreview(); setSelectedFiles(current => current.filter(item => fileKey(item) !== fileKey(file))); }} aria-label={`移除 ${file.name}`}>
                          <X size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {activeTab === 'url' && (
              <div className={styles.fieldGroup}>
                {unifiedPublication ? <div className={styles.notice}>统一发布当前支持文件和粘贴文本，请先将网页内容保存为文件。</div> : null}
                <div className={styles.field}>
                  <label htmlFor="document-url">网页或 YouTube 地址</label>
                  <input id="document-url" type="url" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://example.com/knowledge/article" />
                </div>
                <div className={styles.notice}>系统会识别普通网页与 YouTube 地址，并分别提取正文或字幕内容。</div>
              </div>
            )}

            {activeTab === 'text' && (
              <div className={styles.fieldGroup}>
                <div className={styles.field}>
                  <label htmlFor="source-name">文档名称</label>
                  <input id="source-name" value={sourceName} onChange={event => setSourceName(event.target.value)} placeholder="例如：采购流程补充说明.txt" />
                </div>
                <div className={styles.field}>
                  <label htmlFor="document-text">文档正文</label>
                  <textarea id="document-text" value={text} onChange={event => setText(event.target.value)} placeholder="粘贴需要进入 RAG 知识库的完整文本…" />
                </div>
              </div>
            )}

            {!unifiedPublication && <div className={styles.advancedGrid}>
              <div className={styles.compactField}>
                <label htmlFor="chunk-size">分块长度</label>
                <input id="chunk-size" type="number" min={100} max={4000} value={chunkSize} onChange={event => setChunkSize(Number(event.target.value))} />
              </div>
              <div className={styles.compactField}>
                <label htmlFor="chunk-overlap">重叠长度</label>
                <input id="chunk-overlap" type="number" min={0} max={1000} value={chunkOverlap} onChange={event => setChunkOverlap(Number(event.target.value))} />
              </div>
            </div>}

              {unifiedPublication&&<>
                <MetadataSchemaStatus schema={metadata.schema} error={metadata.error} onRefresh={refreshMetadata} disabled={uploading}/>
                {metadata.schema&&<DocumentMetadataFields schema={metadata.schema} draft={metadataDraft} disabled={uploading}
                  onChange={draft=>{invalidatePreview();setMetadataDraft(draft);}}/>}
              </>}
            </fieldset>
            {unifiedPublication && asyncSource && <div className={styles.notice}>此文件使用异步入库，不生成上传前预览。原文件保存后会在后台解析和发布，受理后可在下方查询状态。</div>}
            {unifiedPublication && preview && <section className={styles.chunkPreview} aria-label="分块预览">
              <h3>分块预览 · {preview.preview.chunks.length} 块</h3>
              <p>确认后将发布此预览对应的文件。修改来源会清除当前预览。</p>
              {preview.preview.chunks.slice(previewPage * 5, previewPage * 5 + 5).map((chunk,index) => <details key={chunk.startOffset + ':' + index}>
                <summary>片段 {previewPage * 5 + index + 1}{chunk.pageNumber ? ` · 第 ${chunk.pageNumber} 页` : ''} · {chunk.content.length} 字符</summary>
                {chunk.headingPath.length > 0 && <p>{chunk.headingPath.join(' / ')}</p>}
                <pre>{chunk.content}</pre>
                <small>原文位置 {chunk.startOffset}–{chunk.endOffset}</small>
              </details>)}
              {preview.preview.chunks.length > 5 && <div className={styles.previewPagination}>
                <button type="button" disabled={previewPage === 0 || uploading} onClick={() => setPreviewPage(page => page - 1)}>上一页</button>
                <span>{previewPage + 1} / {Math.ceil(preview.preview.chunks.length / 5)}</span>
                <button type="button" disabled={(previewPage + 1) * 5 >= preview.preview.chunks.length || uploading} onClick={() => setPreviewPage(page => page + 1)}>下一页</button>
              </div>}
            </section>}
            <button className={styles.actionButton} type="submit" disabled={!canSubmit || uploading || !unifiedPublication && runtime.milvus !== 'ready'}>
              {uploading ? <LoaderCircle className={styles.spin} size={17} /> : <UploadCloud size={17} />}
              {uploading ? previewing ? '正在生成预览…' : '正在提交文档…' : unifiedPublication ? preview ? '确认预览并发布' : asyncSource ? '异步入库' : '生成分块预览' : '写入知识库'}
            </button>
            {error && <div className={styles.errorNotice} role="alert">{error}</div>}
            {notice && <div className={styles.successNotice} role="status"><CheckCircle2 size={14} /> {notice}</div>}
            {publicationCapability?.mode === 'unified' && !publicationCapability.acceptsUploads ? <div className={styles.notice}>发布服务暂不可受理文档，请稍后刷新。</div> : null}
            {publications.length>0&&<IngestionTasksPanel records={publications} snapshots={taskSnapshots.client===taskClient?taskSnapshots.values:{}} client={taskClient}
              checking={checkingPublications} disabled={!unifiedPublication} onRefresh={record=>void refreshPublications(undefined,record)}
              recoveryDisabled={!publicationCapability?.acceptsUploads||metadataChanging||uploading||panelBlocked||lifecycleBlocked}
              onSnapshot={acceptTaskSnapshot} onRecovered={acceptRecoveredChild} onDismiss={dismissPublication} onNavigationBlocked={setTaskBlocked}/>}
            <div className={styles.formatStrip} aria-label="支持格式">
              {FORMATS.filter(format=>!unifiedPublication||!['EPUB','MOBI'].includes(format)).map(format => <span className={styles.formatBadge} key={format}>{format}</span>)}
            </div>
          </form>
        </section>:<section className={styles.panel}><div className={styles.panelHeader}><div><h2>当前为只读权限</h2><p>可查看与搜索当前知识库文档。上传、任务状态和配置变更需要对应权限。</p></div></div></section>}

        <section className={styles.panel}>
          <div className={styles.panelHeader}>
            <div>
              <h2>知识库文档</h2>
              <p>{unifiedPublication?'按页展示当前知识库已发布文档，统计和筛选仅覆盖当前页':'仅展示 canonical RAG 管道已接收的受保护文档'}</p>
            </div>
            <button className={styles.secondaryButton} type="button" onClick={() => void loadWorkspace()} disabled={loading}>
              <RefreshCw className={loading ? styles.spin : ''} size={15} />
              刷新
            </button>
          </div>
          <div className={styles.catalogToolbar}>
            <input value={query} onChange={event => setQuery(event.target.value)} placeholder={catalogPage ? '筛选当前页文档名或 ID' : '按文档名或文档 ID 筛选'} aria-label={catalogPage ? '筛选当前页文档' : '筛选文档'} />
            <select value={typeFilter} onChange={event => setTypeFilter(event.target.value)} aria-label="文件类型">
              <option value="all">全部来源</option>
              <option value="pdf">PDF</option>
              <option value="docx">Word</option>
              <option value="xlsx">Excel</option>
              <option value="markdown">Markdown</option>
              <option value="epub">EPUB</option>
              <option value="mobi">MOBI</option>
              <option value="text">文本</option>
              <option value="url">网页 / 视频</option>
            </select>
            <Link className={styles.secondaryButton} href={workspace?.href('/document-search')??'/document-search'} onClick={event=>{if(workspace?.isNavigationBlocked())event.preventDefault();}}>
              <Search size={14} /> 全库搜索
            </Link>
          </div>
          <div className={styles.catalogList}>
            {loading ? (
              <div className={styles.catalogEmpty}><LoaderCircle className={styles.spin} size={22} /></div>
            ) : filteredDocuments.length === 0 ? (
              <div className={styles.catalogEmpty}>
                <div>
                  <FileText size={28} />
                  <p>{catalogPage ? documents.length === 0 ? '当前页暂无文档，可返回上一页或刷新' : '当前页没有符合筛选条件的文档' : documents.length === 0 ? '还没有进入知识库的文档' : '没有符合筛选条件的文档'}</p>
                </div>
              </div>
            ) : filteredDocuments.map(document => (
              <DocumentRow key={document.id} document={document} busy={mutatingId !== null || !canIngest} unified={unifiedPublication}
                onLifecycle={canIngest?()=>setLifecycleTarget({documentId:document.documentId,name:document.name}):undefined}
                searchHref={workspace?.href(`/document-search?documentId=${encodeURIComponent(document.documentId)}`)} navigationBlocked={workspace?.isNavigationBlocked}
                onToggle={() => void mutateDocument(document, 'PATCH')} onDelete={() => setDeleteTarget(document)} />
            ))}
          </div>
          {catalogPage ? <nav className={styles.catalogPagination} aria-label="文档目录分页">
            <button className={styles.secondaryButton} type="button" onClick={previousCatalogPage} disabled={loading || catalogPageNumber === 1}>上一页</button>
            <span role="status" aria-live="polite">{loading ? '正在读取' : ''}第 {catalogPageNumber} 页 · {loading ? '—' : documents.length} 份文档</span>
            <button className={styles.secondaryButton} type="button" onClick={nextCatalogPage} disabled={loading || !catalogPage.hasMore}>下一页</button>
          </nav> : null}
        </section>
      </div>
      {canIngest&&<DocumentLifecyclePanel target={lifecycleTarget} client={lifecycleClient} disabled={!unifiedPublication}
        onClose={()=>setLifecycleTarget(null)} onNavigationBlocked={setLifecycleBlocked} onResolved={()=>void loadWorkspace()}
        storageEventMatches={workspace?.storageEventMatches}/>}
      <dialog ref={deleteDialogRef} className={styles.deleteDialog} aria-labelledby="delete-document-title" aria-describedby="delete-document-description"
        onCancel={event => { event.preventDefault(); if (!mutatingId) setDeleteTarget(null); }}>
            <h2 id="delete-document-title">删除文档</h2>
            <p id="delete-document-description">
              确认删除「{deleteTarget?.name}」？原文、文档块和索引将被清理，此操作无法撤销。
              如果只想暂停检索，请使用禁用。
            </p>
            {error ? <p className={styles.errorNotice} role="alert">{error}</p> : null}
            <div className={styles.documentActions}>
              <button type="button" className={styles.secondaryButton} disabled={mutatingId !== null} onClick={() => setDeleteTarget(null)}>取消</button>
              <button type="button" className={`${styles.secondaryButton} ${styles.dangerAction}`} disabled={mutatingId !== null}
                onClick={() => { if (deleteTarget) void mutateDocument(deleteTarget, 'DELETE'); }}>
                {mutatingId ? <LoaderCircle size={14} className={styles.spin} /> : <Trash2 size={14} />} {mutatingId ? '正在清理…' : '确认删除'}
              </button>
            </div>
      </dialog>
      {unifiedPublication&&canManage&&<KnowledgeSettingsPanels schema={metadata.schema} disabled={uploading||taskBlocked} fetcher={fetch} onNavigationBlocked={setPanelBlocked}
        onWritesLocked={onMetadataWrite} onResolved={onMetadataResolved}/>}
    </main>
  );
}

function BackendNode({ step, label, detail }: { step: string; label: string; detail: string }) {
  return <div className={styles.backendNode}><span>{step}</span><strong>{label}</strong><small>{detail}</small></div>;
}

function Metric({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return <div className={styles.metric}><span>{label}</span><strong>{value}</strong>{detail ? <small className={styles.metricDetail}>{detail}</small> : null}</div>;
}

function SourceTabButton({
  active,
  icon: Icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: typeof UploadCloud;
  label: string;
  onClick: () => void;
}) {
  return (
    <button className={`${styles.sourceTab} ${active ? styles.sourceTabActive : ''}`} type="button" role="tab" aria-selected={active} onClick={onClick}>
      <Icon size={14} /> {label}
    </button>
  );
}

function DocumentRow({ document, busy, onToggle, onDelete,unified,onLifecycle,searchHref:boundSearchHref,navigationBlocked }: {
  document: CatalogDocument; busy: boolean; onToggle: () => void; onDelete: () => void;unified?:boolean;onLifecycle?:()=>void;searchHref?:string;navigationBlocked?:()=>boolean;
}) {
  const type = displayKind(document.sourceKind, document.name);
  const searchHref = boundSearchHref??`/document-search?documentId=${encodeURIComponent(document.documentId)}`;
  return (
    <article className={styles.documentRow}>
      <div className={styles.documentIdentity}>
        <span className={styles.fileMark}>{type}</span>
        <div style={{ minWidth: 0 }}>
          <div className={styles.documentName}>{document.name}</div>
          <div className={styles.documentMeta}>
            <span>{formatBytes(document.byteSize)}</span>
            <span>更新于 {formatDate(document.updatedAt)}</span>
            <span>{document.trustLevel}</span>
            <span className={document.enabled ? styles.documentEnabled : styles.documentDisabled}>
              {document.lifecycle === 'deleting' ? unified?'清理意图待核对':'删除未完成 · 可重试' : document.enabled ? '已启用' : '已禁用 · 不参与检索'}
            </span>
          </div>
        </div>
      </div>
      <div className={styles.documentStat}><span>已存储块</span><strong>{formatChunkCount(document.chunkCount)}</strong></div>
      <div className={styles.indexCell}>
        <span>索引状态（未实时核验）</span>
        <div className={styles.indexStack}>
          <IndexLine label="Milvus" status={document.milvusStatus} />
          <IndexLine label="Elasticsearch" status={document.elasticsearchStatus} />
        </div>
      </div>
      <div className={styles.documentActions}>
        {unified ? onLifecycle&&<button type="button" className={styles.secondaryButton} disabled={busy}
          aria-label={`管理 ${document.name} 的发布状态`} onClick={onLifecycle}>发布状态</button> : <>
        <button type="button" className={styles.secondaryButton} disabled={busy || document.lifecycle === 'deleting'}
          aria-label={`${document.enabled ? '禁用' : '启用'} ${document.name}`} onClick={onToggle}>
          {document.enabled ? '禁用' : '启用'}
        </button>
        <button type="button" className={`${styles.rowAction} ${styles.dangerAction}`} disabled={busy}
          title={document.lifecycle === 'deleting' ? '重试删除' : '删除文档'} aria-label={`删除 ${document.name}`} onClick={onDelete}><Trash2 size={15} /></button>
        </>}
      {document.enabled ? <Link className={styles.rowAction} href={searchHref} onClick={event=>{if(navigationBlocked?.())event.preventDefault();}} title={`在 ${document.name} 中搜索`} aria-label={`在 ${document.name} 中搜索`}>
        <ArrowUpRight size={16} />
      </Link> : null}
      </div>
    </article>
  );
}

function IndexLine({ label, status }: { label: string; status: IndexStatus }) {
  const statusClass = status === 'ready'
    ? styles.statusReady
    : status === 'pending'
      ? styles.statusPending
      : status === 'failed' || status === 'stale'
        ? styles.statusFailed
        : styles.statusDisabled;
  return <div className={styles.indexLine}><span className={`${styles.statusDot} ${statusClass}`} />{label} · {statusLabel(status)}</div>;
}

function statusLabel(status: IndexStatus): string {
  return { ready: '投影完成', pending: '等待投影', failed: '失败', disabled: '未启用', unknown: '未核验', stale: '版本不一致' }[status];
}

function runtimeLabel(status: WorkspaceRuntime['milvus'] | WorkspaceRuntime['elasticsearch']): string {
  return {
    ready: '索引就绪', shadow: '影子验证', disabled: '未启用', unavailable: '不可用', checking: '检查中', published:'读取已发布版本',
  }[status];
}

function supportedFilename(filename: string): boolean {
  return ACCEPTED_FILES.split(',').some(extension => filename.toLowerCase().endsWith(extension));
}

function fileKey(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function normalizeSourceKind(value: string): string {
  if (value === 'youtube') return 'url';
  if (value === 'csv') return 'xlsx';
  return value;
}

function displayKind(sourceKind: string, filename: string): string {
  const extension = filename.split('.').pop();
  return (extension && extension.length <= 5 ? extension : sourceKind).slice(0, 5);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '未知时间'
    : new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date);
}

function readApiError(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== 'object') return fallback;
  const value = payload as { error?: unknown; results?: { success?: boolean; filename?: string; error?: unknown }[] };
  if (typeof value.error === 'string' && value.error.trim()) return value.error;
  if (value.error && typeof value.error === 'object' && 'message' in value.error) {
    const message = (value.error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  const failed = Array.isArray(value.results)
    ? value.results.filter(result => result.success === false && typeof result.error === 'string')
    : [];
  if (failed.length > 0) return failed.map(result => `${result.filename || '文档'}：${result.error}`).join('；');
  return fallback;
}

function emptyCatalogSummary(): PublicationCatalogSummary {
  return {documentCount:0,enabledDocumentCount:0,disabledDocumentCount:0,chunkCount:0,searchableChunkCount:0,
    disabledChunkCount:0,byteSize:0,syncedCount:null,lexicalProjectedCount:0,elasticsearchMode:'off'};
}
function formatChunkCount(value:number|null):string { return value===null?'未知':value.toLocaleString('zh-CN'); }
