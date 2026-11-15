/** Returns only a repository's own, string-valued deploy command. */
export function getDeployCommand(commands: Record<string, string> | undefined, repoPath: string): string {
  if (!commands || !Object.hasOwn(commands, repoPath)) return ''
  const command = commands[repoPath]
  return typeof command === 'string' ? command : ''
}
