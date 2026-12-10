import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The caller supplies its verified, newly allocated private directory. Never
// infer a result from SDK/model stdout or from a caller-supplied result path.
export const sandboxResultPath = folder => join(folder, 'publication-result.json');
export function writeSandboxResult(folder, result) {
  writeFileSync(sandboxResultPath(folder), JSON.stringify(result), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}
export function readSandboxResult(folder) {
  return JSON.parse(readFileSync(sandboxResultPath(folder), 'utf8'));
}
