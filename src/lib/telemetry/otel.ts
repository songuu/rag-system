import { SpanStatusCode, trace, type Attributes } from '@opentelemetry/api';

export const OTEL_TRACER_NAME = 'rag-nextjs';

type SafeAttributeValue = string | number | boolean;
export type RagSpanAttributes = Record<string, SafeAttributeValue | undefined>;

export function isOpenTelemetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  if (env.RAG_OTEL_ENABLED?.trim().toLowerCase() === 'false') return false;
  return Boolean(endpoint) || env.RAG_OTEL_ENABLED?.trim().toLowerCase() === 'true';
}

function sanitizeSpanAttributes(attributes?: RagSpanAttributes): Attributes {
  const clean: Attributes = {};
  if (!attributes) return clean;
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue;
    // Never allow raw prompt/query/content text into span attributes.
    if (/prompt|query|content|answer|secret|token|password/i.test(key)) continue;
    clean[key] = typeof value === 'string' && value.length > 256 ? value.slice(0, 256) : value;
  }
  return clean;
}

/**
 * Wraps an async operation in an OpenTelemetry span.
 * When OTel SDK is not registered, `@opentelemetry/api` uses a zero-cost no-op tracer.
 */
export async function withRagSpan<T>(
  name: string,
  attributes: RagSpanAttributes | undefined,
  operation: () => Promise<T>
): Promise<T> {
  const tracer = trace.getTracer(OTEL_TRACER_NAME);
  return tracer.startActiveSpan(name, { attributes: sanitizeSpanAttributes(attributes) }, async span => {
    try {
      const result = await operation();
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.name : 'error',
      });
      throw error;
    } finally {
      span.end();
    }
  });
}
