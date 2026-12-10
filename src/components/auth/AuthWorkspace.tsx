'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ragAuthFetch as fetch } from '@/lib/security/auth-client';

type KnowledgeAccess = { tenantId: string; corpusId: string; role: string };
type Session = { enabled: boolean; authenticated: boolean; principal?: { id: string; displayName?: string }; knowledgeBases?: KnowledgeAccess[] };
type Credential = { id: string; tenantId: string; corpusId: string; role: string; expiresAt: string; revokedAt: string | null };
const ROLE_LABELS: Record<string, string> = { viewer: '只读', member: '成员', admin: '管理员', owner: '所有者' };
const control = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-blue-600';

export default function AuthWorkspace() {
  const [session, setSession] = useState<Session | null>(null);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [selected, setSelected] = useState('');
  const [issuedToken, setIssuedToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const actorRef = useRef<string | null>(null);
  const refreshVersion = useRef(0);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const version = ++refreshVersion.current;
    const current = () => !signal?.aborted && version === refreshVersion.current;
    try {
      const response = await fetch('/rag-api/auth/session', { cache: 'no-store', signal });
      if (!current()) return;
      if (!response.ok) throw new Error('暂时无法读取登录状态，请稍后重试。');
      const value = await response.json() as Session;
      if (!current()) return;
      const nextActor = value.authenticated && typeof value.principal?.id === 'string' ? value.principal.id : null;
      if (nextActor !== actorRef.current || !nextActor) {
        actorRef.current = nextActor;
        setIssuedToken(''); setCredentials([]); setSelected('');
      }
      if (value.authenticated && !nextActor) {
        setSession({ enabled: true, authenticated: false });
        throw new Error('无法确认当前账号，请重新登录。');
      }
      setSession(value);
      if (value.authenticated) {
        const list = await fetch('/rag-api/auth/credentials', { cache: 'no-store', signal });
        if (!current()) return;
        if (!list.ok) throw new Error('暂时无法读取 API 凭据。');
        const body = await list.json() as { credentials: Credential[] };
        if (!current()) return;
        setCredentials(body.credentials);
        const choices = (value.knowledgeBases ?? []).map(item => `${item.tenantId}/${item.corpusId}`);
        setSelected(previous => choices.includes(previous) ? previous : choices[0] ?? '');
      }
    } finally {
      if (current()) setChecking(false);
    }
  }, []);

  useEffect(() => {
    let controller = new AbortController();
    const load = () => {
      const signal = controller.signal;
      void refresh(signal).catch(reason => { if (!signal.aborted) setError(reason instanceof Error ? reason.message : '读取账号失败。'); });
    };
    const recheck = () => {
      controller.abort(); controller = new AbortController();
      setIssuedToken(''); setCredentials([]); setSelected(''); setSession(null); setChecking(true);
      load();
    };
    const visible = () => { if (document.visibilityState === 'visible') recheck(); };
    load();
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', visible);
    return () => {
      controller.abort(); refreshVersion.current += 1;
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refresh]);

  async function act(operation: () => Promise<void>) {
    setBusy(true); setError('');
    try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败，请重试。'); }
    finally { setBusy(false); }
  }
  async function createCredential() {
    const actor = actorRef.current;
    const version = refreshVersion.current;
    const [tenantId, corpusId] = selected.split('/');
    const response = await fetch('/rag-api/auth/credentials', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantId, corpusId, role: 'viewer', expiresInSeconds: 7 * 86_400 }) });
    if (!response.ok) throw new Error('创建凭据失败，请确认当前知识库权限。');
    const body = await response.json() as { token: string };
    if (actor !== actorRef.current || version !== refreshVersion.current) throw new Error('账号状态已变化，请重新操作。');
    setIssuedToken(body.token);
    await refresh();
  }

  return <main className="mx-auto max-w-3xl space-y-6 px-5 py-10 text-slate-900">
    <Link href="/" className="text-sm text-blue-700 hover:underline">← 返回知识库</Link>
    <header><h1 className="text-2xl font-semibold">账号与 API 凭据</h1><p className="mt-2 text-sm text-slate-500">查看当前知识库权限，创建或撤销自己的访问凭据。</p></header>
    {error ? <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p> : null}
    {!session ? <p role="status">正在读取账号…</p> : !session.enabled ? <p>此环境未启用账号登录。</p> : !session.authenticated ?
      <a href="/rag-api/auth/login" className="inline-flex rounded-lg bg-blue-700 px-5 py-2.5 font-medium text-white hover:bg-blue-800">登录账号</a> : <>
        <section className="flex items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5">
          <div><h2 className="font-medium">{session.principal?.displayName || '已登录'}</h2><p className="mt-1 text-sm text-slate-500">退出后，此浏览器会话立即失效。</p></div>
          <button type="button" disabled={busy || checking} className={control} onClick={() => void act(async () => {
            const response = await fetch('/rag-api/auth/logout', { method: 'POST' });
            if (!response.ok) throw new Error('退出失败，请稍后重试。');
            setIssuedToken(''); await refresh();
          })}>退出登录</button>
        </section>
        <section className="rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="font-medium">可访问的知识库</h2>
          {session.knowledgeBases?.length ? <ul className="mt-3 divide-y divide-slate-100">{session.knowledgeBases.map(item => <li key={`${item.tenantId}/${item.corpusId}`} className="flex items-center justify-between gap-3 py-3 text-sm"><span>{item.corpusId}<span className="ml-2 text-slate-400">{item.tenantId}</span></span><span>{ROLE_LABELS[item.role] || item.role}</span></li>)}</ul> : <p className="mt-3 text-sm text-slate-500">尚未获得知识库权限，请联系管理员。</p>}
        </section>
        <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5">
          <div><h2 className="font-medium">API 凭据</h2><p className="mt-1 text-sm text-slate-500">新凭据仅允许查询所选知识库，7 天后过期；完整凭据只在创建时显示。</p></div>
          <div className="flex flex-wrap gap-3"><label className="flex flex-1 items-center gap-2 text-sm">知识库<select aria-label="凭据所属知识库" className={control + ' min-w-0 flex-1'} value={selected} onChange={event => setSelected(event.target.value)}>{session.knowledgeBases?.map(item => <option key={`${item.tenantId}/${item.corpusId}`} value={`${item.tenantId}/${item.corpusId}`}>{item.corpusId}</option>)}</select></label><button type="button" disabled={busy || checking || !selected} className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50" onClick={() => void act(createCredential)}>创建只读凭据</button></div>
          {issuedToken ? <div className="rounded-lg bg-amber-50 p-4"><label className="block text-sm font-medium text-amber-900">请保存此凭据，关闭后无法再次查看<input aria-label="新 API 凭据" readOnly value={issuedToken} className="mt-2 w-full rounded border border-amber-200 bg-white p-2 font-mono text-xs" /></label><button type="button" className="mt-2 text-xs text-amber-900 underline" onClick={() => setIssuedToken('')}>已保存，隐藏凭据</button></div> : null}
          <ul className="divide-y divide-slate-100">{credentials.map(item => <li key={item.id} className="flex items-center justify-between gap-3 py-3 text-sm"><div><span>{item.corpusId}</span><p className="mt-1 text-xs text-slate-500">{item.id.slice(-8)} · {item.revokedAt ? '已撤销' : `到期 ${new Date(item.expiresAt).toLocaleString('zh-CN')}`}</p></div><button type="button" disabled={busy || checking || Boolean(item.revokedAt)} className={control} onClick={() => void act(async () => {
            const response = await fetch('/rag-api/auth/credentials/' + encodeURIComponent(item.id), { method: 'DELETE' });
            if (!response.ok) throw new Error('撤销失败，请稍后重试。');
            setIssuedToken(''); await refresh();
          })}>撤销</button></li>)}</ul>
        </section>
      </>}
  </main>;
}
