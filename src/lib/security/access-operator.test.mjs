import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context); } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier)) return next(specifier + '.ts', context);
    throw error;
  }
} });
const { applyRagAccessChange, validateRagAccessChange } = await import('./access-operator.ts');
const valid = { action: 'grant', issuer: 'https://idp.example', subject: 'CaseSensitive-Subject', tenantId: 'tenant-a', corpusId: 'corpus-a', workspaceRole: 'member', knowledgeRole: 'viewer', reason: 'Local acceptance fixture' };

test('operator validation preserves the exact issuer and subject and rejects invalid grants before DB IO', async () => {
  const normalized = validateRagAccessChange(valid);
  assert.equal(normalized.issuer, valid.issuer);
  assert.equal(normalized.subject, valid.subject);
  for (const invalid of [
    { issuer: 'http://idp.example' }, { issuer: 'https://user:password@idp.example' },
    { subject: '' }, { subject: 'subject\0other' }, { reason: '' },
    { tenantId: '../../tenant' }, { knowledgeRole: 'owner' },
    { workspaceRole: 'viewer', knowledgeRole: 'viewer', systemAdministrator: true },
  ]) {
    let reads = 0;
    await assert.rejects(applyRagAccessChange({ async query() { reads += 1; } }, { ...valid, ...invalid }));
    assert.equal(reads, 0);
  }
});

test('operator changes require a dedicated transaction, never pool-level BEGIN', async () => {
  let reads = 0;
  await assert.rejects(applyRagAccessChange({ async query() { reads += 1; } }, valid), /transaction/i);
  assert.equal(reads, 0);
});

test('a corpus belonging to a different workspace aborts without granting memberships', async () => {
  let committed = false;
  let grantWrites = 0;
  const client = {
    async query(sql) {
      if (/select tenant_id from public.corpora/.test(sql)) return { rows: [{ tenant_id: 'other-tenant' }], rowCount: 1 };
      if (/insert into public.rag_(workspace|knowledge)_members/.test(sql)) grantWrites += 1;
      return { rows: [], rowCount: 0 };
    },
    async withTransaction(_operation, work) { const result = await work(client); committed = true; return result; },
  };
  await assert.rejects(applyRagAccessChange(client, valid), /different workspace/);
  assert.equal(committed, false);
  assert.equal(grantWrites, 0);
});
