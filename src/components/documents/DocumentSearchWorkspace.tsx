'use client';

import {
  Braces,
  Database,
  FileSearch,
  Layers3,
  LoaderCircle,
  Search,
  Sparkles,
  TextSearch,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { SearchHighlight, type HighlightRange } from './SearchHighlight';
import styles from './KnowledgeWorkspace.module.css';
import {useMetadataSchema} from './useMetadataSchema';
import {DocumentMetadataFilters,MetadataSchemaStatus} from './DocumentMetadataFields';
import {metadataDraftFilters,metadataRequestHeaders,type MetadataFilterDraft,type MetadataSchema} from '@/lib/documents/metadata-form-contract';
import type { PublicationRetrievalPolicy, PublicationRank } from '@/lib/documents/publication-retrieval-policy';
import type { PublicationCandidateStage } from '@/lib/documents/publication-candidate-stages';
import { RetrievalCandidateStages } from './RetrievalCandidateStages';
import {ragAuthFetch} from '@/lib/security/auth-client';
import {useKnowledgeWorkspace,useKnowledgeNavigationBlocker} from './knowledge-workspace-context';
import SearchDebugPanel from './SearchDebugPanel';
import RetrievalRecordsPanel from './RetrievalRecordsPanel';
import {createRetrievalRecordsClient,type RetrievalRecordObservation} from './retrieval-records-client';
import {isRetrievalExecutionId} from '@/lib/documents/retrieval-record';
import {createSearchDebugClient,SearchDebugRequestError,type SearchDebugRequest} from './search-debug-client';
import {parseSearchDebugConfiguration,projectSearchDebugSnapshot,type SearchDebugScope,type SearchDebugSnapshot} from './search-debug-state';

type SearchStrategy = 'hybrid' | 'semantic' | 'keyword';

interface SearchResult {
  id: string;
  documentId: string;
  documentVersion: string;
  title: string;
  snippet: string;
  page?: number;
  score: number;
  rerankScore?: number;
  trustLevel: string;
  match: SearchStrategy;
  chunkIndex?: number;
  totalChunks?: number;
  stages?: PublicationRank['stages'];
  highlights?: { content?: HighlightRange[]; source?: HighlightRange[] };
}

interface CatalogDocument {
  documentId: string;
  name: string;
}

interface SearchDiagnostics {
  status?: string;
  mode?: string;
  denseCandidateCount?: number;
  lexicalCandidateCount?: number;
  fusedCandidateCount?: number;
  failureCode?: string;
  retrievalPolicy?: PublicationRetrievalPolicy;
  policyDigest?: string;
  rerank?: { threshold?: { stage: 'rerank'; value: number; rejectedCount: number } };
  candidateStages?: PublicationCandidateStage[];
}

const API_ROOT = '/rag-api';

const strategies = [
  {
    id: 'hybrid' as const,
    label: '融合搜索',
    detail: 'Milvus + Elasticsearch',
    tag: 'DEFAULT',
    icon: Layers3,
  },
  {
    id: 'semantic' as const,
    label: '语义搜索',
    detail: '理解相近表达与上下文',
    tag: 'MILVUS',
    icon: Sparkles,
  },
  {
    id: 'keyword' as const,
    label: '关键词搜索',
    detail: '精确命中术语、编号与名称',
    tag: 'ES',
    icon: TextSearch,
  },
];

/** A disposable subscription owns late receipts without reading a React ref during render. */
function createRecordReceiptOwner(fetcher:typeof fetch,key:string|null){
  let active=false;
  return {activate(){active=true;},deactivate(){active=false;},accepts(current:typeof fetch,currentKey:string|null){return active&&current===fetcher&&currentKey===key;}};
}

export default function DocumentSearchWorkspace({
  initialQuery = '',
  initialDocumentId = '',
}: {
  initialQuery?: string;
  initialDocumentId?: string;
}) {
  const workspace=useKnowledgeWorkspace(),fetch=workspace?.fetcher??ragAuthFetch;
  const selectionKey=workspace?.selection.key??null;
  const recordOwner=useMemo(()=>createRecordReceiptOwner(fetch,selectionKey),[fetch,selectionKey]);
  const [recordRefreshEpoch,setRecordRefreshEpoch]=useState(0);
  const [recordReceipt,setRecordReceipt]=useState<{fetcher:typeof fetch;key:string|null;observation:RetrievalRecordObservation}|null>(null);
  useLayoutEffect(()=>{recordOwner.activate();return()=>recordOwner.deactivate();},[recordOwner]);
  const observedSearchFetch=useMemo<typeof fetch>(()=>async(input,init)=>{
    const response=await fetch(input,init);
    if(recordOwner.accepts(fetch,selectionKey)&&!init?.signal?.aborted){
      // Only fixed scalar response headers cross into the independent history UI.
      try{
        const state=response.headers.get('x-rag-retrieval-record-state'),id=response.headers.get('x-rag-retrieval-execution-id');
        if(state==='scheduled'||state==='unavailable'||state==='disabled')setRecordReceipt(previous=>({fetcher:fetch,key:selectionKey,
          observation:{state,executionId:isRetrievalExecutionId(id)?id:null,epoch:(previous?.observation.epoch??0)+1}}));
      }catch{/* Optional metadata observation cannot change the original search result. */}
    }
    return response;
  },[fetch,selectionKey,recordOwner]);
  const recordsClient=useMemo(()=>{
    if(!workspace||workspace.selection.mode!=='oidc')return null;
    try{return createRetrievalRecordsClient({fetcher:fetch,selection:workspace.selection});}catch{return null;}
  },[fetch,workspace]);
  const recordObservation=recordReceipt?.fetcher===fetch&&recordReceipt.key===selectionKey?recordReceipt.observation:null;
  const debugScope=useMemo<SearchDebugScope>(()=>({mode:workspace?.selection.mode??'legacy',principalId:workspace?.selection.principalId??null,
    tenantId:workspace?.selection.tenantId??null,corpusId:workspace?.selection.corpusId??null}),[workspace?.selection.mode,workspace?.selection.principalId,workspace?.selection.tenantId,workspace?.selection.corpusId]);
  const debugClient=useMemo(()=>createSearchDebugClient({fetcher:observedSearchFetch,scope:debugScope}),[observedSearchFetch,debugScope]);
  const allowInitial=workspace?.allowInitialFilters??true;
  const mounted=useRef(false),searchRequest=useRef<AbortController|null>(null),searchGeneration=useRef(0);
  const searchInFlight=useRef(false),debugRequest=useRef<SearchDebugRequest|null>(null);
  const invalidateSearch=useCallback(()=>{searchGeneration.current++;searchRequest.current?.abort();searchInFlight.current=false;debugRequest.current=null;},[]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;invalidateSearch();};},[invalidateSearch]);
  const [query, setQuery] = useState(allowInitial?initialQuery:'');
  const [strategy, setStrategy] = useState<SearchStrategy>('hybrid');
  const [fileType, setFileType] = useState('');
  const [documentId, setDocumentId] = useState(allowInitial?initialDocumentId:'');
  const [topK, setTopK] = useState(12);
  const [documents, setDocuments] = useState<CatalogDocument[]>([]);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [diagnostics, setDiagnostics] = useState<SearchDiagnostics>({});
  const [debugSnapshot,setDebugSnapshot]=useState<SearchDebugSnapshot|null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [lastQuery, setLastQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [canTune, setCanTune] = useState(false);
  const [tuning, setTuning] = useState(false);
  const [policy, setPolicy] = useState<PublicationRetrievalPolicy | null>(null);
  const [activeSettings,setActiveSettings]=useState(false),[capabilityReady,setCapabilityReady]=useState(false);
  const [verifiedSchema,setVerifiedSchema]=useState<MetadataSchema|null>(null);
  const metadata=useMetadataSchema();
  const ready=capabilityReady&&verifiedSchema===metadata.schema;
  const [metadataFilters,setMetadataFilters]=useState<MetadataFilterDraft[]>([]);
  const clearMetadataResults=()=>{setResults([]);setDiagnostics({});setElapsedMs(null);setLastQuery('');setDebugSnapshot(null);};
  const refreshMetadata=()=>{invalidateSearch();setLoading(false);clearMetadataResults();setMetadataFilters([]);void metadata.reload();};
  useKnowledgeNavigationBlocker(loading);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`${API_ROOT}/documents`, { signal: controller.signal, cache: 'no-store' })
      .then(response => response.json())
      .then(payload => {
        if (!controller.signal.aborted&&payload.success === true && Array.isArray(payload.documents)) {
          setDocuments(payload.documents);
        }
      })
      .catch(fetchError => {
        if (!controller.signal.aborted&&!(fetchError instanceof DOMException && fetchError.name === 'AbortError')) {
          setDocuments([]);
        }
      });
    return () => controller.abort();
  }, [fetch]);

  useEffect(()=>{
    const schema=metadata.schema;if(!schema)return;
    const controller=new AbortController();
    void fetch(`${API_ROOT}/document-search`,{signal:controller.signal,cache:'no-store',headers:metadataRequestHeaders(schema)})
      .then(async response=>{if(!response.ok)throw new Error('检索配置读取失败，请刷新字段后重试。');return response.json();})
      .then(payload=>{
        if(controller.signal.aborted)return;
        if(payload?.success!==true)throw new Error('检索配置无法核对，请刷新字段后重试。');
        if(schema.enabled){
          const observed=parseSearchDebugConfiguration(payload.knowledgeConfig),expected=schema.knowledgeConfig;
          if(!observed||observed.source!==expected.source||observed.revision!==expected.revision||observed.configDigest!==expected.configDigest||observed.indexFingerprint!==expected.indexFingerprint)
            throw new Error('检索配置身份与当前字段不一致，请刷新字段后重试。');
        }
        const active=payload.knowledgeConfig?.source==='active';
        if(payload.unified||active){
          if(!Number.isSafeInteger(payload.topK)||payload.topK<1||payload.topK>100||!['hybrid','semantic','keyword'].includes(payload.strategy))throw new Error('检索配置参数无效，请刷新字段后重试。');
          setTopK(payload.topK);setStrategy(payload.strategy);
        }
        setActiveSettings(active);setCanTune(payload.canTune===true&&!active);setPolicy(payload.policy??null);setVerifiedSchema(schema);setCapabilityReady(true);
      }).catch(failure=>{if(!controller.signal.aborted){setCapabilityReady(false);setCanTune(false);setError(failure instanceof Error?failure.message:'检索配置读取失败。');}});
    return()=>controller.abort();
  },[fetch,metadata.schema]);

  const selectedDocumentName = useMemo(
    () => documents.find(document => document.documentId === documentId)?.name,
    [documentId, documents]
  );

  const handleSearch = async (event: FormEvent) => {
    event.preventDefault();
    const normalizedQuery = query.trim();
    if (!normalizedQuery || searchInFlight.current||loading||!metadata.schema||!ready) return;
    searchInFlight.current=true;
    searchRequest.current?.abort();const controller=new AbortController();searchRequest.current=controller;
    const generation=++searchGeneration.current;
    setLoading(true);
    setError('');
    clearMetadataResults();
    try {
      const request=debugClient.prepare({sequence:generation,configuration:metadata.schema.enabled?metadata.schema.knowledgeConfig:null,
        headers: { 'Content-Type': 'application/json',...metadataRequestHeaders(metadata.schema) },
        body: {
          query: normalizedQuery,
          ...(!activeSettings?{strategy,topK}:{}),
          ...(fileType ? { fileType } : {}),
          ...(documentId ? { documentId } : {}),
          ...(metadata.schema.enabled?{metadataFilter:metadataDraftFilters(metadata.schema,metadataFilters)}:{}),
          ...(!activeSettings&&tuning && canTune && policy ? { retrieval: policy } : {}),
        },
      });
      debugRequest.current=request;
      const {payload,snapshot}=await debugClient.run(request,controller.signal);
      if(!mounted.current||controller.signal.aborted||generation!==searchGeneration.current)return;
      setResults([...payload.results]);
      setDiagnostics(payload.diagnostics);
      setElapsedMs(snapshot.elapsedMs);
      setDebugSnapshot(snapshot);
      setLastQuery(normalizedQuery);
    } catch (searchError) {
      if(!mounted.current||controller.signal.aborted||generation!==searchGeneration.current)return;
      setResults([]);
      setDiagnostics({});
      setElapsedMs(null);
      if(searchError instanceof SearchDebugRequestError){setDebugSnapshot(searchError.snapshot);setError(searchError.message);}
      else setError('文档搜索失败，请检查参数后重试。');
    } finally {
      if(mounted.current&&generation===searchGeneration.current){setLoading(false);searchInFlight.current=false;debugRequest.current=null;setRecordRefreshEpoch(value=>value+1);}
    }
  };

  const cancelSearch=()=>{
    if(!searchInFlight.current)return;
    const request=debugRequest.current;
    invalidateSearch();
    setLoading(false);setError('');clearMetadataResults();
    if(request)setDebugSnapshot(projectSearchDebugSnapshot(request.context,null,{status:'cancelled',httpStatus:null,finishedAt:new Date().toISOString()}));
  };

  return (
    <main className={styles.main}>
      <section className={styles.hero}>
        <div>
          <div className={styles.eyebrow}>Evidence retrieval</div>
          <h1>先找到原文，再开始回答</h1>
          <p className={styles.heroCopy}>
            独立查看 RAG 实际检索到的文档片段、来源页码和命中方式。默认融合 Milvus 的语义召回与
            Elasticsearch 的关键词召回，便于核验答案证据，而不是直接生成结论。
          </p>
        </div>
        <div className={styles.backendRail} aria-label="融合检索流程">
          <BackendNode step="01 / VECTOR" label="Milvus" detail="语义候选" />
          <BackendNode step="02 / LEXICAL" label="Elasticsearch" detail="关键词候选" />
          <BackendNode step="03 / FUSION" label={diagnostics.retrievalPolicy?.fusion.mode === 'weighted' ? 'WEIGHTED' : diagnostics.retrievalPolicy?.fusion.mode==='rrf'?'RRF':'融合排序'} detail="统一证据排序" />
        </div>
      </section>

      <div className={styles.searchLayout}>
        <section className={styles.searchPanel}>
          <div className={styles.panelHeader}>
            <div>
              <h2>文档搜索</h2>
              <p>{documentId ? `当前范围：${selectedDocumentName ?? documentId}` : '当前范围：全部有权限的知识库文档'}</p>
            </div>
            <FileSearch size={21} strokeWidth={1.6} />
          </div>
          <form onSubmit={handleSearch}>
            <div className={styles.searchForm}>
              <div className={styles.searchInputWrap}>
                <Search size={19} />
                <input
                  className={styles.searchInput}
                  disabled={loading}
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  placeholder="搜索术语、流程、编号，或描述你想查找的内容…"
                  aria-label="文档搜索词"
                />
              </div>
              <button className={styles.searchButton} type="submit" disabled={!query.trim() || loading||!metadata.schema||!ready}>
                {loading ? <LoaderCircle className={styles.spin} size={17} /> : <Search size={17} />}
                {loading ? '检索中' : '搜索文档'}
              </button>
              {loading&&<button type="button" className={styles.secondaryButton} onClick={cancelSearch}>取消搜索</button>}
            </div>
            <div className={styles.searchFilters}>
              <div className={styles.compactField}>
                <label htmlFor="document-scope">文档范围</label>
                <select id="document-scope" value={documentId} disabled={loading} onChange={event => setDocumentId(event.target.value)}>
                  <option value="">全部文档</option>
                  {documentId && !documents.some(document => document.documentId === documentId) && (
                    <option value={documentId}>指定文档 · {documentId}</option>
                  )}
                  {documents.map(document => (
                    <option key={document.documentId} value={document.documentId}>{document.name}</option>
                  ))}
                </select>
              </div>
              <div className={styles.compactField}>
                <label htmlFor="search-file-type">文件类型</label>
                <select id="search-file-type" value={fileType} disabled={loading} onChange={event => setFileType(event.target.value)}>
                  <option value="">全部类型</option>
                  <option value="pdf">PDF</option>
                  <option value="docx">Word</option>
                  <option value="xlsx">Excel</option>
                  <option value="csv">CSV</option>
                  <option value="markdown">Markdown</option>
                  <option value="text">TXT</option>
                  <option value="json">JSON</option>
                  <option value="url">网页</option>
                  <option value="youtube">YouTube</option>
                </select>
              </div>
              <div className={styles.compactField}>
                <label htmlFor="search-top-k">返回条数</label>
                <select id="search-top-k" value={topK} disabled={loading||activeSettings||!ready} onChange={event => {
                  const next=Number(event.target.value);setTopK(next);
                  setPolicy(previous=>previous ? {...previous,denseCandidateK:Math.max(next,previous.denseCandidateK),lexicalCandidateK:Math.max(next,previous.lexicalCandidateK)} : previous);
                }}>
                  {![12,24,48].includes(topK)&&<option value={topK}>{topK} 条</option>}
                  <option value={12}>12 条</option>
                  <option value={24}>24 条</option>
                  <option value={48}>48 条</option>
                </select>
              </div>
            </div>
            <MetadataSchemaStatus schema={metadata.schema} error={metadata.error} onRefresh={refreshMetadata} disabled={loading}/>
            {activeSettings&&<p className={styles.tuningHint}>检索方式与返回上限使用当前知识库的生效配置。修改配置后请刷新字段，重新核对设置。</p>}
            {metadata.schema&&<DocumentMetadataFilters schema={metadata.schema} draft={metadataFilters} disabled={loading}
              onChange={draft=>{clearMetadataResults();setMetadataFilters(draft);}}/>}
            {canTune && policy && (
              <fieldset className={styles.tuningPanel} disabled={loading||!ready}>
                <legend>检索测试台</legend>
                <label className={styles.tuningToggle}>
                  <input type="checkbox" checked={tuning} onChange={event => setTuning(event.target.checked)} />
                  本次查询使用自定义参数
                </label>
                <p className={styles.tuningHint}>仅影响本次测试。关闭后使用服务端配置。</p>
                {tuning && <div className={styles.tuningGrid}>
                  <div className={styles.compactField}>
                    <label htmlFor="dense-candidates">语义候选数</label>
                    <input id="dense-candidates" type="number" min={topK} max={100} step={1} value={policy.denseCandidateK}
                      disabled={strategy === 'keyword'} onChange={e => setPolicy({ ...policy, denseCandidateK: Number(e.target.value) })} />
                  </div>
                  <div className={styles.compactField}>
                    <label htmlFor="lexical-candidates">关键词候选数</label>
                    <input id="lexical-candidates" type="number" min={topK} max={100} step={1} value={policy.lexicalCandidateK}
                      disabled={strategy === 'semantic'} onChange={e => setPolicy({ ...policy, lexicalCandidateK: Number(e.target.value) })} />
                  </div>
                  <div className={styles.compactField}>
                    <label htmlFor="fusion-mode">融合排序</label>
                    <select id="fusion-mode" value={policy.fusion.mode} disabled={strategy !== 'hybrid'}
                      onChange={e => setPolicy({ ...policy, fusion: e.target.value === 'rrf' ? { mode: 'rrf', rankConstant: 60 } : { mode: 'weighted', semanticWeight: .5, keywordWeight: .5 } })}>
                      <option value="rrf">RRF · 按排名</option><option value="weighted">Weighted · 按分数加权</option>
                    </select>
                  </div>
                  <div className={styles.compactField}>
                    <label htmlFor="lexical-profile">中文词法分析</label>
                    <select id="lexical-profile" value={policy.lexicalProfile} disabled={strategy === 'semantic'}
                      onChange={e => setPolicy({ ...policy, lexicalProfile: e.target.value as PublicationRetrievalPolicy['lexicalProfile'] })}>
                      <option value="cjk">CJK · 当前基线</option><option value="cjk-smartcn">SmartCN · 需新索引代际</option>
                    </select>
                  </div>
                  {strategy === 'hybrid' && policy.fusion.mode === 'weighted' && <div className={styles.compactField}>
                    <label htmlFor="semantic-weight">语义权重 {Math.round(policy.fusion.semanticWeight * 100)}% · 关键词 {Math.round(policy.fusion.keywordWeight * 100)}%</label>
                    <input id="semantic-weight" type="range" min={0} max={100} step={5} value={policy.fusion.semanticWeight * 100}
                      onChange={e => setPolicy({ ...policy, fusion: { mode: 'weighted', semanticWeight: Number(e.target.value) / 100, keywordWeight: 1 - Number(e.target.value) / 100 } })} />
                  </div>}
                  {strategy !== 'keyword' && <div className={styles.compactField}>
                    <label htmlFor="dense-threshold">语义准入阈值 · cosine（留空关闭）</label>
                    <input id="dense-threshold" type="number" min={-1} max={1} step={.05} value={policy.threshold?.stage === 'dense' ? policy.threshold.value : ''}
                      onChange={e => { const { threshold: _threshold, ...rest } = policy; void _threshold;
                        setPolicy(e.target.value === '' ? rest : { ...rest, threshold: { stage: 'dense', value: Number(e.target.value) } }); }} />
                  </div>}
                </div>}
              </fieldset>
            )}
          </form>

          {error && <div className={styles.errorNotice} style={{ margin: 20 }} role="alert">{error}</div>}
          {lastQuery && !error && (
            <div className={styles.resultSummary}>
              <span>“<strong>{lastQuery}</strong>” 找到 {results.length} 条证据</span>
              <span>{elapsedMs === null ? '—' : `${elapsedMs} ms`}</span>
            </div>
          )}
          <div className={styles.resultList}>
            {!lastQuery && !loading ? (
              <div className={styles.resultEmpty}>
                <div><Braces size={30} /><p>输入关键词或自然语言描述，查看原始文档证据。</p></div>
              </div>
            ) : !loading && lastQuery && results.length === 0 && !error ? (
              <div className={styles.resultEmpty}>
                <div><FileSearch size={30} /><p>当前范围没有匹配证据，试试放宽文件类型或切换搜索方式。</p></div>
              </div>
            ) : results.map((result, index) => (
              <SearchResultCard key={result.id} result={result} index={index} query={lastQuery} />
            ))}
          </div>
          {lastQuery && !error && !loading && diagnostics.candidateStages && <RetrievalCandidateStages stages={diagnostics.candidateStages} />}
          <SearchDebugPanel snapshot={debugSnapshot} pending={loading}/>
          {workspace?.selection.mode === 'oidc' && (
            <RetrievalRecordsPanel client={recordsClient} refreshEpoch={recordRefreshEpoch} observation={recordObservation}/>
          )}
        </section>

        <aside className={styles.panel}>
          <div className={styles.panelHeader}>
            <div><h3>检索方式</h3><p>按查询目的切换召回通道</p></div>
            <Database size={19} strokeWidth={1.6} />
          </div>
          <div className={styles.panelBody}>
            <div className={styles.strategyRail}>
              {strategies.map(({ id, label, detail, tag, icon: Icon }) => (
                <button
                  key={id}
                  className={`${styles.strategyButton} ${strategy === id ? styles.strategyButtonActive : ''}`}
                  type="button"
                  onClick={() => setStrategy(id)} disabled={loading||activeSettings||!ready}
                  aria-pressed={strategy === id}
                >
                  <span className={styles.strategyIcon}><Icon size={17} /></span>
                  <span><strong>{label}</strong><small>{detail}</small></span>
                  <span className={styles.strategyTag}>{tag}</span>
                </button>
              ))}
            </div>

            <div className={styles.diagnostics} aria-label="检索诊断">
              <Diagnostic label="运行状态" value={diagnosticStatus(diagnostics.status)} />
              <Diagnostic label="ES 模式" value={modeLabel(diagnostics.mode)} />
              <Diagnostic label="Milvus 候选" value={String(diagnostics.denseCandidateCount ?? '—')} />
              <Diagnostic label="ES 候选" value={String(diagnostics.lexicalCandidateCount ?? '—')} />
              {diagnostics.retrievalPolicy && <>
                <Diagnostic label="融合方式" value={diagnostics.retrievalPolicy.fusion.mode.toUpperCase()} />
                <Diagnostic label="阈值阶段" value={diagnostics.retrievalPolicy.threshold?.stage === 'rerank' ? '重排相关分' : diagnostics.retrievalPolicy.threshold ? '语义 cosine' : '关闭'} />
                {diagnostics.retrievalPolicy.threshold && <Diagnostic label="阈值" value={String(diagnostics.retrievalPolicy.threshold.value)} />}
                {diagnostics.retrievalPolicy.threshold?.stage === 'rerank' && <Diagnostic label="重排阈值剔除" value={String(diagnostics.rerank?.threshold?.rejectedCount ?? '—')} />}
              </>}
            </div>
            {diagnostics.failureCode && (
              <div className={styles.errorNotice}>本次检索诊断代码：{diagnostics.failureCode}</div>
            )}
            <div className={styles.sidebarNote}>
              {diagnostics.retrievalPolicy?.fusion.mode === 'weighted'
                ? 'Weighted 使用正值 cosine 与候选集最大值归一化的 BM25 加权。融合分用于本次排序，不代表绝对相似度。'
                : diagnostics.retrievalPolicy?.fusion.mode==='rrf'?'RRF 按候选排名融合。语义准入阈值只作用于 cosine，不作用于融合分。':'完成搜索后显示本次排序与阈值信息。'}
              {diagnostics.policyDigest && <p className={styles.policyDigest} title={diagnostics.policyDigest}>配置指纹 {diagnostics.policyDigest.slice(7, 19)}</p>}
            </div>
          </div>
        </aside>
      </div>
    </main>
  );
}

