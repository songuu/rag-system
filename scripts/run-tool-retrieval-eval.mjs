#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';

registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context); } catch (error) { if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !path.extname(specifier)) return next(specifier + '.ts', context); throw error; } } });
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultFixture = path.join(root, 'src/lib/rag/eval/fixtures/tool-retrieval-v1.json');

export function parseArguments(args) {
  const options = { provider: 'fake', syntheticProvider: 'fake', model: 'qwen2.5:0.5b', topK: 2, fixture: defaultFixture, output: path.join(root, '.codex-tmp/rag-eval/tool-retrieval/report.json'), generateSynthetic: false };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--help' || flag === '-h') { options.help = true; continue; }
    if (!['--provider', '--synthetic-provider', '--model', '--top-k', '--fixture', '--output', '--generate-synthetic'].includes(flag)) throw new Error('unknown argument: ' + flag);
    if (flag === '--generate-synthetic') { options.generateSynthetic = true; continue; }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(flag + ' requires a value');
    if (flag === '--provider') { if (!['fake', 'ollama'].includes(value)) throw new Error('--provider must be fake or ollama'); options.provider = value; }
    else if (flag === '--synthetic-provider') { if (!['fake', 'ollama'].includes(value)) throw new Error('--synthetic-provider must be fake or ollama'); options.syntheticProvider = value; }
    else if (flag === '--model') options.model = value;
    else if (flag === '--top-k') { if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 10) throw new Error('--top-k must be 1 through 10'); options.topK = Number(value); }
    else if (flag === '--fixture') options.fixture = path.resolve(value);
    else if (flag === '--output') options.output = path.resolve(value);
  }
  return options;
}

