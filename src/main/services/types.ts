/** Services accept the desktop API arguments, but may return synchronously. */
export type Service<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => R | Awaited<R> : never
}
