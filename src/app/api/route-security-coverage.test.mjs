import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const apiDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(apiDir, '..', '..', '..');

const PUBLIC_HEALTH_ALLOWLIST = new Set([
  'src/app/api/health/live/route.ts',
  'src/app/api/health/route.ts',
]);

const DIRECT_SECURITY_PATTERN =
  /\b(?:resolveRagSecurityContext|prepareAskRequest|resolveMiroFishRequestScope|resolveKnowledgeAccess|requireKnowledgeAccess|assertCapability|runtimeSecurityResponse)\b/;

const LEGACY_GUARD_PATTERN =
  /\b(?:createLegacyRagRouteResponse|getLegacyRagRouteBlock)\b/;

const DELEGATED_SECURITY_HANDLERS = [
  { pattern: /from ['"]@\/lib\/security\/auth-http['"]/, target: 'src/lib/security/auth-http.ts' },
  { pattern: /from ['"]@\/lib\/security\/auth-entry['"]/, target: 'src/lib/security/auth-entry.ts' },
  { pattern: /from ['"]@\/lib\/documents\/publication-lifecycle-http['"]/, target: 'src/lib/documents/publication-lifecycle-http.ts' },
  { pattern: /from ['"]@\/lib\/documents\/metadata-schema-http['"]/, target: 'src/lib/documents/metadata-schema-http.ts' },
  { pattern: /from ['"]@\/lib\/documents\/publication-preview-http['"]/, target: 'src/lib/documents/publication-preview-http.ts' },
  { pattern: /from ['"]@\/lib\/documents\/ingestion-retry-http['"]/, target: 'src/lib/documents/ingestion-retry-http.ts' },
  { pattern: /from ['"]@\/lib\/knowledge\/config-http['"]/, target: 'src/lib/knowledge/config-http.ts' },
  { pattern: /from ['"]@\/lib\/knowledge-graph\/http['"]/, target: 'src/lib/knowledge-graph/http.ts' },
];

function collectRouteFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectRouteFiles(full));
    else if (entry.isFile() && entry.name === 'route.ts') {
      results.push(path.relative(repoRoot, full).replaceAll('\\', '/'));
    }
  }
  return results.sort();
}

test('every API route.ts enforces authentication, legacy fail-closed guard, or explicit public allowlist', () => {
  const routes = collectRouteFiles(apiDir);
  assert.ok(routes.length >= 60, `expected full API route tree, found ${routes.length}`);

  const uncovered = [];
  const usedDelegates = new Set();

  for (const relPath of routes) {
    const source = readFileSync(path.join(repoRoot, relPath), 'utf8');
    if (PUBLIC_HEALTH_ALLOWLIST.has(relPath)) continue;
    if (LEGACY_GUARD_PATTERN.test(source)) continue;
    if (DIRECT_SECURITY_PATTERN.test(source)) continue;
    const delegate = DELEGATED_SECURITY_HANDLERS.find(item => item.pattern.test(source));
    if (delegate) {
      usedDelegates.add(delegate.target);
      continue;
    }
    uncovered.push(relPath);
  }

  assert.deepEqual(
    uncovered,
    [],
    `API routes missing explicit security guard or allowlist entry:\n${uncovered.join('\n')}`
  );

  // Verify every referenced delegated HTTP handler module itself enforces auth/security.
  for (const delegateTarget of usedDelegates) {
    const delegateSource = readFileSync(path.join(repoRoot, delegateTarget), 'utf8');
    assert.match(
      delegateSource,
      /resolveRagSecurityContext|resolvePrincipalKnowledgeContext|resolveKnowledgeAccess|auth-runtime|auth-http|session|oidc-client|security\/request-context|security\/knowledge-access/,
      `Delegated HTTP handler ${delegateTarget} must invoke canonical security enforcement`
    );
  }
});

test('/api/health/live remains dependency-free and never imports database or model clients', () => {
  const liveSource = readFileSync(path.join(repoRoot, 'src/app/api/health/live/route.ts'), 'utf8');
  assert.doesNotMatch(liveSource, /postgres|milvus|elasticsearch|neo4j|model-config|rag-instance/i);
});
