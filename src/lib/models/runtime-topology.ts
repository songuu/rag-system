/**
 * Multi-instance runtime topology validation and coordination checks.
 *
 * Surfaces process-local singleton blockers (in-process provider admission
 * pools, in-memory embedding reindex jobs, loopback-only publication reader,
 * and local file durable checkpoints) explicitly before scaling beyond 1 pod.
 */

export interface RuntimeTopologyIssue {
  code:
    | 'PROCESS_LOCAL_PROVIDER_ADMISSION'
    | 'PROCESS_LOCAL_EMBEDDING_REINDEX'
    | 'UNIFIED_PUBLICATION_LOOPBACK_ONLY'
    | 'POSTGRES_BLOB_OFFLOAD_RECOMMENDED';
  severity: 'blocking' | 'warning';
  message: string;
}

export interface RuntimeTopologyReport {
  multiInstanceRequested: boolean;
  readyForMultiInstance: boolean;
  issues: RuntimeTopologyIssue[];
}

export function evaluateMultiInstanceReadiness(
  env: Record<string, string | undefined> = process.env
): RuntimeTopologyReport {
  const multiInstanceRequested =
    env.RAG_MULTI_INSTANCE?.trim().toLowerCase() === 'true'
    || env.RAG_DURABLE_WORKFLOW_MULTI_INSTANCE?.trim().toLowerCase() === 'true';

  const issues: RuntimeTopologyIssue[] = [];

  const externalGatewayConfigured = Boolean(env.RAG_PROVIDER_GATEWAY_URL?.trim())
    || env.RAG_PROVIDER_ADMISSION_COORDINATOR?.trim().toLowerCase() === 'postgres';
  if (!externalGatewayConfigured) {
    issues.push({
      code: 'PROCESS_LOCAL_PROVIDER_ADMISSION',
      severity: 'blocking',
      message: 'Provider concurrency admission uses process-local globalThis pools; configure RAG_PROVIDER_GATEWAY_URL or RAG_PROVIDER_ADMISSION_COORDINATOR=postgres for multi-instance deployments.',
    });
  }

  if (env.RAG_UNIFIED_PUBLICATION_MODE?.trim().toLowerCase() !== 'active') {
    issues.push({
      code: 'PROCESS_LOCAL_EMBEDDING_REINDEX',
      severity: 'blocking',
      message: 'Legacy mutable embedding reindex jobs live in process-local memory; enable RAG_UNIFIED_PUBLICATION_MODE=active with PostgreSQL ingestion jobs for multi-instance deployments.',
    });
  } else if (!env.RAG_PUBLICATION_ALLOWED_HOSTS?.trim()) {
    issues.push({
      code: 'UNIFIED_PUBLICATION_LOOPBACK_ONLY',
      severity: 'warning',
      message: 'RAG_PUBLICATION_ALLOWED_HOSTS is unset; Unified Publication readers are confined to 127.0.0.1/localhost unless remote ES/Milvus hostnames are explicitly allowlisted.',
    });
  }

  if ((env.RAG_SOURCE_BLOB_STORE || 'postgres').trim().toLowerCase() !== 's3') {
    issues.push({
      code: 'POSTGRES_BLOB_OFFLOAD_RECOMMENDED',
      severity: 'warning',
      message: 'Large source binaries are stored inline in PostgreSQL bytea; set RAG_SOURCE_BLOB_STORE=s3 with an S3/SeaweedFS/Garage bucket for large multi-instance corpora.',
    });
  }

  const readyForMultiInstance = !issues.some(issue => issue.severity === 'blocking');
  return {
    multiInstanceRequested,
    readyForMultiInstance,
    issues,
  };
}
