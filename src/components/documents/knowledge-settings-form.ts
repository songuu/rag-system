import {parsePublicationRetrievalPolicy} from '../../lib/documents/publication-retrieval-policy';
import {parseMetadataFields,parseDeclaredMetadataFilters} from '../../lib/documents/metadata-form-contract';
import type {KnowledgeSettingsConfiguration} from './knowledge-settings-client';

export interface KnowledgeSettingsDraft {
  strategy: string;
  topK: string;
  denseCandidateK: string;
  lexicalCandidateK: string;
  answerModel: string;
  contextTokenBudget: string;
  maxOutputTokens: string;
  thresholdStage: string;
  thresholdValue: string;
}
const invalid=()=>new Error('知识库配置无效，请重新读取后核对。');
const object=(value:unknown):Record<string,unknown>=>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;};
function integer(value:string,min:number,max:number):number {
  if(!/^(0|[1-9][0-9]*)$/.test(value))throw new Error('配置预算需要填写整数。');
  const number=Number(value);
  if(!Number.isSafeInteger(number)||number<min||number>max)throw new Error(`配置预算需在 ${min}–${max} 之间。`);
  return number;
}
function model(value:unknown):string {
  if(typeof value!=='string'||value.length>256||!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value)||value.includes('://'))throw new Error('回答模型名称无效，请使用实例允许的模型。');
  return value;
}
export function knowledgeConfigurationDraft(configuration:unknown):KnowledgeSettingsDraft {
  const base=object(configuration),retrieval=object(base.retrieval),answer=object(base.answer);
  if(!['semantic','keyword','hybrid'].includes(String(retrieval.strategy)))throw invalid();
  if(typeof retrieval.topK!=='number'||!Number.isSafeInteger(retrieval.topK)||retrieval.topK<1||retrieval.topK>50)throw invalid();
  const policy=parsePublicationRetrievalPolicy(retrieval.policy,retrieval.topK);
  if(typeof answer.contextTokenBudget!=='number'||typeof answer.maxOutputTokens!=='number')throw invalid();
  const draft={strategy:String(retrieval.strategy),topK:String(retrieval.topK),denseCandidateK:String(policy.denseCandidateK),lexicalCandidateK:String(policy.lexicalCandidateK),
    answerModel:model(answer.model),contextTokenBudget:String(answer.contextTokenBudget),maxOutputTokens:String(answer.maxOutputTokens),
    thresholdStage:policy.threshold?.stage??'none',thresholdValue:policy.threshold?String(policy.threshold.value):''};
  integer(draft.contextTokenBudget,512,32000);integer(draft.maxOutputTokens,128,1024);
  return draft;
}
/** Edit only executable query/answer fields; index and metadata recipes remain intact. */
export function buildKnowledgeConfiguration(configuration:unknown,draft:KnowledgeSettingsDraft):KnowledgeSettingsConfiguration {
  const encoded=JSON.stringify(configuration);
  if(typeof encoded!=='string'||new TextEncoder().encode(encoded).byteLength>32*1024)throw new Error('配置超过32KiB，请减少配置内容。');
  const base=object(JSON.parse(encoded)),retrieval=object(base.retrieval),answer=object(base.answer),previous=object(retrieval.policy),metadata=object(base.metadata);
  const fields=parseMetadataFields(metadata.fields),filter=parseDeclaredMetadataFilters(metadata.filter,fields);
  const topK=integer(draft.topK,1,50),denseCandidateK=integer(draft.denseCandidateK,topK,100),lexicalCandidateK=integer(draft.lexicalCandidateK,topK,100);
  if(!['semantic','keyword','hybrid'].includes(draft.strategy))throw new Error('检索策略不在当前支持范围内。');
  if(!['none','dense','rerank'].includes(draft.thresholdStage))throw new Error('阈值阶段无效。');
  const policy={...previous};delete policy.threshold;
  let threshold:{stage:'dense'|'rerank';value:number}|undefined;
  if(draft.thresholdStage!=='none') {
    const stage=draft.thresholdStage;if(stage!=='dense'&&stage!=='rerank')throw new Error('阈值阶段无效。');
    if(!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(draft.thresholdValue))throw new Error('请填写有效的阶段阈值。');
    const value=Number(draft.thresholdValue);
    if(!Number.isFinite(value)||draft.thresholdStage==='dense'&&(value< -1||value>1))throw new Error('向量阈值需在 -1 到 1 之间。');
    if(draft.thresholdStage==='rerank'&&object(retrieval.rerank).enabled!==true)throw new Error('重排阈值需要先启用可用的重排模型。');
    threshold={stage,value};
  }
  const parsed=parsePublicationRetrievalPolicy({...policy,denseCandidateK,lexicalCandidateK,...(threshold?{threshold}:{})},topK);
  return {...base,metadata:{...metadata,fields,filter},retrieval:{...retrieval,strategy:draft.strategy,topK,policy:parsed},answer:{...answer,model:model(draft.answerModel),
    contextTokenBudget:integer(draft.contextTokenBudget,512,32000),maxOutputTokens:integer(draft.maxOutputTokens,128,1024)}};
}
export function knowledgePreparationBlocker(configuration:unknown):string {
  try {
    const base=object(configuration),ingestion=object(base.ingestion),embedding=object(base.embedding),answer=object(base.answer),retrieval=object(base.retrieval),rerank=object(retrieval.rerank);
    const digest=(value:unknown)=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
    if(!digest(ingestion.parserRevision))return '请先初始化配置草稿，准备当前解析器身份。';
    if(embedding.provider!=='ollama'||typeof embedding.model!=='string'||!/^rag-publication-[a-f0-9]{64}(?::latest)?$/.test(embedding.model)||!digest(embedding.revision)) {
      return '请先初始化配置草稿，核对已准备的发布嵌入模型身份。';
    }
    if(answer.outputMode!=='validated'||answer.promptVersion!=='milvus-answer/v1'
      ||ingestion.ocrEnabled===true&&ingestion.parser!=='docling'
      ||rerank.enabled===true&&!['siliconflow','cohere','voyage'].includes(String(rerank.provider)))return '草稿包含当前发布模式不支持的配置，请核对后再激活。';
    return '';
  }catch{return '配置响应不完整，请重新读取后核对。';}
}
