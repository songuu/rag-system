import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    issuer: { type: 'string' }, subject: { type: 'string' }, tenant: { type: 'string' }, corpus: { type: 'string' },
    'workspace-role': { type: 'string' }, 'knowledge-role': { type: 'string' }, 'system-administrator': { type: 'string' },
    reason: { type: 'string' }, apply: { type: 'boolean', default: false },
  } });
  const { applyRagAccessChange, validateRagAccessChange } = await import('../src/lib/security/access-operator.ts');
  const systemAdmin = values['system-administrator'];
  if (systemAdmin !== undefined && systemAdmin !== 'true' && systemAdmin !== 'false') throw new Error('--system-administrator must be true or false.');
  const change = validateRagAccessChange({
    action: positionals[0], issuer: values.issuer, subject: values.subject,
    tenantId: values.tenant, corpusId: values.corpus, workspaceRole: values['workspace-role'], knowledgeRole: values['knowledge-role'],
    systemAdministrator: systemAdmin === undefined ? undefined : systemAdmin === 'true', reason: values.reason,
  });
  if (positionals.length !== 1) throw new Error('Select exactly one action: grant, revoke, disable, or enable.');
  if (!values.apply) { console.log(JSON.stringify({ dryRun: true, ...change })); return; }
  const operatorUrl = process.env.RAG_AUTH_OPERATOR_DATABASE_URL;
  if (!operatorUrl) throw new Error('An explicit RAG_AUTH_OPERATOR_DATABASE_URL is required; application credentials are not used as an operator fallback.');
  const { getPostgresRuntimeConfig } = await import('../src/lib/postgres/env.ts');
  const { getPostgresClient, closePostgresPool } = await import('../src/lib/postgres/client.ts');
  try {
    const config = getPostgresRuntimeConfig({ ...process.env, POSTGRES_URL: operatorUrl, DATABASE_URL: operatorUrl });
    const client = getPostgresClient(config);
    if (!client) throw new Error('Operator database connection is unavailable.');
    console.log(JSON.stringify(await applyRagAccessChange(client, change)));
  } finally {
    await closePostgresPool();
  }
}

await main().catch(error => { console.error('[rag-access] ' + (error instanceof Error ? error.message : 'Access change failed.')); process.exitCode = 1; });
