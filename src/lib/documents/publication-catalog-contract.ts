import type { DocumentCatalogItem, DocumentCatalogSummary } from './document-catalog';

/** Catalog summaries describe a bounded page, never a full retrieval view. */
export type PublicationCatalogDocument = Omit<DocumentCatalogItem, 'chunkCount'> & {
  chunkCount: number | null;
  headRevision: string | null;
};
export interface PublicationCatalogPage {
  documents: PublicationCatalogDocument[];
  page: { pageSize: number; hasMore: boolean; nextCursor: string | null };
}
export type PublicationCatalogSummary = Omit<DocumentCatalogSummary,
  'chunkCount' | 'searchableChunkCount' | 'disabledChunkCount'> & {
  chunkCount: number | null;
  searchableChunkCount: number | null;
  disabledChunkCount: number | null;
};
