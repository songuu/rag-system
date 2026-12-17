'use client';

function readErrorDigest(error: unknown): string | null {
  if (error instanceof Error && 'digest' in error && typeof error.digest === 'string' && error.digest.trim()) {
    return error.digest.trim();
  }
  return null;
}

export default function GlobalErrorBoundary({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const digest = readErrorDigest(error);

  return (
    <html lang="zh-CN">
      <body className="flex min-h-screen items-center justify-center bg-slate-50 px-6 py-12 font-sans text-slate-900">
        <title>系统渲染异常 - RAG 知识库系统</title>
        <main className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wider text-rose-600">
            根布局异常
          </p>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">
            应用容器暂时不可用
          </h1>
          <p className="mt-3 text-sm leading-6 text-slate-600">
            应用在初始化根布局时发生异常。点击下方按钮重新加载页面；若问题持续，请记录追踪编号并联系管理员。
          </p>
          {digest ? (
            <p className="mt-4 rounded-lg bg-slate-100 px-3 py-2 font-mono text-xs text-slate-600">
              错误追踪编号：{digest}
            </p>
          ) : null}
          <div className="mt-6 flex gap-3">
            <button
              type="button"
              onClick={() => retry()}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800"
            >
              重新加载
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
