import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { collectRuntimePackageAliases, standaloneRuntimeDependencies, standaloneEsmRuntimeDependencies, traceStandaloneRuntime, resolveStandaloneEsmEntry } from './standalone-runtime-dependencies.mjs';
import { copyRuntimeTrace } from './ensure-standalone-sdk-runtime.mjs';
import { makeMobi } from '../src/lib/ebook-fixtures.test-support.mjs';

test('native SDK tracing includes CommonJS dependency closure without project sources', async () => {
  const files = await traceStandaloneRuntime(process.cwd());
  assert.ok(files.some(file => file.endsWith('/core/dist/language_models/chat_models.cjs')));
  assert.ok(files.some(file => file.includes('@cfworker/json-schema/dist/commonjs/index.js')));
  assert.ok(files.some(file => /\/langsmith\/run_trees\.(?:c?js|mjs)$/.test(file)));
  assert.ok(files.some(file => file.endsWith('/zod/v4/core/index.cjs')));
  assert.ok(files.every(file => file.startsWith('node_modules/')));
  assert.ok(files.includes('node_modules/langchain/package.json'));
  assert.ok(files.some(file => file.endsWith('/mobi-parser/dist/index.node.mjs')));
  assert.ok(files.some(file => /\/shared\/dist\/index\.(?:c?js|mjs)$/.test(file)));
});

test('tracing normalizes platform paths and excludes files outside SDK installations', async () => {
  const files = await traceStandaloneRuntime(process.cwd(), async (_entries, options) => {
    assert.equal(options.base, process.cwd());
    return { fileList: new Set(['node_modules\\fixture\\index.cjs', 'src/lib/private.ts', '../secret', 'node_modules/../../secret']), warnings: new Set() };
  });
  assert.ok(files.includes('node_modules/fixture/index.cjs'));
  assert.ok(files.every(file => file.startsWith('node_modules/')));
  assert.ok(!files.some(file => file.includes('secret') || file.startsWith('src/')));
});

test('tracing preserves require and import choices on a mixed conditional dependency graph', async () => {
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sdk-conditions-')));
  try {
    const dependency = path.join(fixture, 'node_modules', 'conditional');
    await mkdir(dependency, { recursive: true });
    await writeFile(path.join(dependency, 'package.json'), JSON.stringify({ exports: { require: './require.cjs', import: './import.mjs' } }));
    await writeFile(path.join(dependency, 'require.cjs'), "module.exports = 'commonjs';");
    await writeFile(path.join(dependency, 'import.mjs'), "export default 'module';");
    await writeFile(path.join(fixture, 'consumer.cjs'), "module.exports = require('conditional');");
    await writeFile(path.join(fixture, 'consumer.mjs'), "import value from 'conditional'; export default value;");
    const requireProject = createRequire(path.join(process.cwd(), 'package.json'));
    const trace = requireProject('next/dist/compiled/@vercel/nft').nodeFileTrace;
    await traceStandaloneRuntime(process.cwd(), async (_entries, options) => {
      const result = await trace([path.join(fixture, 'consumer.cjs'), path.join(fixture, 'consumer.mjs')], { ...options, base: fixture, processCwd: fixture });
      const files = [...result.fileList].map(file => file.replaceAll('\\', '/'));
      assert.ok(files.includes('node_modules/conditional/require.cjs'));
      assert.ok(files.includes('node_modules/conditional/import.mjs'));
      return result;
    });
  } finally { await rm(fixture, { recursive: true, force: true }); }
});

