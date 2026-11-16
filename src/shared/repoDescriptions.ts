/** Returns only a repository's own, string-valued description. */
export function getRepoDescription(descriptions: Record<string, string> | undefined, repoPath: string): string {
  if (!descriptions || !Object.hasOwn(descriptions, repoPath)) return ''
  const text = descriptions[repoPath]
  return typeof text === 'string' ? text : ''
}
