import type {LifecycleHttpState, LifecycleHttpReceipt, LifecycleHttpCleanupProof,
  LifecycleHttpCleanupResource} from '@/lib/documents/publication-lifecycle-http';
import type {PublicationStorage} from './publication-storage';

export interface LifecycleDocument {readonly documentId: string; readonly name: string}
export type LifecycleAction = 'revoke' | 'enable';
export type LifecycleState = Readonly<LifecycleHttpState>;
export type LifecycleReceipt = Readonly<Omit<LifecycleHttpReceipt, 'action'> & {action: LifecycleAction}>;
type CleanupResource = Readonly<Omit<LifecycleHttpCleanupResource, 'blockers'> & {blockers: readonly string[]}>;
export type LifecycleProof = Readonly<Omit<LifecycleHttpCleanupProof, 'resources' | 'blockers'> & {
  resources: readonly CleanupResource[]; blockers: readonly string[];
}>;
export interface LifecycleOperation {
  readonly version: 1;
  readonly requestId: string;
  readonly documentId: string;
  readonly name: string;
  readonly action: LifecycleAction;
  readonly expectedRevision: string;
  readonly createdAt: string;
}
export interface LifecycleOperationView {
  readonly operation: LifecycleOperation;
  readonly status: 'unknown' | 'pending' | 'resolved' | 'rejected';
  readonly receipt: LifecycleReceipt | null;
  readonly errorCode: string | null;
}

const PREFIX = 'rag.document-lifecycle.v1:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WORD = /^[a-z][a-z0-9_]{0,95}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const MAX_REVISION = BigInt('9223372036854775807');
const MAX_KEYS = 4096, MAX_OPERATIONS = 200, MAX_RECORD_LENGTH = 8192;
const RECEIPT_STATES = new Set(['queued', 'publishing', 'published', 'cancelled', 'failed']);
const OPERATION_KEYS = ['action', 'createdAt', 'documentId', 'expectedRevision', 'name', 'requestId', 'version'].join(',');

function invalid(context: string): never { throw new Error(`文档生命周期${context}无效，请核对原操作。`); }
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function text(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}
function documentId(value: unknown): string { if (!text(value, 256)) invalid('文档标识'); return value; }
function uuid(value: unknown): string { if (typeof value !== 'string' || !UUID.test(value)) invalid('操作标识'); return value; }
function revision(value: unknown, zero = false): string {
  if (typeof value !== 'string' || !(zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value)
    || BigInt(value) > MAX_REVISION) invalid('修订状态');
  return value;
}
function checkedOperation(input: unknown): LifecycleOperation {
  const value = object(input);
  if (!value || Object.keys(value).sort().join(',') !== OPERATION_KEYS || value.version !== 1
    || !text(value.name, 1024) || value.action !== 'enable' && value.action !== 'revoke'
    || typeof value.createdAt !== 'string' || value.createdAt.length > 64 || !Number.isFinite(Date.parse(value.createdAt))) invalid('操作标识');
  const expectedRevision = revision(value.expectedRevision);
  if (BigInt(expectedRevision) >= MAX_REVISION) invalid('操作标识');
  return Object.freeze({version: 1, requestId: uuid(value.requestId), documentId: documentId(value.documentId), name: value.name,
    action: value.action, expectedRevision, createdAt: value.createdAt});
}
function sameOperation(a: LifecycleOperation, b: LifecycleOperation): boolean { return JSON.stringify(a) === JSON.stringify(b); }
function successStatus(payload: unknown, context: string): Record<string, unknown> {
  const body = object(payload), status = object(body?.status);
  if (!body || body.success !== true || !status) invalid(context);
  return status;
}
function unknownStatus(status: Record<string, unknown>, requestId: string, context: string): boolean {
  if (status.state !== 'unknown') return false;
  if (status.requestId !== requestId || status.physicalDeletionAuthorized !== false
    || Object.keys(status).sort().join(',') !== 'physicalDeletionAuthorized,requestId,state') invalid(context);
  return true;
}

