'use client';

import {useLayoutEffect, useRef, useState} from 'react';
import type {PublicationRecord} from './publication-client';
import type {IngestionTaskClient, IngestionTaskSnapshot} from './ingestion-task-client';
import styles from './IngestionTasksPanel.module.css';

export interface IngestionTasksPanelProps {
  records: readonly PublicationRecord[];
  snapshots: Readonly<Record<string, IngestionTaskSnapshot>>;
  client: IngestionTaskClient;
  checking: boolean;
  disabled?: boolean;
  recoveryDisabled?: boolean;
  onRefresh: (record?: PublicationRecord) => void;
  onSnapshot: (snapshot: IngestionTaskSnapshot) => void;
  onDismiss: (requestId: string) => void;
  onNavigationBlocked?: (blocked: boolean) => void;
  onRecovered?: (parent: PublicationRecord, child: PublicationRecord) => void;
}

const labels = {
  queued: '排队中', running: '处理中', prepared: '已交接发布',
  failed: '入库失败', cancelled: '已取消', published: '已发布',
  superseded: '已被新版本替代', revoked: '已撤回', unknown: '状态待核对',
};
const lastKnownLabels: Record<PublicationRecord['phase'], string> = {
  pending: '状态待核对', unknown: '状态待核对', failed: '处理失败',
  published: '已发布', superseded: '已被新版本替代', revoked: '已撤回',
};
const pending = (record: PublicationRecord) => record.phase === 'pending' || record.phase === 'unknown';
const recoveryMessages: Record<string, string> = {
  AVAILABLE: '恢复会创建关联的新任务，原失败记录保留；提交时会再次校验原件和权限。',
  ALREADY_RETRIED: '已有关联的新任务，处理与发布状态请查看新任务。',
  INTAKE_PAUSED: '入库暂未开放，请稍后核对恢复资格。',
  NOT_FAILED: '当前任务阶段不支持从原件恢复。',
  NOT_ELIGIBLE: '该任务已有其他处理关联，暂不支持此方式恢复。',
  SOURCE_UNAVAILABLE: '保留的原件不可用，请重新选择原文件并新建任务。',
  CONFIGURATION_CHANGED: '知识库配置已变化，请重新选择原文件并新建任务。',
  MODEL_NOT_ALLOWED: '当前模型配置不支持入库，请管理员核对后再查询。',
  LIMIT_REACHED: '已达到这条任务链的恢复上限，请重新选择原文件。',
};
function rejectionMessage(code?: string): string {
  if (!code) return '恢复未受理，请重新核对原任务。';
  if (code === 'KNOWLEDGE_CONFIG_CHANGED') return recoveryMessages.CONFIGURATION_CHANGED;
  if (code === 'MODEL_NOT_ALLOWED') return recoveryMessages.MODEL_NOT_ALLOWED;
  if (code === 'INGESTION_RETRY_SOURCE_UNAVAILABLE') return recoveryMessages.SOURCE_UNAVAILABLE;
  if (code === 'INGESTION_RETRY_LIMIT') return recoveryMessages.LIMIT_REACHED;
  return '恢复未受理，请重新核对原任务与恢复资格。';
}