function BackendNode({ step, label, detail }: { step: string; label: string; detail: string }) {
  return <div className={styles.backendNode}><span>{step}</span><strong>{label}</strong><small>{detail}</small></div>;
}

function Diagnostic({ label, value }: { label: string; value: string }) {
  return <div className={styles.diagnostic}><span>{label}</span><strong>{value}</strong></div>;
}

function SearchResultCard({
  result,
  index,
  query,
}: {
  result: SearchResult;
  index: number;
  query: string;
}) {
  return (
    <article className={styles.resultItem}>
      <div className={styles.resultTopline}>
        <span className={styles.resultIndex}>{String(index + 1).padStart(2, '0')}</span>
        <h3 className={styles.resultTitle}><SearchHighlight text={result.title} ranges={result.highlights?.source} query={query} /></h3>
        <span className={styles.resultBadge}>{matchLabel(result.match)}</span>
      </div>
      <p className={styles.resultSnippet}><SearchHighlight text={result.snippet} ranges={result.highlights?.content} query={query} /></p>
      <div className={styles.resultMeta}>
        {result.page && <span>第 {result.page} 页</span>}
        {result.chunkIndex !== undefined && <span>片段 {result.chunkIndex + 1}{result.totalChunks ? ` / ${result.totalChunks}` : ''}</span>}
        <span>{result.stages?.scoreKind ?? '相关分'} {result.score.toFixed(4)}</span>
        {typeof result.rerankScore === 'number' && Number.isFinite(result.rerankScore) && <span>重排相关分 {result.rerankScore.toFixed(4)}</span>}
        <span>{result.trustLevel}</span>
        <span title={result.documentVersion}>版本 {compactVersion(result.documentVersion)}</span>
      </div>
      {result.stages && <details className={styles.scoreBreakdown}>
        <summary>查看分阶段得分</summary>
        <dl>
          <div><dt>语义 cosine</dt><dd>{result.stages.denseScore === null ? '未准入 / 未召回' : result.stages.denseScore.toFixed(4)}</dd></div>
          <div><dt>关键词 BM25</dt><dd>{result.stages.lexicalScore === null ? '未召回' : result.stages.lexicalScore.toFixed(4)}</dd></div>
          <div><dt>检索 {result.stages.scoreKind}</dt><dd>{result.stages.fusionScore.toFixed(6)}</dd></div>
        </dl>
      </details>}
    </article>
  );
}

function matchLabel(match: SearchStrategy): string {
  return { hybrid: '双通道', semantic: '语义', keyword: '关键词' }[match];
}

function diagnosticStatus(status: string | undefined): string {
  return {
    fused: '融合完成',
    shadow: '影子观测',
    degraded: '已降级',
    'dense-only': '仅语义',
    'lexical-only': '仅关键词',
    'published-view': '已发布版本',
  }[status ?? ''] ?? '等待搜索';
}

function modeLabel(mode: string | undefined): string {
  return { active: 'ACTIVE', shadow: 'SHADOW', off: 'OFF', unified: '统一发布' }[mode ?? ''] ?? '—';
}

function compactVersion(version: string): string {
  return version.startsWith('sha256:') ? version.slice(7, 15) : version.slice(0, 12);
}