export function parseLifecycleState(payload: unknown, expectedDocumentId: string): LifecycleState {
  const original = documentId(expectedDocumentId), body = object(payload), state = object(body?.state);
  if (!body || body.success !== true || !state || state.documentId !== original || typeof state.revoked !== 'boolean' || typeof state.enabled !== 'boolean'
    || typeof state.lifecycle !== 'string' || !['active', 'deleting', 'deleted'].includes(state.lifecycle) || state.enabled && (state.revoked || state.lifecycle !== 'active')
    || state.reenableRequestId !== null && (typeof state.reenableRequestId !== 'string' || !UUID.test(state.reenableRequestId))
    || state.reenableState !== null && (typeof state.reenableState !== 'string' || !WORD.test(state.reenableState))) invalid('文档状态');
  return Object.freeze({documentId: original, headRevision: revision(state.headRevision, true), revoked: state.revoked, enabled: state.enabled,
    lifecycle: state.lifecycle as LifecycleState['lifecycle'], reenableRequestId: state.reenableRequestId as string | null,
    reenableState: state.reenableState as string | null});
}

function checkedReceipt(value: unknown, operation: LifecycleOperation): LifecycleReceipt {
  const receipt = object(value);
  if (!receipt || receipt.requestId !== operation.requestId || receipt.documentId !== operation.documentId
    || receipt.action !== operation.action || receipt.expectedRevision !== operation.expectedRevision || receipt.physicalDeletionAuthorized !== false
    || typeof receipt.enabled !== 'boolean' || receipt.action === 'revoke' && (receipt.state !== 'revoked' || receipt.enabled)
    || typeof receipt.state !== 'string' || receipt.action === 'enable' && !RECEIPT_STATES.has(receipt.state)
    || receipt.enabled && (receipt.action !== 'enable' || receipt.state !== 'published')
    || receipt.cleanupState !== null && (typeof receipt.cleanupState !== 'string' || !WORD.test(receipt.cleanupState))) invalid('操作回执');
  const nextRevision = revision(receipt.revision);
  if (BigInt(nextRevision) !== BigInt(operation.expectedRevision) + BigInt(1)) invalid('操作回执');
  return Object.freeze({requestId: operation.requestId, documentId: operation.documentId, action: operation.action,
    expectedRevision: operation.expectedRevision, revision: nextRevision, state: receipt.state as LifecycleReceipt['state'],
    enabled: receipt.enabled, cleanupState: receipt.cleanupState as string | null, physicalDeletionAuthorized: false});
}

/** Only a GET status envelope can supply an observation; a POST receipt is not
 * an authority to settle a previously unknown client operation. */
export function parseLifecycleReceipt(payload: unknown, input: LifecycleOperation): LifecycleReceipt | null {
  const operation = checkedOperation(input), status = successStatus(payload, '操作回执');
  return unknownStatus(status, operation.requestId, '操作回执') ? null : checkedReceipt(status, operation);
}

function blockers(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some(item => typeof item !== 'string' || !WORD.test(item))) invalid('清理证明');
  return Object.freeze([...value] as string[]);
}
function count(value: unknown): number { if (!Number.isSafeInteger(value) || (value as number) < 0) invalid('清理证明'); return value as number; }
export function parseLifecycleProof(payload: unknown, expectedDocumentId: string, cleanupRequestId: string): LifecycleProof | null {
  const original = documentId(expectedDocumentId), requestId = uuid(cleanupRequestId), status = successStatus(payload, '清理证明');
  if (unknownStatus(status, requestId, '清理证明')) return null;
  if (status.requestId !== requestId || status.documentId !== original || status.coverage !== 'index-resources' || status.physicalDeletionAuthorized !== false
    || !Array.isArray(status.resources) || status.resources.length > 4096) invalid('清理证明');
  const resources = status.resources.map(input => {
    const resource = object(input);
    if (!resource || typeof resource.provider !== 'string' || !['milvus', 'elasticsearch'].includes(resource.provider) || typeof resource.resourceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(resource.resourceId)
      || typeof resource.resourceName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,254}$/.test(resource.resourceName)
      || typeof resource.state !== 'string' || !WORD.test(resource.state)) invalid('清理证明');
    return Object.freeze({provider: resource.provider as CleanupResource['provider'], resourceId: resource.resourceId,
      resourceName: resource.resourceName, state: resource.state, blockers: blockers(resource.blockers), activeRoots: count(resource.activeRoots),
      retainedRoots: count(resource.retainedRoots), pins: count(resource.pins), unknownWriters: count(resource.unknownWriters)});
  });
  return Object.freeze({requestId, documentId: original, coverage: 'index-resources', physicalDeletionAuthorized: false,
    resources: Object.freeze(resources), blockers: blockers(status.blockers)});
}

