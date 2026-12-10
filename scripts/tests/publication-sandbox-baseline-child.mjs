import { readSandboxConfig } from '../../deploy/publication-sandbox/sandbox.mjs';
import { bootstrapSandbox, verifySandbox } from '../../deploy/publication-sandbox/bootstrap.mjs';

// The parent owns this fresh ID and kills this process at the bootstrap deadline.
try {
  const [id, extra] = process.argv.slice(2);
  if (!/^[a-f0-9]{24}$/.test(id ?? '') || extra) throw new Error('Invalid fresh sandbox ID.');
  const config = readSandboxConfig(id, { bootstrap: true });
  await bootstrapSandbox(config);
  const diagnostics = await verifySandbox(config);
  process.stdout.write(JSON.stringify(diagnostics));
} catch {
  // SDK errors may contain credentials; only the parent reports a safe stage.
  process.stderr.write('Fresh sandbox bootstrap or verification failed.\n');
  process.exitCode = 1;
}
