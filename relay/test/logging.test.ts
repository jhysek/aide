import { expect, it } from 'vitest';
import { createLogger } from '../src/server/index.js';
it('redacts credentials, QR material and opaque payloads defensively', () => {
  let captured = '';
  const logger = createLogger('debug',{ write(chunk: string) { captured += chunk; } });
  logger.info({ event: 'test', token: 'push-token-private', signature: 'signature-private', pairingSecret: 'secret-private',
    payload: 'ciphertext-private', qr: 'qr-private', nested: { token: 'pairing-token-private', payload: 'plaintext-private' } });
  for (const secret of ['push-token-private','signature-private','secret-private','ciphertext-private','qr-private','pairing-token-private','plaintext-private']) expect(captured).not.toContain(secret);
  expect(captured).toContain('REDACTED');
});
