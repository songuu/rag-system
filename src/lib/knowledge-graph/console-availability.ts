export function isKnowledgeGraphConsoleAvailable(
  env: Pick<NodeJS.ProcessEnv, 'NODE_ENV'> = process.env
): boolean {
  return env.NODE_ENV !== 'production';
}