async function callOllama(model, prompt) {
  const response = await fetch('http://127.0.0.1:11434/api/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(120_000), body: JSON.stringify({ model, prompt, stream: false, format: 'json', options: { temperature: 0.4 } }) });
  if (!response.ok) throw new Error('Ollama request failed with status ' + response.status);
  const payload = await response.json();
  return parseJsonObject(payload?.response);
}
function parseJsonObject(value) { if (typeof value !== 'string') throw new Error('model response was not text'); const trimmed = value.trim().replace(/^```json\s*/iu, '').replace(/\s*```$/u, ''); const parsed = JSON.parse(trimmed); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('model response was not an object'); return parsed; }

async function generateSyntheticQueries(catalog, options) {
  if (!options.generateSynthetic) return {};
  if (options.syntheticProvider === 'fake') {
    const { templateSyntheticQueries } = await import('../src/lib/rag/eval/tool-retrieval.ts');
    return templateSyntheticQueries(catalog);
  }
  const output = {};
  for (const tool of catalog) {
    const prompt = `根据工具注册信息生成5条不同的真实用户请求，用于离线工具召回索引。不要发明工具能力。只输出JSON对象 {"queries":["..."]}。工具名：${tool.name}\n说明：${tool.description}\n参数：${tool.parameters.join(', ')}\n示例：${tool.examples.join('；')}`;
    const result = await callOllama(options.model, prompt);
    const generated = Array.isArray(result.queries) ? result.queries.map(item => typeof item === 'string' ? item : item && typeof item === 'object' && typeof item.query === 'string' ? item.query : null) : [];
    output[tool.name] = generated.filter(item => typeof item === 'string' && item.trim() && item.trim() !== tool.name && item.trim().length >= 8).slice(0, 10);
  }
  return output;
}

function fakeObservation({ evalCase, candidates }) {
  if (evalCase.expectedAction !== 'call') return { action: evalCase.expectedAction };
  const name = candidates[0];
  if (!name) return { action: 'clarify' };
  const key = name === 'interview_agents' ? 'interview_topic' : 'query';
  return { action: 'call', name, arguments: { [key]: evalCase.query } };
}

async function modelObservation(model, evalCase, candidates, catalog) {
  const candidateDocs = candidates.map(name => catalog.find(item => item.name === name)).filter(Boolean).map(item => `${item.name}: ${item.description}; parameters=${item.parameters.join(',')}`).join('\n');
  const prompt = `根据用户请求和允许的候选工具，选择一次动作。只输出JSON：{"action":"call","name":"工具名","arguments":{}}，或 {"action":"clarify"}，或 {"action":"no_tool"}。不得选择候选之外的工具，不得编造参数值。\n用户请求：${evalCase.query}\n候选：\n${candidateDocs}`;
  const result = await callOllama(model, prompt);
  if (!['call', 'clarify', 'no_tool'].includes(result.action)) return { action: 'clarify' };
  return { action: result.action, ...(result.action === 'call' && typeof result.name === 'string' ? { name: result.name, arguments: result.arguments && typeof result.arguments === 'object' ? result.arguments : {} } : {}) };
}

async function runVariant({ label, syntheticQueries, dataset, cases, catalog, options, runRagEval, createTarget, evaluateCalls }) {
  const observations = new Map();
  const observeCall = async ({ evalCase, candidates }) => {
    const observation = options.provider === 'ollama' ? await modelObservation(options.model, evalCase, candidates, catalog) : fakeObservation({ evalCase, candidates });
    observations.set(evalCase.id, observation);
    return observation;
  };
  const target = createTarget(catalog, syntheticQueries, options.topK, observeCall, cases);
  const report = await runRagEval(dataset, target, { topK: options.topK, runId: `tool-retrieval-${label}`,
    metadata: { evaluator: 'run-tool-retrieval-eval', variant: label, provider: options.provider, model: options.provider === 'ollama' ? options.model : 'deterministic-fixture', syntheticQueryCount: Object.values(syntheticQueries).reduce((sum, values) => sum + values.length, 0) } });
  const recallValues = report.cases.map(item => item.retrieval?.recallAtK).filter(value => typeof value === 'number');
  const completenessValues = cases.map(item => {
    const result = report.cases.find(candidate => candidate.caseId === item.id);
    const evidence = result?.status === 'completed' ? result.evidence ?? [] : [];
    return item.relevantTools.length > 0 && result?.status === 'completed' ? item.relevantTools.every(tool => evidence.some(candidate => candidate.evidenceId === tool)) ? 1 : 0 : null;
  }).filter(value => typeof value === 'number');
  return { report, observations, caseStatuses: report.cases.map(item => ({ caseId: item.caseId, status: item.status, error: item.error })), callMetrics: evaluateCalls(catalog, cases, observations), retrieval: {
    recallAtK: recallValues.length ? recallValues.reduce((sum, value) => sum + value, 0) / recallValues.length : null,
    completenessAtK: completenessValues.length ? completenessValues.reduce((sum, value) => sum + value, 0) / completenessValues.length : null,
    evaluatedQueries: recallValues.length,
  } };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArguments(args);
  if (options.help) { console.log('Usage: node scripts/run-tool-retrieval-eval.mjs [--provider fake|ollama] [--synthetic-provider fake|ollama] [--model model] [--top-k 1..10] [--generate-synthetic] [--fixture path] [--output path]'); return 0; }
  const fixture = JSON.parse(await readFile(options.fixture, 'utf8'));
  if (fixture.schemaVersion !== 'tool-retrieval/v1' || !Array.isArray(fixture.catalog) || !Array.isArray(fixture.cases)) throw new Error('invalid tool retrieval fixture');
  const { REPORT_TOOL_NAMES } = await import('../src/lib/mirofish/report-tools.ts');
  if (!fixture.catalog.every(tool => REPORT_TOOL_NAMES.includes(tool.name))) throw new Error('fixture contains an unregistered report tool');
  const [{ createToolRetrievalDataset, createToolRetrievalTarget, evaluateToolCalls, templateSyntheticQueries }, { runRagEval }] = await Promise.all([import('../src/lib/rag/eval/tool-retrieval.ts'), import('../src/lib/rag/eval/runner.ts')]);
  const syntheticQueries = await generateSyntheticQueries(fixture.catalog, options);
  const dataset = createToolRetrievalDataset(fixture.catalog, fixture.cases);
  const baseline = await runVariant({ label: 'baseline', syntheticQueries: {}, dataset, cases: fixture.cases, catalog: fixture.catalog, options, runRagEval, createTarget: createToolRetrievalTarget, evaluateCalls: evaluateToolCalls });
  const enhanced = await runVariant({ label: 'synthetic', syntheticQueries, dataset, cases: fixture.cases, catalog: fixture.catalog, options, runRagEval, createTarget: createToolRetrievalTarget, evaluateCalls: evaluateToolCalls });
  const artifact = { schemaVersion: 'tool-retrieval-eval/v1', fixture: path.relative(root, options.fixture), options: { provider: options.provider, syntheticProvider: options.syntheticProvider, model: options.model, topK: options.topK }, syntheticQueries, variants: { baseline: { retrieval: baseline.retrieval, calls: baseline.callMetrics, caseStatuses: baseline.caseStatuses }, synthetic: { retrieval: enhanced.retrieval, calls: enhanced.callMetrics, caseStatuses: enhanced.caseStatuses } } };
  await mkdir(path.dirname(options.output), { recursive: true }); await writeFile(options.output, JSON.stringify(artifact, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ output: options.output, topK: options.topK, baseline: artifact.variants.baseline, synthetic: artifact.variants.synthetic }, null, 2));
  return 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
