import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDoclingSmokeImage, assertOwnedContainer, cleanupDoclingSmoke } from './docling-sidecar-smoke.mjs';
const image = 'quay.io/docling-project/docling-serve-cpu@sha256:' + 'a'.repeat(64);

test('real-runtime harness refuses mutable or untrusted image references', () => {
  assert.equal(validateDoclingSmokeImage(image), image);
  for (const value of [undefined, 'quay.io/docling-project/docling-serve-cpu:latest', image + 'x', image.replace('quay.io', 'evil.example')]) {
    assert.throws(() => validateDoclingSmokeImage(value));
  }
});
test('diagnostic log failure cannot prevent owned resource cleanup', () => {
  const calls = [];
  cleanupDoclingSmoke({ verifyContainer() { calls.push('verify'); }, readLogs() { throw new Error('log driver unavailable'); },
    removeContainer() { calls.push('container'); }, removeNetwork() { calls.push('network'); } });
  assert.deepEqual(calls, ['verify', 'container', 'network']);
});
test('ownership failure refuses container removal and still checks network cleanup independently', () => {
  const calls = [];
  assert.throws(() => cleanupDoclingSmoke({ verifyContainer() { throw new Error('identity changed'); }, readLogs() { calls.push('logs'); },
    removeContainer() { calls.push('container'); }, removeNetwork() { calls.push('network-checked'); throw new Error('occupied network'); } }), AggregateError);
  assert.deepEqual(calls, ['network-checked']);
});
test('cleanup refuses unexpected identities or host-mounted containers', () => {
  const expected = { id: 'container', name: 'own-name', token: 'own-token', image, imageId: 'image-id' };
  const container = { Id: expected.id, Name: '/' + expected.name, Image: expected.imageId,
    Config: { Image: image, Labels: { 'rag.docling-smoke': expected.token } }, Mounts: [], HostConfig: { ReadonlyRootfs: true } };
  assert.doesNotThrow(() => assertOwnedContainer(container, expected));
  for (const change of [{ Id: 'other' }, { Name: '/business' }, { Image: 'other' }, { Mounts: [{ Source: 'business-volume' }] },
    { Config: { ...container.Config, Labels: {} } }, { HostConfig: { ReadonlyRootfs: false } }]) {
    assert.throws(() => assertOwnedContainer({ ...container, ...change }, expected));
  }
});
