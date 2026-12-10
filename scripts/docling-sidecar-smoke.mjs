import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const NODE_TEST_IMAGE = 'node@sha256:be23f54a88d34e8824c741b19b91064094f92c1c97b194144bfc8b50d67258e2';

export function validateDoclingSmokeImage(value) {
  if (typeof value !== 'string' || !/^quay\.io\/docling-project\/docling-serve-cpu@sha256:[a-f0-9]{64}$/.test(value)) {
    throw new Error('Set RAG_DOCLING_IMAGE to a digest-pinned official CPU image already pulled locally.');
  }
  return value;
}

export function assertOwnedContainer(container, expected) {
  if (container.Id !== expected.id || container.Name !== '/' + expected.name
    || container.Config?.Labels?.['rag.docling-smoke'] !== expected.token
    || container.Config?.Image !== expected.image || container.Image !== expected.imageId
    || !Array.isArray(container.Mounts) || container.Mounts.some(mount => mount.Type !== 'tmpfs' || mount.Destination !== '/tmp')
    || !container.HostConfig?.ReadonlyRootfs) throw new Error('Refusing to operate on an unexpected Docling container.');
}

export function cleanupDoclingSmoke({ verifyContainer, readLogs, removeContainer, removeNetwork }) {
  const failures = [];
  try {
    verifyContainer();
    try { readLogs(); } catch { console.error('Docling diagnostic logs unavailable; continuing owned-resource cleanup.'); }
    removeContainer();
  } catch (error) { failures.push(error); }
  try { removeNetwork(); } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, 'Docling smoke cleanup failed; inspect this run\'s exact resource IDs.');
}

