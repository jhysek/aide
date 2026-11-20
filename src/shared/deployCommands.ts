/** Returns only a repository's own, string-valued deploy command. */
export function getDeployCommand(commands: Record<string, string> | undefined, repoPath: string): string {
  if (!commands || !Object.hasOwn(commands, repoPath)) return ''
  const command = commands[repoPath]
  return typeof command === 'string' ? command : ''
}

/** One verification command per line; ignore blank lines and comments. */
export function getVerifyCommands(commands: Record<string, string> | undefined, repoPath: string): string[] {
  return getDeployCommand(commands, repoPath).split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
}
