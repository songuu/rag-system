export type PublicationStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'> & {
  /** A single namespace snapshot avoids repeatedly scanning physical storage. */
  listKeys?(): readonly string[];
};
export interface PublicationStorageIdentity { principalId: string; tenantId: string; corpusId: string }

const SAFE_IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SCOPED_PREFIX = 'rag.document-publication.v3:';

function identityNamespace(input: PublicationStorageIdentity): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('发布记录身份无效。');
  const checked = (value: unknown, field: keyof PublicationStorageIdentity): string => {
    if (typeof value !== 'string' || !SAFE_IDENTITY.test(value)) throw new Error(`发布记录身份字段 ${field} 无效。`);
    return value;
  };
  const identity = Object.freeze({
    principalId: checked(input.principalId, 'principalId'),
    tenantId: checked(input.tenantId, 'tenantId'),
    corpusId: checked(input.corpusId, 'corpusId'),
  });
  return SCOPED_PREFIX + encodeURIComponent(JSON.stringify([identity.principalId, identity.tenantId, identity.corpusId])) + ':';
}

function physicalKey(namespace: string, key: string): string {
  // JSON also escapes lone surrogates; arbitrary logical keys cannot escape or
  // collide with the independently encoded identity tuple.
  return namespace + JSON.stringify(String(key));
}

function logicalKey(namespace: string, physical: string | null): string | null {
  if (typeof physical !== 'string' || !physical.startsWith(namespace)) return null;
  try {
    const logical: unknown = JSON.parse(physical.slice(namespace.length));
    return typeof logical === 'string' && physicalKey(namespace, logical) === physical ? logical : null;
  } catch { return null; }
}

function logicalKeys(storage: PublicationStorage, namespace: string): string[] {
  const keys: string[] = [];
  const length = storage.length;
  for (let index = 0; index < length; index++) {
    const key = logicalKey(namespace, storage.key(index));
    if (key !== null) keys.push(key);
  }
  return keys;
}

function access<T>(operation: string, callback: () => T): T {
  try { return callback(); } catch (cause) {
    throw new Error(`无法${operation}当前知识库的本地发布记录。`, { cause });
  }
}

/** Namespace only; callers still obtain identity and authorization from the
 * current session. Unowned v1/v2 entries stay outside this view because their
 * original account and corpus cannot safely be inferred. */
export function createScopedPublicationStorage(storage: PublicationStorage, identity: PublicationStorageIdentity): PublicationStorage {
  const namespace = identityNamespace(identity);
  return Object.freeze({
    listKeys() { return access('枚举', () => Object.freeze(logicalKeys(storage, namespace))); },
    get length() { return access('枚举', () => logicalKeys(storage, namespace).length); },
    key(index: number) {
      if (!Number.isInteger(index) || index < 0) return null;
      return access('枚举', () => logicalKeys(storage, namespace)[index] ?? null);
    },
    getItem(key: string) { return access('读取', () => storage.getItem(physicalKey(namespace, key))); },
    setItem(key: string, value: string) { access('保存', () => storage.setItem(physicalKey(namespace, key), String(value))); },
    removeItem(key: string) { access('移除', () => storage.removeItem(physicalKey(namespace, key))); },
  });
}

export function publicationStorageEventMatches(identity: PublicationStorageIdentity, key: string | null): boolean {
  const namespace = identityNamespace(identity);
  return key === null || logicalKey(namespace, key) !== null;
}
