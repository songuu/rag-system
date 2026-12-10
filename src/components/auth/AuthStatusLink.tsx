'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

export default function AuthStatusLink() {
  const [session, setSession] = useState<{ enabled: boolean; authenticated: boolean } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/rag-api/auth/session', { cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(value => { if (!controller.signal.aborted) setSession(value); })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  if (!session?.enabled) return null;
  return <Link href="/auth" prefetch={false} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600">
    {session.authenticated ? '账号与凭据' : '登录'}
  </Link>;
}
