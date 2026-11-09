import { createStableErrorLog } from './security/error-redaction';

type AgenticFailurePhase = 'workflow' | 'semantic-cache-read' | 'semantic-cache-write';

// Only known source file names and numeric positions may leave the exception:
// stack messages and arbitrary frames can contain user or provider data.
const SAFE_FRAME = /(?:^|[/\\])(agentic-rag\.ts|langchain-state-workflow\.ts|semantic-cache\.ts|milvus-client\.ts|langchain-structured-output\.ts):(\d{1,7}):(\d{1,7})(?=\)?$)/;

export function createAgenticErrorDiagnostic(error: unknown, phase: AgenticFailurePhase) {
  const frames = error instanceof Error && typeof error.stack === 'string'
    ? error.stack.split(/\r?\n/).slice(1, 51).flatMap(line => {
        const match = SAFE_FRAME.exec(line.trim());
        return match ? [`${match[1]}:${match[2]}:${match[3]}`] : [];
      }).slice(0, 8)
    : [];
  return { phase, ...createStableErrorLog(error), frames };
}