function access<T>(context: string, callback: () => T): T {
  try { return callback(); } catch (cause) { throw new Error(`无法${context}文档生命周期操作记录。`, {cause}); }
}
function decode(raw: string): Record<string, unknown> {
  if (raw.length > MAX_RECORD_LENGTH) invalid('操作记录');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { invalid('操作记录'); }
  const parsed = object(value); if (!parsed) invalid('操作记录'); return parsed;
}
function view(operation: LifecycleOperation, status: LifecycleOperationView['status'], receipt: LifecycleReceipt | null = null,
  errorCode: string | null = null): LifecycleOperationView { return Object.freeze({operation, status, receipt, errorCode}); }
interface Journal {operation: LifecycleOperation; accepted: LifecycleReceipt | null; resolved: LifecycleReceipt | null; rejected: string | null; view: LifecycleOperationView}
function marker(raw: string | null, operation: LifecycleOperation, rejection = false): LifecycleReceipt | string | null {
  if (raw === null) return null;
  const value = decode(raw), storedOperation = checkedOperation(value.operation);
  if (!sameOperation(storedOperation, operation)) invalid('操作标识记录');
  if (rejection) {
    if (Object.keys(value).sort().join(',') !== 'errorCode,operation' || typeof value.errorCode !== 'string' || !ERROR_CODE.test(value.errorCode)) invalid('拒绝代码记录');
    return value.errorCode;
  }
  if (Object.keys(value).sort().join(',') !== 'operation,receipt') invalid('操作回执记录');
  return checkedReceipt(value.receipt, operation);
}
function terminal(receipt: LifecycleReceipt): boolean { return receipt.state !== 'queued' && receipt.state !== 'publishing'; }
function journal(storage: PublicationStorage, requestId: string, expected?: LifecycleOperation): Journal {
  const key = PREFIX + uuid(requestId);
  const [intent, acceptedRaw, resolvedRaw, rejectedRaw] = access('读取', () => [storage.getItem(key + ':intent'), storage.getItem(key + ':accepted'),
    storage.getItem(key + ':resolved'), storage.getItem(key + ':rejected')]);
  if (intent === null) invalid('缺失意图的操作记录');
  const operation = checkedOperation(decode(intent));
  if (operation.requestId !== requestId || expected && !sameOperation(operation, expected)) invalid('操作标识记录');
  const accepted = marker(acceptedRaw, operation) as LifecycleReceipt | null, resolved = marker(resolvedRaw, operation) as LifecycleReceipt | null;
  const rejected = marker(rejectedRaw, operation, true) as string | null;
  if (accepted && terminal(accepted) || resolved && !terminal(resolved) || rejected !== null && (accepted !== null || resolved !== null)) invalid('矛盾的操作回执记录');
  return {operation, accepted, resolved, rejected, view: resolved ? view(operation, 'resolved', resolved) : accepted ? view(operation, 'pending', accepted)
    : rejected ? view(operation, 'rejected', null, rejected) : view(operation, 'unknown')};
}

export function getLifecycleOperation(storage: PublicationStorage, input: LifecycleOperation): LifecycleOperationView {
  const operation = checkedOperation(input); return journal(storage, operation.requestId, operation).view;
}

/** An append-only record per operation keeps concurrent tabs discoverable. A
 * bounded key snapshot is required: truncating it could hide an unknown write. */
