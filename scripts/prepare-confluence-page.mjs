#!/usr/bin/env node
import { open } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfluenceFixture } from './plan-confluence-sync.mjs';
const { observeConfluenceSpace, planConfluenceSync, ConfluenceConnectorError } = await import('../src/lib/documents/confluence-connector.ts');
const { ConfluenceContentError } = await import('../src/lib/documents/confluence-content.ts');
const { prepareConfluencePage, prepareConfluenceBatch, prepareConfluenceDelta, ConfluencePagePreparationError, ConfluenceBatchPreparationError } = await import('../src/lib/documents/confluence-preparation.ts');
const failure = code => Object.assign(new Error(code), { code });

function validate(options) {
  if (!options || typeof options.output !== 'string' || path.extname(options.output) !== '.json'
    || options.all!==undefined&&typeof options.all!=='boolean'
    || options.delta!==undefined&&typeof options.delta!=='boolean'
    || options.all&&options.delta
    || (options.delta===true)!==(options.previous!==undefined)
    || options.previous!==undefined&&(typeof options.previous!=='string'||!options.previous)
    || (options.observation === undefined) !== (options.page === undefined)
    || options.observation !== undefined && (typeof options.observation !== 'string' || !options.observation || typeof options.page !== 'string' || !options.page))
    throw failure('CONFLUENCE_ARGUMENT_INVALID');
}
export function parseArguments(args) {
  const options = {}, seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (seen.has(flag)) throw failure('CONFLUENCE_ARGUMENT_INVALID'); seen.add(flag);
    if (flag === '--help' || flag === '-h') { options.help = true; continue; }
    if (flag === '--all') { options.all = true; continue; }
    if (flag === '--delta') { options.delta = true; continue; }
    if (!['--output', '--observation', '--page', '--previous'].includes(flag)) throw failure('CONFLUENCE_ARGUMENT_INVALID');
    const value = args[++index]; if (!value || value.startsWith('--')) throw failure('CONFLUENCE_ARGUMENT_INVALID');
    options[flag.slice(2)] = value;
  }
  if (!options.help) validate(options);
  return options;
}
async function readJson(filename, signal) {
  let handle;
  try {
    signal.throwIfAborted(); handle = await open(filename, 'r');
    const stat = await handle.stat(); if (!stat.isFile() || stat.size > 1024 * 1024) throw failure('CONFLUENCE_INPUT_INVALID');
    let size = 0; const chunks = [];
    for (;;) {
      signal.throwIfAborted(); const buffer = Buffer.alloc(64 * 1024), { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      size += bytesRead; if (size > 1024 * 1024) throw failure('CONFLUENCE_INPUT_INVALID'); chunks.push(buffer.subarray(0, bytesRead));
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { throw failure(signal.aborted ? 'CONFLUENCE_PREPARATION_CANCELLED' : 'CONFLUENCE_INPUT_INVALID'); }
  finally { await handle?.close(); }
}
function observationFrom(value) {
  return value?.schemaVersion === 'confluence-sync-report/v1' && value.status === 'completed' ? value.observation : value;
}
export async function runConfluencePreparation(options, { signal = new AbortController().signal } = {}) {
  // Capture paths before the output reservation yields; no option grants a remote read.
  const captured = { output: options?.output, observation: options?.observation, page: options?.page, all:options?.all,
    delta:options?.delta,previous:options?.previous }; validate(captured);
  const output = path.resolve(captured.output), observationPath = captured.observation === undefined ? undefined : path.resolve(captured.observation),
    pagePath = captured.page === undefined ? undefined : path.resolve(captured.page),
    previousPath = captured.previous === undefined ? undefined : path.resolve(captured.previous);
  let handle;
  try { handle = await open(output, 'wx', 0o600); }
  catch (error) { throw failure(error?.code === 'EEXIST' ? 'CONFLUENCE_OUTPUT_EXISTS' : 'CONFLUENCE_OUTPUT_FAILED'); }
  let writing = false;
  try {
    signal.throwIfAborted(); let observation, page;
    const previous=previousPath===undefined?undefined:observationFrom(await readJson(previousPath,signal));
    if (observationPath !== undefined) {
      const value = await readJson(observationPath, signal);
      observation = observationFrom(value);
      page = await readJson(pagePath, signal);
    } else {
      const fixture = createConfluenceFixture();
      observation = await observeConfluenceSpace(fixture.config, { fetch: fixture.fetcher, signal }); page = captured.all||captured.delta ? fixture.pages : fixture.pages[0];
      if(captured.delta){
        const plan=planConfluenceSync(observation,previous),selected=new Set([...plan.added.map(item=>item.pageId),...plan.changed.map(item=>item.pageId)]);
        page=fixture.pages.filter(item=>selected.has(item.id));
      }
    }
    const receipt = captured.delta ? await prepareConfluenceDelta(observation,previous,page,{signal})
      : captured.all ? await prepareConfluenceBatch(observation,page,{signal}) : (await prepareConfluencePage(observation, page, { signal })).receipt;
    const report = { schemaVersion: 'confluence-preparation-report/v1', status: 'completed', input: observationPath === undefined ? 'fixture' : 'local',
      receipt, queueDispatched: false, checkpointAdvanced: false, productionCapable: false };
    writing = true; await handle.writeFile(JSON.stringify(report, null, 2) + '\n'); await handle.sync(); return report;
  } catch (error) {
    const code = writing ? 'CONFLUENCE_OUTPUT_FAILED' : signal.aborted ? 'CONFLUENCE_PREPARATION_CANCELLED'
      : error instanceof ConfluenceConnectorError || error instanceof ConfluenceContentError || error instanceof ConfluencePagePreparationError || error instanceof ConfluenceBatchPreparationError ? error.code
      : error?.code === 'CONFLUENCE_INPUT_INVALID' ? error.code : 'CONFLUENCE_PREPARATION_FAILED';
    // Never truncate a partially written or fsync-failed receipt.
    if (!writing) { writing = true; try { await handle.writeFile(JSON.stringify({ schemaVersion: 'confluence-preparation-report/v1', status: 'failed',
      error: { code }, receipt: null, queueDispatched: false, checkpointAdvanced: false, productionCapable: false }) + '\n'); await handle.sync(); }
    catch { throw failure('CONFLUENCE_OUTPUT_FAILED'); } }
    throw failure(code);
  } finally { await handle.close(); }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const controller = new AbortController(), abort = () => controller.abort(); process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) process.stdout.write('Usage: node scripts/prepare-confluence-page.mjs --output receipt.json [--all | --delta --previous old.json] [--observation snapshot.json --page page.json]\nWith --all use the full page array; with --delta use exactly the added/changed page array. Previous is an observation, not a committed checkpoint. Default fixture and local inputs are offline. No publication, ACL grant, or checkpoint advancement.\n');
    else { const report = await runConfluencePreparation(options, { signal: controller.signal });
      process.stdout.write(JSON.stringify({ status: report.status, input: report.input, chunkCount: report.receipt.chunkCount, chunkHash: report.receipt.chunkHash, manifestDigest:report.receipt.manifestDigest, pageCount:report.receipt.pageCount, dispatchAllowed: false }) + '\n'); }
  } catch (error) { process.stderr.write((error?.code ?? 'CONFLUENCE_PREPARATION_FAILED') + '\n'); process.exitCode = 1; }
  finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); }
}
