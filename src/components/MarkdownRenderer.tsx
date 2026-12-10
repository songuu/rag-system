'use client';

import React, { useEffect, useId, useState } from 'react';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import rehypeSlug from 'rehype-slug';
import rehypeAutolinkHeadings from 'rehype-autolink-headings';

interface MarkdownRendererProps {
  content: string;
}

const BLOG_GUIDE_FILES = new Set([
  'ADAPTIVE_ENTITY_RAG_GUIDE.md',
  'AGENTIC_RAG_GUIDE.md',
  'CONTEXT_MANAGEMENT_GUIDE.md',
  'CONTEXTUAL_RETRIEVAL_GUIDE.md',
  'CONVERSATION_EXPANSION_GUIDE.md',
  'DOMAIN_VECTORS_GUIDE.md',
  'ENV_CONFIG_GUIDE.md',
  'INTENT_DISTILLATION_GUIDE.md',
  'LANGCHAIN_LANGGRAPH_GUIDE.md',
  'LANGSMITH_LATEST_GUIDE.md',
  'MILVUS_CONFIG_GUIDE.md',
  'MILVUS_INTEGRATION_GUIDE.md',
  'MODEL_SWITCHING_IN_SYSTEMINFO_GUIDE.md',
  'NEXTJS_RAG_SYSTEM.md',
  'OLLAMA_MODEL_MANAGEMENT_GUIDE.md',
  'QUERY_EXPANSION_GUIDE.md',
  'REASONING_RAG_GUIDE.md',
  'SELF_CORRECTIVE_RAG_GUIDE.md',
  'SELF_RAG_GUIDE.md',
  'TRACE_TRIE_SYSTEM.md',
]);

let mermaidInitialized = false;

function MermaidDiagram({ chart }: { chart: string }) {
  const rawId = useId();
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const renderId = `mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    void import('mermaid')
      .then(async (mod) => {
        const mermaid = mod.default;
        if (!mermaidInitialized) {
          mermaid.initialize({
            startOnLoad: false,
            theme: 'neutral',
            securityLevel: 'strict',
          });
          mermaidInitialized = true;
        }
        const { svg: rendered } = await mermaid.render(renderId, chart);
        if (active) {
          setSvg(rendered);
          setFailed(false);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [chart, rawId]);

  if (failed) {
    return (
      <pre className="overflow-x-auto rounded-xl bg-gray-900 p-4 text-sm text-gray-100">
        <code>{chart}</code>
      </pre>
    );
  }

  if (!svg) {
    return (
      <div className="my-6 rounded-xl border border-gray-200 bg-gray-50 p-4 text-center text-sm text-gray-500">
        正在渲染流程图…
      </div>
    );
  }

  return (
    <div
      className="my-6 flex justify-center overflow-x-auto rounded-xl border border-gray-200 bg-white p-4 shadow-sm"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function resolveBlogHref(href: string | undefined): { kind: 'link'; href: string; external?: boolean } | { kind: 'repo-doc'; path: string } {
  if (!href) return { kind: 'link', href: '#' };
  if (/^(https?:|mailto:|#)/i.test(href) || href.startsWith('/')) {
    return { kind: 'link', href, external: /^https?:/i.test(href) };
  }
  const [rawPath, hash] = href.split('#');
  const cleaned = rawPath.replace(/^\.\//, '');
  if (BLOG_GUIDE_FILES.has(cleaned)) {
    const slug = cleaned.replace(/\.md$/i, '').toLowerCase().replace(/_/g, '-');
    return { kind: 'link', href: `/blog/${slug}${hash ? `#${hash}` : ''}` };
  }
  if (/\.md$/i.test(cleaned)) {
    return { kind: 'repo-doc', path: href };
  }
  return { kind: 'link', href };
}

export default function MarkdownRenderer({ content }: MarkdownRendererProps) {
  return (
    <div className="prose prose-lg prose-slate max-w-none overflow-x-hidden
      prose-headings:scroll-mt-20
      prose-headings:font-bold
      prose-h1:text-3xl prose-h1:mt-8 prose-h1:mb-4
      prose-h2:text-2xl prose-h2:mt-12 prose-h2:mb-4 prose-h2:pb-2 prose-h2:border-b prose-h2:border-gray-200
      prose-h3:text-xl prose-h3:mt-8 prose-h3:mb-3
      prose-h4:text-lg prose-h4:mt-6 prose-h4:mb-2
      prose-p:leading-relaxed prose-p:text-gray-700
      prose-a:text-blue-600 prose-a:no-underline hover:prose-a:underline
      prose-code:text-sm prose-code:bg-gray-100 prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded prose-code:font-mono prose-code:before:content-none prose-code:after:content-none
      prose-pre:bg-gray-900 prose-pre:text-gray-100 prose-pre:rounded-xl prose-pre:shadow-lg prose-pre:overflow-x-auto
      prose-li:text-gray-700
      prose-strong:text-gray-900
      prose-blockquote:border-l-blue-500 prose-blockquote:bg-blue-50 prose-blockquote:rounded-r-lg prose-blockquote:py-1 prose-blockquote:not-italic
      prose-table:text-sm
      prose-th:bg-gray-100 prose-th:px-4 prose-th:py-2
      prose-td:px-4 prose-td:py-2
      prose-img:rounded-xl prose-img:shadow-md
      prose-hr:border-gray-200
    ">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[
          [rehypeHighlight, { plainText: ['mermaid'] }],
          rehypeSlug,
          [rehypeAutolinkHeadings, { behavior: 'wrap' }],
        ]}
        components={{
          pre({ children }) {
            const child = React.Children.only(children) as React.ReactElement<{ className?: string; children?: React.ReactNode }> | null;
            const className = child?.props?.className ?? '';
            if (/\blanguage-mermaid\b/.test(className)) {
              const chart = String(child?.props?.children ?? '').replace(/\n$/, '');
              return <MermaidDiagram chart={chart} />;
            }
            return <pre>{children}</pre>;
          },
          table({ children }) {
            return (
              <div className="my-6 w-full overflow-x-auto">
                <table>{children}</table>
              </div>
            );
          },
          a({ href, children, ...rest }) {
            const resolved = resolveBlogHref(href);
            if (resolved.kind === 'repo-doc') {
              return (
                <span
                  className="inline-flex items-baseline gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-sm text-slate-700"
                  title={`仓库内文档：${resolved.path}`}
                >
                  <span>{children}</span>
                  <code className="bg-transparent p-0 text-xs text-slate-500">({resolved.path})</code>
                </span>
              );
            }
            if (resolved.external) {
              return (
                <a href={resolved.href} target="_blank" rel="noopener noreferrer" {...rest}>
                  {children}
                </a>
              );
            }
            if (resolved.href.startsWith('/')) {
              return <Link href={resolved.href}>{children}</Link>;
            }
            return (
              <a href={resolved.href} {...rest}>
                {children}
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
