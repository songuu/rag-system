'use client';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { MetadataSchema } from '@/lib/documents/metadata-form-contract';
import KnowledgeBaseSettings from './KnowledgeBaseSettings';
import KnowledgeMetadataSettings from './KnowledgeMetadataSettings';
type Operation = 'initialize' | 'import' | 'save' | 'activate';
interface Props { schema: MetadataSchema | null; disabled?: boolean;
  fetcher?: typeof globalThis.fetch; onNavigationBlocked?: (blocked: boolean) => void;
  onWritesLocked: (operation: Operation) => void; onResolved: (message: string, refresh?: boolean) => void }
type Owner = 'configuration' | 'metadata';
interface WriteLock { owner: Owner; scope: string; schema: MetadataSchema }
export default function KnowledgeSettingsPanels(props: Props) {
  const { schema, disabled, fetcher, onNavigationBlocked, onWritesLocked, onResolved } = props;
  const [lock, setLock] = useState<WriteLock | null>(null);
  const held = useRef<WriteLock | null>(null);
  const guards = useRef({ configuration: false, metadata: false });
  const navigationListener = useRef(onNavigationBlocked);
  const reportNavigation = useCallback(() => {
    navigationListener.current?.(Boolean(held.current) || guards.current.configuration || guards.current.metadata);
  }, []);
  useLayoutEffect(() => { navigationListener.current = onNavigationBlocked; reportNavigation(); }, [onNavigationBlocked, reportNavigation]);
  const [epochs, setEpochs] = useState({ configuration: 0, metadata: 0 });
  const scope = schema?.enabled ? JSON.stringify(schema.scope) : null;
  const bindingScope = scope ?? lock?.scope ?? null;
  const currentScope = useRef(scope), lastScope = useRef(scope);
  useLayoutEffect(() => {
    if (scope === null) return;
    currentScope.current = scope;
    if (lastScope.current !== scope) {
      lastScope.current = scope;
      guards.current = { configuration: false, metadata: false };
      if (held.current) {
        held.current = null; setLock(null);
        onResolved('当前知识库已变化，请读取当前配置；原操作不会自动重发。', false);
      }
      reportNavigation();
    }
  }, [scope, onResolved, reportNavigation]);
  const begin = useCallback((owner: Owner, operation: Operation) => {
    if (disabled || held.current || !scope || currentScope.current !== scope || !schema) {
      throw new Error('另一个配置操作仍在进行，请先核对其结果。');
    }
    const selected = { owner, scope, schema };
    held.current = selected; setLock(selected);
    reportNavigation();
    onWritesLocked(operation);
  }, [disabled, schema, onWritesLocked, scope, reportNavigation]);
  const finish = useCallback((owner: Owner, message: string, refresh?: boolean) => {
    if (currentScope.current !== bindingScope) return;
    const active = held.current;
    if (!active) { if (refresh) onResolved(message, true); return; }
    if (active.owner !== owner || active.scope !== bindingScope) return;
    held.current = null; setLock(null);
    reportNavigation();
    const other = owner === 'configuration' ? 'metadata' : 'configuration';
    setEpochs(previous => ({ ...previous, [other]: previous[other] + 1 }));
    onResolved(message, refresh);
  }, [bindingScope, onResolved, reportNavigation]);
  const updateNavigation = useCallback((owner: Owner, blocked: boolean) => {
    if (currentScope.current !== bindingScope) return;
    guards.current[owner] = blocked; reportNavigation();
  }, [bindingScope, reportNavigation]);
  const configurationNavigation = useCallback((blocked: boolean) => updateNavigation('configuration', blocked), [updateNavigation]);
  const metadataNavigation = useCallback((blocked: boolean) => updateNavigation('metadata', blocked), [updateNavigation]);
  const startConfiguration = useCallback((operation: Operation) => begin('configuration', operation), [begin]);
  const startMetadata = useCallback((operation: 'save' | 'activate') => begin('metadata', operation), [begin]);
  const finishConfiguration = useCallback((message: string, refresh?: boolean) => finish('configuration', message, refresh), [finish]);
  const finishMetadata = useCallback((message: string, refresh?: boolean) => finish('metadata', message, refresh), [finish]);
  // An unrelated active-schema refresh must not destroy a pending/unknown
  // mutation ticket. The owner can still read the latest server head itself.
  const selectedSchema = lock && (scope === null || lock.scope === scope) ? lock.schema : schema;
  return <>
    <KnowledgeBaseSettings schema={selectedSchema} disabled={disabled || lock?.owner === 'metadata'} refreshKey={epochs.configuration}
      fetcher={fetcher} onNavigationBlocked={configurationNavigation} onWritesLocked={startConfiguration} onResolved={finishConfiguration}/>
    <KnowledgeMetadataSettings schema={selectedSchema} disabled={disabled || lock?.owner === 'configuration'} refreshKey={epochs.metadata}
      fetcher={fetcher} onNavigationBlocked={metadataNavigation} onWritesLocked={startMetadata} onResolved={finishMetadata}/>
  </>;
}