test('runtime aliases complete scoped consumer edges without copying untraced packages or following scope links', async () => {
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sdk-alias-')));
  try {
    const project = path.join(fixture, 'project');
    const modules = path.join(project, 'node_modules');
    const consumer = path.join(modules, '.pnpm', 'consumer@1', 'node_modules', 'consumer');
    const dependency = path.join(modules, '.pnpm', 'scoped-dep@1', 'node_modules', '@scope', 'dep');
    const untraced = path.join(modules, '.pnpm', 'untraced@1', 'node_modules', 'untraced');
    const outside = path.join(fixture, 'outside');
    for (const directory of [consumer, dependency, untraced, outside, path.join(path.dirname(consumer), '@scope')]) await mkdir(directory, { recursive: true });
    for (const directory of [consumer, dependency]) await writeFile(path.join(directory, 'package.json'), '{"main":"index.cjs"}');
    await writeFile(path.join(consumer, 'index.cjs'), "module.exports = require('@scope/dep');");
    await writeFile(path.join(dependency, 'index.cjs'), "module.exports = 'scoped dependency';");
    await writeFile(path.join(untraced, 'private.cjs'), 'untraced source');
    const consumerAlias = path.join(modules, 'consumer');
    const scopedAlias = path.join(path.dirname(consumer), '@scope', 'dep');
    await symlink(path.relative(path.dirname(consumerAlias), consumer), consumerAlias, 'dir');
    await symlink(path.relative(path.dirname(scopedAlias), dependency), scopedAlias, 'dir');
    await symlink(path.relative(path.dirname(consumer), untraced), path.join(path.dirname(consumer), 'untraced'), 'dir');
    await symlink(path.relative(path.dirname(consumer), outside), path.join(path.dirname(consumer), '@outside'), 'dir');
    await symlink(path.relative(outside, dependency), path.join(outside, 'dep'), 'dir');
    const files = [consumer, dependency].flatMap(directory => ['index.cjs', 'package.json'].map(name => path.relative(project, path.join(directory, name)).split(path.sep).join('/')));
    const aliases = await collectRuntimePackageAliases(project, files);
    assert.ok(aliases.includes(path.relative(project, scopedAlias).split(path.sep).join('/')));
    assert.ok(aliases.includes('node_modules/consumer'));
    assert.ok(!aliases.some(alias => alias.includes('untraced') || alias.includes('@outside')));
    const projectAlias = path.join(fixture, 'project-alias');
    await symlink(path.relative(fixture, project), projectAlias, 'dir');
    assert.deepEqual(await collectRuntimePackageAliases(projectAlias, files), aliases);
    const artifact = path.join(fixture, 'artifact');
    await mkdir(path.join(artifact, 'node_modules'), { recursive: true });
    await writeFile(path.join(artifact, 'package.json'), '{}');
    await copyRuntimeTrace(modules, path.join(artifact, 'node_modules'), [...files, ...aliases]);
    const requireArtifact = createRequire(path.join(artifact, 'package.json'));
    assert.equal(requireArtifact('consumer'), 'scoped dependency');
    assert.ok((await realpath(requireArtifact.resolve('consumer'))).startsWith(artifact + path.sep));
    await assert.rejects(collectRuntimePackageAliases(project, ['node_modules/../../private']), /outside node_modules/);
  } finally { await rm(fixture, { recursive: true, force: true }); }
});

