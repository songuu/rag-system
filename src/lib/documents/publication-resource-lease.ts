import type { PostgresQueryClient } from '../postgres/client';
import type { RagRetrievalScope } from '../security/retrieval-scope';
import type { PublicationView } from './publication-view';

interface ReaderPin { pinId: string }
export interface PublicationReaderReferences {
  acquireReaderPin(input: { scope: RagRetrievalScope; view: PublicationView }): Promise<ReaderPin>;
  finishReaderPin(input: { scope: RagRetrievalScope; pinId: string; outcome: 'settled' | 'unknown' }): Promise<unknown>;
}

/** Pin lifetime belongs to the dispatched work, not to an outer timeout race. */
export async function withPublicationReaderPin<T>(input: {
  scope: RagRetrievalScope; view: PublicationView; pg: PostgresQueryClient;
  signal?: AbortSignal; references?: PublicationReaderReferences;
}, work: () => Promise<T>): Promise<T> {
  input.signal?.throwIfAborted();
  const references = input.references ?? new (await import('./publication-resource-references')).PostgresPublicationResourceReferences(input.pg);
  const pin = await references.acquireReaderPin({scope:input.scope,view:input.view});
  try {
    input.signal?.throwIfAborted();
    const result = await work();
    input.signal?.throwIfAborted();
    await references.finishReaderPin({scope:input.scope,pinId:pin.pinId,outcome:'settled'});
    return result;
  } catch (error) {
    // Error/transport completion is not proof that a remote RPC has drained.
    // Unknown pins remain protective until a trusted operator reconciles them.
    try { await references.finishReaderPin({scope:input.scope,pinId:pin.pinId,outcome:'unknown'}); }
    catch {
      if (error && typeof error === 'object') {
        try { Object.defineProperty(error,'resourcePinCleanupFailed',{value:true,configurable:true}); }
        catch { /* Preserve the primary failure even when it is frozen. */ }
      }
    }
    throw error;
  }
}
