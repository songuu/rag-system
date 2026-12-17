import { isOpenTelemetryEnabled, OTEL_TRACER_NAME } from './otel';

const otelGlobal = globalThis as typeof globalThis & {
  __ragOtelRegisteredV1?: boolean;
};

/**
 * Node.js-only OpenTelemetry SDK bootstrap (kept out of route-shared modules
 * so Edge/Turbopack route bundles never pull `@opentelemetry/sdk-node`).
 */
export async function registerOpenTelemetry(
  env: NodeJS.ProcessEnv = process.env
): Promise<'registered' | 'already-registered' | 'disabled'> {
  if (!isOpenTelemetryEnabled(env)) return 'disabled';
  if (otelGlobal.__ragOtelRegisteredV1) return 'already-registered';
  otelGlobal.__ragOtelRegisteredV1 = true;

  try {
    const [{ NodeSDK }, { OTLPTraceExporter }] = await Promise.all([
      import('@opentelemetry/sdk-node'),
      import('@opentelemetry/exporter-trace-otlp-http'),
    ]);
    const traceUrl = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()
      || (env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
        ? `${env.OTEL_EXPORTER_OTLP_ENDPOINT.trim().replace(/\/+$/, '')}/v1/traces`
        : undefined);
    const traceExporter = traceUrl ? new OTLPTraceExporter({ url: traceUrl }) : undefined;
    const sdk = new NodeSDK({
      serviceName: env.OTEL_SERVICE_NAME?.trim() || OTEL_TRACER_NAME,
      ...(traceExporter ? { traceExporter } : {}),
    });
    sdk.start();
    const shutdown = () => {
      void sdk.shutdown().catch(() => {});
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    return 'registered';
  } catch (error) {
    otelGlobal.__ragOtelRegisteredV1 = false;
    console.warn('[otel] failed to initialize OpenTelemetry NodeSDK:', error instanceof Error ? error.message : String(error));
    return 'disabled';
  }
}
