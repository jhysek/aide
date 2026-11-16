import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

/** Check the nearest existing ancestor too, so a symlink cannot redirect a new directory. */
export function canonicalPath(path: string): string {
  const abs = resolve(path)
  let ancestor = abs
  for (;;) {
    try { lstatSync(ancestor); break } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      ancestor = dirname(ancestor)
    }
  }
  return resolve(realpathSync(ancestor), relative(ancestor, abs))
}

export function projectPath(root: string, path: string): string {
  const fail = () => new Error(`Resolve repository path failed in ${root} for ${path}: path must stay inside the project folder.`)
  if (!path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw fail()
  const abs = resolve(root, path)
  const outside = (base: string, target: string) => {
    const rel = relative(base, target)
    return rel === '..' || rel.startsWith('../') || isAbsolute(rel)
  }
  if (outside(resolve(root), abs) || outside(realpathSync(root), canonicalPath(abs))) throw fail()
  return abs
}