test('native SDK closure loads CommonJS and transitive ESM dependencies in an isolated release artifact', async () => {
  const files = await traceStandaloneRuntime(process.cwd());
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), 'sdk-artifact-')));
  try {
    await mkdir(path.join(fixture, 'node_modules'));
    await writeFile(path.join(fixture, 'package.json'), '{}');
    await copyRuntimeTrace(path.join(process.cwd(), 'node_modules'), path.join(fixture, 'node_modules'), files);
    const requireArtifact = createRequire(path.join(fixture, 'package.json'));
    const esmEntries = standaloneEsmRuntimeDependencies.map(dependency => resolveStandaloneEsmEntry(requireArtifact, dependency));
    const childSource = `
      const assert = require('node:assert/strict');
      const { createRequire, registerHooks, syncBuiltinESMExports } = require('node:module');
      const { realpathSync } = require('node:fs');
      const path = require('node:path');
      const { fileURLToPath, pathToFileURL } = require('node:url');
      const root = realpathSync(process.cwd());
      function inside(file) {
        const relative = path.relative(root, realpathSync(file));
        return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      }
      registerHooks({ resolve(specifier, context, next) {
        const resolved = next(specifier, context);
        if (resolved.url.startsWith('file:')) assert.ok(inside(fileURLToPath(resolved.url)), 'SDK resolved outside artifact');
        return resolved;
      } });
      let networkCalls = 0;
      const refuseNetwork = () => { networkCalls++; throw new Error('SDK import attempted network access'); };
      for (const [name, methods] of [['http', ['request', 'get']], ['https', ['request', 'get']], ['net', ['connect', 'createConnection']], ['tls', ['connect']]]) {
        const module = require('node:' + name);
        for (const method of methods) module[method] = refuseNetwork;
      }
      require('node:net').Socket.prototype.connect = refuseNetwork;
      globalThis.fetch = refuseNetwork;
      syncBuiltinESMExports();
      const requireArtifact = createRequire(path.join(root, 'package.json'));
      const dependencies = JSON.parse(process.argv[1]);
      const esmEntries = JSON.parse(process.argv[2]);
      (async () => {
        for (const dependency of dependencies) {
          assert.ok(inside(requireArtifact.resolve(dependency)), dependency);
          assert.ok(requireArtifact(dependency), dependency);
        }
        for (const entry of esmEntries) {
          assert.ok(inside(entry));
          await import(pathToFileURL(entry).href);
        }
        for (const loaded of Object.keys(requireArtifact.cache)) assert.ok(inside(loaded), loaded);
        assert.equal(typeof requireArtifact('@zilliz/milvus2-sdk-node').MilvusClient, 'function');
        assert.equal(networkCalls, 0);
        console.log(JSON.stringify({ loaded: dependencies.length, esmLoaded: esmEntries.length, networkCalls }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const environment = { ...process.env };
    delete environment.NODE_PATH;
    delete environment.NODE_OPTIONS;
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--input-type=commonjs', '-e', childSource, JSON.stringify(standaloneRuntimeDependencies), JSON.stringify(esmEntries)],
      { cwd: fixture, env: environment, windowsHide: true, timeout: 60_000 });
    assert.deepEqual(JSON.parse(stdout.trim()), { loaded: standaloneRuntimeDependencies.length, esmLoaded: standaloneEsmRuntimeDependencies.length, networkCalls: 0 });
  } finally { await rm(fixture, { recursive: true, force: true }); }
});

test('MOBI ESM dependency closure loads and parses in an isolated release artifact', async () => {
  const requireProject = createRequire(path.join(process.cwd(), 'package.json'));
  const trace = requireProject('next/dist/compiled/@vercel/nft').nodeFileTrace;
  const { fileList } = await trace([
    requireProject.resolve('@lingo-reader/mobi-parser'),
    resolveStandaloneEsmEntry(requireProject, '@lingo-reader/mobi-parser'),
  ], {
    base: process.cwd(), processCwd: process.cwd(), conditions: ['node', 'import', 'default'],
  });
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ebook-artifact-')));
  try {
    await mkdir(path.join(fixture, 'node_modules'));
    await writeFile(path.join(fixture, 'package.json'), '{}');
    await copyRuntimeTrace(path.join(process.cwd(), 'node_modules'), path.join(fixture, 'node_modules'),
      [...fileList, 'node_modules/@lingo-reader/mobi-parser', 'node_modules/@lingo-reader/mobi-parser/package.json']);
    const requireArtifact = createRequire(path.join(fixture, 'package.json'));
    const entry = resolveStandaloneEsmEntry(requireArtifact, '@lingo-reader/mobi-parser');
    assert.ok(entry.startsWith(fixture + path.sep));
    const { transform } = await import('esbuild');
    const source = await readFile(new URL('../src/lib/mobi-parser-runtime.ts', import.meta.url), 'utf8');
    for (const format of ['cjs', 'esm']) {
      const compiled = await transform(source, { loader: 'ts', format });
      const helper = path.join(fixture, `mobi-runtime.${format === 'cjs' ? 'cjs' : 'mjs'}`);
      await writeFile(helper, compiled.code);
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        const runtime = await import(process.argv[1]);
        const resolve = runtime.resolveMobiParserPath ?? runtime.default.resolveMobiParserPath;
        console.log(JSON.stringify({ entry: resolve() }));
      `, pathToFileURL(helper).href], { cwd: fixture, windowsHide: true });
      assert.equal(JSON.parse(stdout.trim()).entry, entry, `${format} worker resolver must stay in the release artifact`);
    }
    const { initMobiFile } = await import(pathToFileURL(entry).href);
    const book = await initMobiFile(new Uint8Array(makeMobi()), os.tmpdir());
    try { assert.match(book.getSpine()[0].text, /中文书籍/); }
    finally { book.destroy(); }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