export function listLifecycleOperations(storage: PublicationStorage): readonly LifecycleOperationView[] {
  const keys = access('枚举', () => {
    if (storage.listKeys) {
      const snapshot = storage.listKeys();
      if (!Array.isArray(snapshot) || snapshot.length > MAX_KEYS || snapshot.some(key => typeof key !== 'string')) invalid('数量超出限制的操作记录');
      return [...snapshot];
    }
    const length = storage.length;
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_KEYS) invalid('数量超出限制的操作记录');
    return Array.from({length}, (_, index) => { const key = storage.key(index); if (typeof key !== 'string') invalid('枚举中的操作记录'); return key; });
  });
  const ids = new Set<string>(), seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) invalid('重复枚举的操作记录'); seen.add(key);
    if (!key.startsWith(PREFIX)) continue;
    const match = /^([0-9a-f-]{36}):(intent|accepted|resolved|rejected)$/.exec(key.slice(PREFIX.length));
    if (!match) invalid('操作日志键');
    ids.add(uuid(match[1])); if (ids.size > MAX_OPERATIONS) invalid('数量超出限制的操作记录');
  }
  return Object.freeze([...ids].sort().map(requestId => journal(storage, requestId).view));
}

export function beginLifecycleOperation(storage: PublicationStorage, input: LifecycleOperation): void {
  const operation = checkedOperation(input), existing = listLifecycleOperations(storage);
  if (existing.some(item => item.operation.requestId === operation.requestId)) throw new Error('已有相同请求的生命周期操作记录，请查询原操作。');
  if (existing.length >= MAX_OPERATIONS) invalid('数量超出限制的操作记录');
  // Recheck direct keys after discovery: another tab may have appended the
  // original intent while enumeration was in progress. Storage errors stop writes.
  const original = PREFIX + operation.requestId;
  if (access('读取', () => [':intent', ':accepted', ':resolved', ':rejected'].some(suffix => storage.getItem(original + suffix) !== null))) {
    throw new Error('已有相同请求的生命周期操作记录，请查询原操作。');
  }
  access('保存', () => storage.setItem(PREFIX + operation.requestId + ':intent', JSON.stringify(operation)));
  const persisted = journal(storage, operation.requestId, operation);
  if (persisted.view.status !== 'unknown') invalid('意图保存后的操作记录');
}

function sameTerminal(a: LifecycleReceipt, b: LifecycleReceipt): boolean {
  // enabled reflects current document visibility and cleanupState may advance.
  // Keep the first terminal observation; neither field rewrites operation proof.
  return a.requestId === b.requestId && a.documentId === b.documentId && a.action === b.action
    && a.expectedRevision === b.expectedRevision && a.revision === b.revision && a.state === b.state;
}
export function recordLifecycleReceipt(storage: PublicationStorage, input: LifecycleOperation, observed: LifecycleReceipt): LifecycleOperationView {
  const operation = checkedOperation(input), receipt = checkedReceipt(observed, operation), previous = journal(storage, operation.requestId, operation);
  if (previous.rejected) invalid('与已拒绝操作冲突的回执');
  if (previous.resolved) {
    if (terminal(receipt) && !sameTerminal(previous.resolved, receipt)) invalid('相互冲突的终态回执');
    return previous.view;
  }
  const suffix = terminal(receipt) ? ':resolved' : ':accepted';
  if (suffix === ':accepted' && previous.accepted) return previous.view;
  access('保存', () => storage.setItem(PREFIX + operation.requestId + suffix, JSON.stringify({operation, receipt})));
  return journal(storage, operation.requestId, operation).view;
}

export function recordLifecycleRejection(storage: PublicationStorage, input: LifecycleOperation, code: string): LifecycleOperationView {
  const operation = checkedOperation(input);
  if (typeof code !== 'string' || !ERROR_CODE.test(code)) invalid('拒绝代码');
  const previous = journal(storage, operation.requestId, operation);
  if (previous.accepted || previous.resolved || previous.rejected && previous.rejected !== code) invalid('与已确认回执冲突的拒绝结果');
  if (!previous.rejected) access('保存', () => storage.setItem(PREFIX + operation.requestId + ':rejected', JSON.stringify({operation, errorCode: code})));
  return journal(storage, operation.requestId, operation).view;
}
