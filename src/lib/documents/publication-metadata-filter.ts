import {parseKnowledgeMetadataFilter, type MetadataFilter, type MetadataField} from '../knowledge/config-schema';
import type {PublishedDocumentView} from './publication-view';
import {canonicalJson,canonicalJsonSha256} from '../rag/eval/canonical-json';
import {parseUnresolvedMetadataFilter} from './metadata-filter-contract';
import {KnowledgeConfigError} from '../knowledge/config-store';

export type PublicationMetadataFilter = MetadataFilter[];

/** Only the frozen schema can authorize custom filter fields. */
export const parsePublicationMetadataFilter = parseKnowledgeMetadataFilter;
export function parseRequestedPublicationMetadataFilter(value:unknown):PublicationMetadataFilter {
  try{return parseUnresolvedMetadataFilter(JSON.parse(canonicalJson(value)));}
  catch(cause){throw new KnowledgeConfigError('KNOWLEDGE_CONFIG_INVALID',cause);}
}

export function resolvePublicationMetadataFilter(defaults:unknown=[],requested:unknown=[],fields:readonly MetadataField[]=[]):PublicationMetadataFilter {
  return parsePublicationMetadataFilter([...parsePublicationMetadataFilter(defaults,fields),...parsePublicationMetadataFilter(requested,fields)],fields);
}

export const publicationMetadataFilterDigest=(filters:PublicationMetadataFilter,fields:readonly MetadataField[]=[])=>
  'sha256:'+canonicalJsonSha256(fields.length?['publication-metadata-filter/v2',fields,parsePublicationMetadataFilter(filters,fields)]
    :['publication-metadata-filter/v1',parsePublicationMetadataFilter(filters)]);

export function matchesPublicationMetadataFilter(
  document: Pick<PublishedDocumentView,'originalName'|'sourceKind'|'createdAt'|'documentMetadata'>,
  chunk: {page?:number}, filters: readonly MetadataFilter[],fields:readonly MetadataField[]=[],
): boolean {
  return filters.every(filter=>{
    const actual: string|number|boolean|null|undefined = filter.field==='filename'?document.originalName
      :filter.field==='file_type'?document.sourceKind:filter.field==='uploaded_at'?document.createdAt
      :filter.field==='page_number'?chunk.page:document.documentMetadata?.[filter.field];
    // Missing provenance is not evidence of a null value and never matches.
    if(actual===undefined)return false;
    const values=filter.operator==='in'?filter.value as Array<string|number|boolean|null>:[filter.value];
    return values.some(value=>value===null||actual===null?value===actual
      :filter.field==='uploaded_at'||fields.some(field=>field.name===filter.field&&field.type==='date')
      ? typeof value==='string'&&typeof actual==='string'&&Number.isFinite(Date.parse(actual))&&Date.parse(value)===Date.parse(actual)
      : value===actual);
  });
}
