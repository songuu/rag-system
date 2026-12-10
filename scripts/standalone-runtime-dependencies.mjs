import { createRequire } from 'node:module';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export const standaloneRuntimeDependencies = [
  '@langchain/core/embeddings', '@langchain/core/language_models/chat_models',
  '@langchain/core/callbacks/manager', '@langchain/core/documents', '@langchain/core/language_models/base',
  '@langchain/core/messages', '@langchain/core/output_parsers', '@langchain/core/prompts',
  '@langchain/core/runnables', '@langchain/core/tracers/tracer_langchain',
  '@langchain/ollama', '@langchain/openai', '@langchain/langgraph', '@langchain/langgraph/prebuilt',
  '@langchain/textsplitters', 'langchain',
  '@zilliz/milvus2-sdk-node', '@xenova/transformers',
];

// This package's CJS export is incorrectly declared inside type:module.
// Workers import the adjacent ESM distribution directly instead.
export const standaloneEsmRuntimeDependencies = ['@lingo-reader/mobi-parser'];
export function resolveStandaloneEsmEntry(requireProject, dependency) {
  return requireProject.resolve(dependency).replace(/\.js$/, '.mjs');
}

function within(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export async function collectRuntimePackageAliases(projectRoot, files) {
  const source = await realpath(path.join(projectRoot, 'node_modules'));
  const packages = new Set();
  const containers = new Set([source]);
  const roots = new Set();
  for (const file of files) {
    const normalized = path.posix.normalize(file.replaceAll('\\', '/'));
    if (!normalized.startsWith('node_modules/')) throw new Error('SDK trace includes a path outside node_modules.');
    const parts = normalized.split('/');
    const index = parts.lastIndexOf('node_modules');
    const name = parts[index + 1];
    if (!name || name === '.pnpm') continue;
    const count = name.startsWith('@') ? 2 : 1;
    if (parts.length < index + 1 + count) continue;
    roots.add(path.join(source, ...parts.slice(1, index + 1 + count)));
    if (parts[1] === '.pnpm') containers.add(path.join(source, '.pnpm', 'node_modules'));
  }
  for (const root of roots) {
    try {
      const canonical = await realpath(root);
      if (!within(source, canonical)) throw new Error('SDK trace package resolves outside node_modules.');
      if (!(await lstat(canonical)).isDirectory()) continue;
      packages.add(canonical);
      containers.add(path.basename(path.dirname(root)).startsWith('@') ? path.dirname(path.dirname(root)) : path.dirname(root));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot inspect SDK trace package.', { cause: error });
    }
  }
  const aliases = new Set();
  async function inspectAlias(file) {
    try {
      const canonical = await realpath(file);
      if (within(source, canonical) && packages.has(canonical)) {
        aliases.add(`node_modules/${path.relative(source, file).split(path.sep).join('/')}`);
      }
    } catch (error) {
      // Unrelated dangling aliases are not dependencies of the traced packages.
      if (error.code !== 'ENOENT') throw new Error('Cannot inspect SDK dependency alias.', { cause: error });
    }
  }
  for (const container of containers) {
    try {
      if (!within(source, await realpath(container))) throw new Error('SDK dependency container resolves outside node_modules.');
      for (const entry of await readdir(container, { withFileTypes: true })) {
        const file = path.join(container, entry.name);
        if (entry.isSymbolicLink()) await inspectAlias(file);
        else if (entry.name.startsWith('@') && entry.isDirectory()) {
          // A scope is one real directory; never traverse a directory link here.
          for (const scoped of await readdir(file, { withFileTypes: true })) {
            if (scoped.isSymbolicLink()) await inspectAlias(path.join(file, scoped.name));
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot read SDK dependency aliases.', { cause: error });
    }
  }
  return [...aliases].sort();
}

export async function traceStandaloneRuntime(projectRoot, traceFiles) {
  const requireProject = createRequire(path.join(projectRoot, 'package.json'));
  const trace = traceFiles || requireProject('next/dist/compiled/@vercel/nft').nodeFileTrace;
  const entries = [
    ...standaloneRuntimeDependencies.map(dependency => requireProject.resolve(dependency)),
    // Keep the advertised entry too: require.resolve checks its existence before
    // workers select the adjacent, working ESM distribution.
    ...standaloneEsmRuntimeDependencies.flatMap(dependency => [
      requireProject.resolve(dependency), resolveStandaloneEsmEntry(requireProject, dependency),
    ]),
  ];
  // Trace native entry points as well as Next's ESM graph, including their
  // transitive require() exports. Avoid shipping every file of every SDK.
  const { fileList } = await trace(entries, {
    // NFT selects require/import per edge; a global require condition shadows ESM exports.
    base: projectRoot, processCwd: projectRoot, conditions: ['node'], fileIOConcurrency: 128,
  });
  const entryAliases = [...standaloneRuntimeDependencies, ...standaloneEsmRuntimeDependencies]
    .map(dependency => `node_modules/${dependency.split('/').slice(0, dependency.startsWith('@') ? 2 : 1).join('/')}`);
  const files = [...new Set([...fileList, ...entryAliases, ...entryAliases.map(alias => `${alias}/package.json`)].map(file => path.posix.normalize(file.replaceAll('\\', '/')))
    .filter(file => file.startsWith('node_modules/')))].sort();
  // NFT can retain physical files but omit the consumer's PNPM package alias.
  // Supplement only aliases whose exact target package has already been traced.
  return [...new Set([...files, ...await collectRuntimePackageAliases(projectRoot, files)])].sort();
}
