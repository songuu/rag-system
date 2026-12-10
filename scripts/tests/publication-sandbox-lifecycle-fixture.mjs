import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PostgresPublicationLifecycleStore } from '../../src/lib/documents/publication-lifecycle.ts';
import { PostgresPublicationReenableStore } from '../../src/lib/documents/publication-reenable.ts';
import { PublicationRequestQueue } from '../../src/lib/documents/publication-request-queue.ts';
import { PostgresPublicationIntentStore } from '../../src/lib/documents/publication-runtime-publisher-intent.ts';
import { assertPublicationViewCurrent, readPublicationView, readPublicationSource, readPublicationChunk } from '../../src/lib/documents/publication-view.ts';
import { assertFreshPublishedGeneration } from './publication-sandbox-generation-contract.mjs';

/** No lifecycle/provider overrides: the same app role calls the production
 * stores, and the caller's real service creates a separate sealed generation. */
export async function runPublicationLifecycle({ owner, client, publisher, scope, actorId, job, previous,
  publishOnce, verifyPublication, verifyRetainedResources, embeddingCounts, assertWorkerIdle, setStage }) {
  const lifecycle = new PostgresPublicationLifecycleStore(client), reenables = new PostgresPublicationReenableStore(client);
  const queue = new PublicationRequestQueue(client), intents = new PostgresPublicationIntentStore(publisher);
  const snapshot = async () => (await owner.query(`select jsonb_build_object(
    'heads',(select jsonb_agg(to_jsonb(t) order by document_id) from document_publication_heads t),
    'attempts',(select jsonb_agg(to_jsonb(t) order by document_id,generation) from document_publication_attempts t),
    'seals',(select jsonb_agg(to_jsonb(t) order by document_id,generation,provider) from document_publication_provider_seals t),
    'graphs',(select jsonb_agg(to_jsonb(t) order by document_id,generation) from document_graph_publication_seals t),
    'queue',(select jsonb_agg(to_jsonb(t) order by request_id) from publication_requests t),
    'intents',(select jsonb_agg(to_jsonb(t) order by operation_id) from publication_operation_intents t),
    'withdrawals',(select jsonb_agg(to_jsonb(t) order by request_id) from document_publication_withdrawals t),
    'reenables',(select jsonb_agg(to_jsonb(t) order by request_id) from publication_reenable_requests t)
  ) as snapshot`)).rows[0].snapshot;
  const counts = embeddingCounts(), before = await snapshot(), active = await reenables.state({ scope });
  assert.equal(active.enabled, true); assert.equal(active.revoked, false);
  const withdrawal = { scope, requestId: randomUUID(), expectedRevision: active.headRevision, actorId, action: 'revoke' };
  setStage('lifecycle-withdrawal');
  await assert.rejects(lifecycle.requestWithdrawal({ ...withdrawal, requestId: randomUUID(), expectedRevision: (BigInt(active.headRevision) + 1n).toString() }), error => error.code === 'PUBLICATION_LIFECYCLE_CONFLICT');
  assert.deepEqual(await snapshot(), before);
  const withdrawn = await lifecycle.requestWithdrawal(withdrawal);
  assert.deepEqual(await lifecycle.readRequest({ scope, requestId: withdrawal.requestId }), withdrawn);
  assert.equal((await queue.result(job.id, scope)).queueState, 'cancelled');
  assert.equal((await queue.result(job.id, scope)).currentlyActive, false);
  const oldIntent = await intents.inspect(scope, previous.result.operationId);
  assert.equal(oldIntent.state, 'published'); assert.equal(oldIntent.currentlyActive, false); assert.equal(oldIntent.headRevoked, true);
  assert.equal((await readPublicationView(scope, client)).documents.length, 0);
  assert.equal((await reenables.state({ scope })).enabled, false);
  const stale = error => error.message === 'Publication view changed during retrieval.';
  const assertOldViewRejected = async () => {
    await assert.rejects(assertPublicationViewCurrent(previous.view, scope, client), stale);
    await assert.rejects(readPublicationSource(previous.view, scope.documentId, scope, client), stale);
    await assert.rejects(readPublicationChunk(previous.view, scope.documentId, 0, scope, client), stale);
  };
  await assertOldViewRejected(); await verifyRetainedResources(previous.document);
  const reenable = { scope, requestId: randomUUID(), expectedRevision: withdrawn.withdrawalRevision, actorId, accessMode: 'oidc', role: 'owner' };
  setStage('lifecycle-reenable-admission');
  const afterWithdrawal = await snapshot();
  await assert.rejects(reenables.requestReenable({ ...reenable, requestId: withdrawal.requestId }), error => error.code === 'PUBLICATION_REENABLE_CONFLICT');
  await assert.rejects(reenables.requestReenable({ ...reenable, requestId: randomUUID(), expectedRevision: active.headRevision }), error => error.code === 'PUBLICATION_REENABLE_CONFLICT');
  await owner.query('delete from rag_knowledge_members where principal_id=$1 and tenant_id=$2 and corpus_id=$3', [actorId, scope.tenantId, scope.corpusId]);
  try { await assert.rejects(reenables.requestReenable(reenable), error => error.status === 403); }
  finally { await owner.query("insert into rag_knowledge_members(principal_id,tenant_id,corpus_id,role) values($1,$2,$3,'owner')", [actorId, scope.tenantId, scope.corpusId]); }
  assert.deepEqual(await snapshot(), afterWithdrawal);
  const acceptance = await reenables.requestReenable(reenable);
  assert.equal(acceptance.enabled, false); assert.equal(acceptance.sourceGeneration, previous.document.generation);
  assert.equal((await reenables.state({ scope })).enabled, false);
  assert.equal((await queue.result(reenable.requestId, scope)).queueState, 'queued');
  assert.equal((await queue.result(reenable.requestId, scope)).currentlyActive, false);
  assert.equal((await readPublicationView(scope, client)).documents.length, 0);
  assert.deepEqual(embeddingCounts(), counts);
  const acceptedSnapshot = await snapshot();
  assert.deepEqual(await lifecycle.requestWithdrawal(withdrawal), withdrawn);
  assert.equal((await reenables.requestReenable(reenable)).enabled, false);
  assert.deepEqual(await snapshot(), acceptedSnapshot);
  const operationId = await publishOnce('lifecycle');
  setStage('lifecycle-published-readback');
  const current = await verifyPublication(reenable.requestId, operationId, 'lifecycle');
  assertFreshPublishedGeneration(previous, current);
  const enabled = await reenables.state({ scope }), receipt = await reenables.readReenableRequest({ scope, requestId: reenable.requestId });
  assert.equal(enabled.enabled, true); assert.equal(enabled.revoked, false);
  assert.equal(receipt.state, 'published'); assert.equal(receipt.enabled, false); assert.equal(receipt.currentlyEnabled, true);
  assert.equal((await intents.inspect(scope, previous.result.operationId)).currentlyActive, false);
  assert.equal((await queue.result(job.id, scope)).currentlyActive, false);
  await assertOldViewRejected();
  setStage('lifecycle-replay');
  const finalSnapshot = await snapshot();
  assert.deepEqual(await lifecycle.requestWithdrawal(withdrawal), withdrawn);
  const replay = await reenables.requestReenable(reenable); assert.equal(replay.enabled, false); assert.equal(replay.acceptedRevision, acceptance.acceptedRevision);
  assert.deepEqual(await snapshot(), finalSnapshot);
  assert.equal((await queue.result(reenable.requestId, scope)).currentlyActive, true);
  assert.equal((await reenables.state({ scope })).enabled, true);
  assert.equal((await readPublicationView(scope, client)).digest, current.view.digest);
  await readPublicationSource(current.view, scope.documentId, scope, client);
  await assertOldViewRejected(); await verifyRetainedResources(previous.document);
  assert.equal((await owner.query('select count(*)::int as n from document_publication_attempts')).rows[0].n, 2);
  assert.equal((await owner.query('select count(*)::int as n from document_publication_assets')).rows[0].n, 2);
  assert.equal((await owner.query('select count(*)::int as n from document_publication_provider_seals')).rows[0].n, 4);
  assert.equal((await owner.query('select count(*)::int as n from document_graph_publication_seals')).rows[0].n, 2);
  await assertWorkerIdle(); assert.deepEqual(embeddingCounts(), counts);
  return { generationCount: 2, withdrawalRevisionFenced: true, withdrawalQueueAndIntentInactive: true, withdrawnViewRejected: true,
    retainedPhysicalResourcesPresent: true, reenableIdentityRevisionAndAuthorizationFenced: true, reenableAcceptanceNotActive: true,
    reenableFreshResourcesAndSeals: true, reenabledQueueAndIntentActive: true, acceptanceAndLiveStatusSeparated: true,
    oldViewNotRevived: true, oldCommandsDoNotRevokeNewGeneration: true, retainedPreparationNoNewEmbedding: true };
}
