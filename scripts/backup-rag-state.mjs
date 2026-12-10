import { pathToFileURL } from 'node:url';
import { routerMain } from './lib/rag-backup-router.mjs';
export { createBackup, parseStateArguments } from './lib/rag-backup-state.mjs';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
    await routerMain('backup');