export default function IngestionTasksPanel({records, snapshots, client, checking, disabled = false,
  recoveryDisabled = false, onRefresh, onSnapshot, onDismiss, onNavigationBlocked, onRecovered}: IngestionTasksPanelProps) {
  const operations = useRef(new Map<string, AbortController>());
  const generation = useRef(0);
  const mounted = useRef(false);
  const callbacks = useRef({onSnapshot, onNavigationBlocked, onRecovered});
  const [, redraw] = useState(0);
  const [activity, setActivity] = useState<{client: IngestionTaskClient; ids: ReadonlySet<string>; recoveryIds: ReadonlySet<string>}>(() => ({client, ids: new Set(), recoveryIds: new Set()}));
  const [errors, setErrors] = useState<{client: IngestionTaskClient; values: Record<string, string>}>(() => ({client, values: {}}));
  useLayoutEffect(() => { callbacks.current = {onSnapshot, onNavigationBlocked, onRecovered}; });
  useLayoutEffect(() => {
    mounted.current = true;
    const activeGeneration = ++generation.current;
    const activeOperations = operations.current;
    return () => {
      mounted.current = false;
      generation.current = activeGeneration + 1;
      for (const controller of activeOperations.values()) controller.abort();
      activeOperations.clear();
      callbacks.current.onNavigationBlocked?.(false);
    };
  }, [client]);

  const rows = records.map(record => {
    let cancellation;
    let storageUnavailable = false;
    try { cancellation = client.cancellation(record); }
    catch { cancellation = {kind: 'unknown' as const, blocked: true}; storageUnavailable = true; }
    let recovery: {kind: string; blocked: boolean; supported: boolean; child?: PublicationRecord; reason?: string};
    try { recovery = typeof client.recovery === 'function' ? client.recovery(record) : {kind: 'none', blocked: false, supported: false}; }
    catch { recovery = {kind: 'corrupt', blocked: true, supported: true}; }
    const candidate = snapshots[record.requestId];
    const snapshot = candidate?.record.requestId === record.requestId && candidate.record.documentId === record.documentId
      && candidate.record.name === record.name && candidate.record.createdAt === record.createdAt ? candidate : undefined;
    const stage = cancellation.kind === 'cancelled' ? 'cancelled' : snapshot?.stage;
    const qualification = snapshot?.recovery?.parentRequestId === record.requestId ? snapshot.recovery : undefined;
    const linkedRequestId = qualification?.child?.retryRequestId ?? recovery.child?.requestId;
    const linkedCreatedAt = qualification?.child?.createdAt ?? recovery.child?.createdAt;
    const childTracked = !linkedRequestId || records.some(item => item.requestId === linkedRequestId && item.documentId === `upload:${linkedRequestId}`
      && item.name === record.name && item.createdAt === linkedCreatedAt);
    const label = stage ? labels[stage] : pending(record) ? labels.unknown : `上次记录：${lastKnownLabels[record.phase]}`;
    return {record, snapshot, cancellation, recovery, qualification, linkedRequestId, childTracked, storageUnavailable, stage, label,
      inFlight: activity.client === client && activity.ids.has(record.requestId),
      recovering: activity.client === client && activity.recoveryIds.has(record.requestId)};
  });
  const blocked = (activity.client === client && activity.ids.size > 0) || rows.some(row => row.cancellation.blocked || row.recovery.blocked);
  useLayoutEffect(() => { callbacks.current.onNavigationBlocked?.(blocked); });

  function setRowError(requestId: string, message: string) {
    setErrors(previous => ({client, values: {...(previous.client === client ? previous.values : {}), [requestId]: message}}));
  }
  function finish(requestId: string) {
    operations.current.delete(requestId);
    setActivity(previous => {
      if (previous.client !== client) return previous;
      const ids = new Set(previous.ids), recoveryIds = new Set(previous.recoveryIds);
      ids.delete(requestId); recoveryIds.delete(requestId);
      return {client, ids, recoveryIds};
    });
    redraw(value => value + 1);
  }

  async function cancel(snapshot: IngestionTaskSnapshot) {
    const record = snapshot.record;
    if (disabled || checking || operations.current.has(record.requestId) || !mounted.current) return;
    try { if (client.cancellation(record).kind !== 'none') return; }
    catch { redraw(value => value + 1); return; }
    const controller = new AbortController();
    const issuedGeneration = generation.current;
    operations.current.set(record.requestId, controller);
    setActivity(previous => ({client, ids: new Set([...(previous.client === client ? previous.ids : []), record.requestId]), recoveryIds: previous.client === client ? previous.recoveryIds : new Set()}));
    // Block navigation in the click handler, before a write can leave this scope.
    callbacks.current.onNavigationBlocked?.(true);
    setRowError(record.requestId, '');
    redraw(value => value + 1);
    try {
      const result = await client.cancel(snapshot, controller.signal);
      if (!mounted.current || issuedGeneration !== generation.current || controller.signal.aborted) return;
      if (result.snapshot) callbacks.current.onSnapshot(result.snapshot);
    } catch {
      if (mounted.current && issuedGeneration === generation.current && !controller.signal.aborted) {
        setRowError(record.requestId, '无法完成取消核对，请查询原任务状态。');
      }
    } finally {
      if (mounted.current && issuedGeneration === generation.current) {
        finish(record.requestId);
      }
    }
  }

  async function recover(snapshot: IngestionTaskSnapshot) {
    const record = snapshot.record;
    if (disabled || recoveryDisabled || checking || operations.current.has(record.requestId) || !mounted.current
      || typeof client.recover !== 'function' || typeof client.recovery !== 'function') return;
    try {
      const current = client.recovery(record);
      if (!current.supported || current.blocked || !['none', 'rejected'].includes(current.kind) || client.cancellation(record).blocked) return;
    } catch { redraw(value => value + 1); return; }
    const controller = new AbortController(), issuedGeneration = generation.current;
    operations.current.set(record.requestId, controller);
    setActivity(previous => ({client, ids: new Set([...(previous.client === client ? previous.ids : []), record.requestId]),
      recoveryIds: new Set([...(previous.client === client ? previous.recoveryIds : []), record.requestId])}));
    callbacks.current.onNavigationBlocked?.(true);
    setRowError(record.requestId, '');
    try {
      const result = await client.recover(snapshot, controller.signal);
      if (!mounted.current || issuedGeneration !== generation.current || controller.signal.aborted) return;
      if (result.outcome === 'accepted' && result.child) callbacks.current.onRecovered?.(record, result.child);
      else if (result.outcome === 'rejected') setRowError(record.requestId, rejectionMessage(result.reason));
    } catch {
      if (mounted.current && issuedGeneration === generation.current && !controller.signal.aborted) {
        setRowError(record.requestId, '无法完成恢复核对，请查询原请求；结果未确认前不要重复提交。');
      }
    } finally {
      if (mounted.current && issuedGeneration === generation.current) finish(record.requestId);
    }
  }

  if (records.length === 0) return null;
  return <section className={styles.panel} aria-label="文档发布请求">
    <div className={styles.header}>
      <div><h3>入库任务</h3><p>查看原请求的处理阶段与发布结果</p></div>
      <button type="button" className={styles.button} disabled={disabled || checking}
        onClick={() => { if (!disabled && !checking) onRefresh(); }}>查询状态</button>
    </div>
    <div className={styles.list}>
      {rows.map(({record, snapshot, cancellation, recovery, qualification, linkedRequestId, childTracked, storageUnavailable, stage, label, inFlight, recovering}) => {
        const canCancel = snapshot?.canCancel === true && (snapshot.ingestionState === 'queued' || snapshot.ingestionState === 'running');
        const canRecover = stage === 'failed' && record.phase === 'failed' && snapshot?.ingestionState === 'failed'
          && qualification?.eligibility.allowed === true && qualification.eligibility.reason === 'AVAILABLE'
          && recovery.supported && !recovery.blocked && !linkedRequestId && ['none', 'rejected'].includes(recovery.kind) && !cancellation.blocked;
        const safeCode = snapshot?.errorCode && /^[A-Z][A-Z0-9_]{0,79}$/.test(snapshot.errorCode) ? snapshot.errorCode : null;
        return <article key={record.requestId} className={styles.task} data-ingestion-task={record.requestId}>
          <div className={styles.taskHeader}><strong>{record.name}</strong><span className={styles.badge} data-stage={stage ?? 'unknown'}>{label}</span></div>
          {stage === 'prepared' ? <p className={styles.detail}>任务已交接发布，当前阶段不能取消；发布完成前仍不可检索。</p> : null}
          {stage === 'failed' ? <p className={styles.detail}>{qualification ? recoveryMessages[qualification.eligibility.reason] : '请先核对原请求与恢复资格。需要重新上传时，请选择文件并新建任务。'}</p> : null}
          {stage === 'failed' && typeof client.recovery === 'function' && !recovery.supported ? <p className={styles.detail}>{recovery.reason === 'IDENTITY_REQUIRED'
            ? '缺少可核对的账号身份，当前仅可查询任务状态。' : '此浏览器暂不支持安全恢复，可继续查询任务状态。'}</p> : null}
          {linkedRequestId ? <div className={styles.association} aria-label={`${record.name} 的恢复关联`}>
            <span>{qualification?.child ? '已核对关联，原失败记录已保留' : '上次记录的恢复关联，原失败记录已保留'}</span><span>新任务 ID：<code>{linkedRequestId}</code></span>
            {!childTracked ? <p className={styles.detail}>新任务已确认，尚未保存到任务列表。请恢复存储或清理已完成记录后核对原请求。</p> : null}
          </div> : null}
          {safeCode ? <p className={styles.error}>错误代码：<code>{safeCode}</code></p> : null}
          <details className={styles.identity}><summary>请求记录</summary><dl>
            <dt>请求 ID</dt><dd>{record.requestId}</dd><dt>文档 ID</dt><dd>{record.documentId}</dd>
            <dt>创建时间</dt><dd><time dateTime={record.createdAt}>{record.createdAt}</time></dd>
          </dl></details>
          {inFlight ? <p className={styles.notice} role="status">{recovering ? '正在受理恢复并核对新任务…' : '正在取消并核对原任务状态…'}</p> : recovery.blocked ? <p className={styles.notice} role="status">
            {recovery.kind === 'corrupt' ? '恢复记录无法可靠读取，请恢复浏览器存储后核对原请求。' : '恢复结果尚未确认，请核对原请求；核对前不能重复恢复、移除或切换知识库。'}
          </p> : cancellation.blocked ? <p className={styles.notice} role="status">
            {storageUnavailable ? '无法读取本地取消记录，请恢复浏览器存储后核对原任务。' : '取消结果尚未确认，请查询原任务状态；核对前不能再次取消或切换知识库。'}
          </p> : null}
          {errors.client === client && errors.values[record.requestId] ? <p className={styles.error} role="alert">{errors.values[record.requestId]}</p> : null}
          <div className={styles.actions}>
            <button type="button" className={styles.button} disabled={disabled || checking || inFlight}
              aria-label={`核对 ${record.name} 的任务状态`} onClick={() => { if (!disabled && !checking && !inFlight) onRefresh(record); }}>核对状态</button>
            {canRecover && snapshot ? <button type="button" className={`${styles.button} ${styles.recover}`} disabled={disabled || recoveryDisabled || checking || inFlight}
              aria-label={`恢复 ${record.name}，创建关联新任务`} onClick={() => void recover(snapshot)}>重试（创建新任务）</button> : null}
            {canCancel && snapshot ? <button type="button" className={`${styles.button} ${styles.cancel}`} disabled={disabled || checking || inFlight || cancellation.kind !== 'none' || recovery.blocked}
              aria-label={`取消 ${record.name} 的入库任务`} onClick={() => void cancel(snapshot)}>取消任务</button> : null}
            {!pending(record) && !cancellation.blocked && !recovery.blocked && childTracked && !inFlight ? <button type="button" className={styles.button} disabled={disabled}
              aria-label={`移除 ${record.name} 的发布记录`} onClick={() => { if (!disabled) onDismiss(record.requestId); }}>移除记录</button> : null}
          </div>
        </article>;
      })}
    </div>
    <p className={styles.footer}>受理后的任务会继续处理。结果未确认时，请查询原请求，不要重复提交同一文档。</p>
  </section>;
}