export async function runDoclingSidecarSmoke(env = process.env) {
  const image = validateDoclingSmokeImage(env.RAG_DOCLING_IMAGE);
  const token = randomUUID(); const name = 'rag-docling-smoke-' + token;
  const workspace = fileURLToPath(new URL('..', import.meta.url));
  let networkId, containerId, imageId, clientId, clientImageId;
  const docker = args => {
    const result = spawnSync('docker', args, { cwd: workspace, encoding: 'utf8', timeout: 120000, windowsHide: true,
      env: { ...process.env, RAG_DOCLING_IMAGE: image } });
    if (result.status !== 0) throw new Error('Docling smoke Docker operation failed: ' + args[0], { cause: result.error });
    return (args[0] === 'logs' ? result.stdout + result.stderr : result.stdout).trim();
  };
  const inspect = () => JSON.parse(docker(['inspect', containerId]))[0];
  const owned = () => assertOwnedContainer(inspect(), { id: containerId, name, token, image, imageId });
  const ownedClient = () => assertOwnedContainer(JSON.parse(docker(['inspect', clientId]))[0], {
    id: clientId, name: name + '-client', token, image: NODE_TEST_IMAGE, imageId: clientImageId,
  });
  try {
    const identity = JSON.parse(docker(['image', 'inspect', image]))[0]; imageId = identity.Id;
    if (!identity.RepoDigests?.includes(image)) throw new Error('Image digest was not verified by the local registry pull.');
    const clientIdentity = JSON.parse(docker(['image', 'inspect', NODE_TEST_IMAGE]))[0]; clientImageId = clientIdentity.Id;
    if (!clientIdentity.RepoDigests?.includes(NODE_TEST_IMAGE)) throw new Error('Preload the pinned Node test-client image.');
    const config = JSON.parse(docker(['compose', '-f', 'docker-compose.docling.yml', 'config', '--format', 'json']));
    const service = config.services?.docling;
    if (service?.image !== image || !service.read_only || service.ports?.length || service.volumes?.length
      || !config.networks?.parser?.internal || service.cap_drop?.join(',') !== 'ALL'
      || service.security_opt?.join(',') !== 'no-new-privileges:true'
      || service.tmpfs?.length !== 1 || !service.tmpfs[0].startsWith('/tmp:')) throw new Error('Unsafe Docling compose settings.');
    networkId = docker(['network', 'create', '--internal', '--label', 'rag.docling-smoke=' + token, name]);
    containerId = docker(['create', '--name', name, '--label', 'rag.docling-smoke=' + token,
      '--network', networkId, '--memory', String(service.mem_limit), '--cpus', String(service.cpus), '--pids-limit', String(service.pids_limit),
      '--read-only', '--tmpfs', service.tmpfs[0], '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      ...Object.entries(service.environment).flatMap(([key, value]) => ['--env', key + '=' + value]), image]);
    owned(); docker(['start', containerId]);
    console.log('Owned smoke resources: ' + JSON.stringify({ token, sidecar: containerId, network: networkId }));
    if (Object.keys(inspect().HostConfig?.PortBindings ?? {}).length) throw new Error('Smoke sidecar must not publish host ports.');
    const endpoint = 'http://127.0.0.1:5001';
    console.log('Starting isolated Docling sidecar without host ports.');
    const deadline = Date.now() + 180000; let schema;
    while (Date.now() < deadline) {
      if (!inspect().State?.Running) throw new Error('Docling sidecar exited during startup.');
      const probe = spawnSync('docker', ['exec', containerId, 'python', '-c',
        "import json,urllib.request; s=json.load(urllib.request.urlopen('http://127.0.0.1:5001/openapi.json',timeout=1.5)); assert '/v1/convert/file' in s['paths']; print(json.dumps({'version':s['info']['version']}))"],
      { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (probe.status === 0) { schema = JSON.parse(probe.stdout); break; }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (!schema?.version) throw new Error('Docling v1 conversion endpoint did not become ready.');
    console.log('Docling schema version: ' + String(schema.version));
    const network = JSON.parse(docker(['network', 'inspect', networkId]))[0];
    if (!network.Internal || network.Labels?.['rag.docling-smoke'] !== token) throw new Error('Sidecar network is not isolated.');
    owned();
    const bundled = await build({ entryPoints: [path.join(workspace, 'src/lib/documents/docling-sidecar.integration.test.mjs')],
      bundle: true, platform: 'node', format: 'esm', write: false });
    let source = "import {mkdirSync as smokeMkdir,writeFileSync as smokeWrite} from 'node:fs';smokeMkdir('/tmp/fixtures');\n";
    for (const file of ['layout.pdf', 'scan.pdf', 'manifest.json']) {
      const bytes = await readFile(path.join(workspace, 'src/lib/documents/fixtures/docling-smoke', file));
      source += `smokeWrite('/tmp/fixtures/${file}',Buffer.from('${bytes.toString('base64')}','base64'));\n`;
    }
    source += "process.env.RAG_DOCLING_TEST_FIXTURE_ROOT='/tmp/fixtures';\n" + bundled.outputFiles[0].text;
    clientId = docker(['create', '-i', '--name', name + '-client', '--label', 'rag.docling-smoke=' + token,
      '--network', 'container:' + containerId, '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=67108864',
      '--memory', '512m', '--cpus', '1', '--pids-limit', '64', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      '--env', 'RAG_DOCLING_TEST_ENDPOINT=' + endpoint, '--env', 'RAG_DOCLING_TEST_REVISION=' + image.split('@')[1],
      NODE_TEST_IMAGE, 'node', '--input-type=module']);
    ownedClient();
    console.log('Owned smoke client: ' + clientId);
    const result = spawnSync('docker', ['start', '-ai', clientId], {
      cwd: workspace, input: source, stdio: ['pipe', 'inherit', 'inherit'], timeout: 200000, windowsHide: true,
    });
    if (result.status !== 0) throw new Error('Real Docling sidecar integration failed.', { cause: result.error });
    const preparation = spawnSync(process.execPath, ['--test', 'src/lib/documents/publication-docling-ocr.test.mjs'], {
      cwd: workspace, stdio: 'inherit', timeout: 150000, windowsHide: true,
      env: { ...env, RAG_DOCLING_TEST_CONTAINER_ID: containerId, RAG_DOCLING_TEST_REVISION: image.split('@')[1] },
    });
    if (preparation.status !== 0) throw new Error('Real Docling OCR preparation integration failed.', { cause: preparation.error });
    console.log('Verified pinned image, read-only filesystem, zero host mounts, internal network and no published ports.');
  } finally {
    // No compose down, global pruning or guessed name cleanup: only IDs with
    // this run's exact label/image ownership may be removed.
    cleanupDoclingSmoke({
      verifyContainer() { if (containerId) owned(); if (clientId) ownedClient(); },
      readLogs() { if (containerId) { const logs = docker(['logs', '--tail', '35', containerId]); if (logs) console.log(logs); } },
      removeContainer() { if (clientId) docker(['rm', '--force', clientId]); if (containerId) docker(['rm', '--force', containerId]); },
      removeNetwork() {
        if (!networkId) return;
        const network = JSON.parse(docker(['network', 'inspect', networkId]))[0];
        if (network.Id !== networkId || network.Name !== name || network.Labels?.['rag.docling-smoke'] !== token
          || !network.Internal || Object.keys(network.Containers ?? {}).length) throw new Error('Refusing to remove an unexpected Docker network.');
        docker(['network', 'rm', networkId]);
      },
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runDoclingSidecarSmoke().catch(error => { console.error(error.message); process.exitCode = 1; });
}
