'use client';

import { useEffect } from 'react';
import Link from 'next/link';

function readErrorDigest(error: unknown): string | null {
  if (error instanceof Error && 'digest' in error && typeof error.digest === 'string' && error.digest.trim()) {
    return error.digest.trim();
  }
  return null;
}

export default function AppErrorBoundary({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const digest = readErrorDigest(error);

  useEffect(() => {
    console.error('[app-error-boundary]', digest ? { digest } : 'render-error');
  }, [error, digest]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-6 py-12 text-slate-900">
      <section className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
        <p className="text-xs font-semibold uppercase tracking-wider text-rose-600">
          页面渲染异常
        </p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">
          当前视图暂时无法显示
        </h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          页面组件在渲染过程中发生未预期错误。您可以立即重试加载当前模块，或返回知识库首页继续操作。
        </p>
        {digest ? (
          <p className="mt-4 rounded-lg bg-slate-100 px-3 py-2 font-mono text-xs text-slate-600">
            错误追踪编号：{digest}
          </p>
        ) : null}
        <div className="mt-6 flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => retry()}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800"
          >
            重试加载
          </button>
          <Link
            href="/"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
          >
            返回首页
          </Link>
        </div>
      </section>
    </main>
  );
}
