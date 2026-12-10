import assert from 'node:assert/strict';
import test from 'node:test';
import { assertAnonymousMilvusDenied } from './bootstrap.mjs';

test('Milvus anonymous probe accepts only explicit authentication or authorization rejection', async () => {
  for (const code of [7, 16]) {
    await assert.doesNotReject(() => assertAnonymousMilvusDenied({ listUsers: async () => { throw { code }; } }));
  }
  await assert.doesNotReject(() => assertAnonymousMilvusDenied({ listUsers: async () => ({ status: { error_code: 'PermissionDenied' } }) }));
});

test('Milvus anonymous probe rejects successful, malformed and transport failures without echoing SDK errors', async () => {
  for (const response of [undefined, {}, { status: { error_code: 'Success' } }, { status: { error_code: 'UnexpectedError' } }]) {
    await assert.rejects(() => assertAnonymousMilvusDenied({ listUsers: async () => response }), /^Error: Milvus anonymous access was not explicitly rejected\.$/);
  }
  for (const code of [4, 14, 'ETIMEDOUT', undefined]) {
    await assert.rejects(() => assertAnonymousMilvusDenied({ listUsers: async () => { throw { code, message: 'sensitive SDK details' }; } }), /^Error: Milvus anonymous access was not explicitly rejected\.$/);
  }
});
