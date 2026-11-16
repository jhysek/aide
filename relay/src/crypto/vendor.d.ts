declare module 'libsodium-wrappers-sumo' {
  const sodium: import('./sodium.js').Sodium & { ready: Promise<void> };
  export default sodium;
}
