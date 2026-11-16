import { beforeAll, describe, it, expect } from 'vitest';
import { createCrypto, type CryptoSuite, PairingInitiator, PairingResponder, SessionInitiator, SessionResponder, chunkPayload, ChunkAssembler, encodePairingQr, parsePairingQr } from '../src/crypto/index.js';
let crypto: CryptoSuite;
beforeAll(async () => { crypto = await createCrypto(); });
function sessions() {
  const phone = crypto.identity(), desktop = crypto.identity();
  const initiator = new SessionInitiator(crypto,phone,desktop.publicKey);
  const responder = new SessionResponder(crypto,desktop,phone.publicKey,initiator.start());
  const result = initiator.finish(responder.reply);
  return { a: result.session, b: responder.finish(result.message) };
}
describe('libsodium client encryption', () => {
  it('roundtrips serialized identities and refuses mismatched keys', () => {
    const identity = crypto.identity(); expect(crypto.restoreIdentity(crypto.serializeIdentity(identity))).toEqual(identity);
    expect(() => crypto.restoreIdentity(JSON.stringify({ ...identity, deviceId: crypto.identity().deviceId }))).toThrow();
  });
  it('proves both identities with the QR secret and pins the desktop key', () => {
    const desktop = crypto.identity(), phone = crypto.identity(), qr = crypto.createPairingOffer(desktop,'wss://relay.example.com/v1/ws');
    expect(parsePairingQr(encodePairingQr(qr,crypto),crypto)).toEqual(qr);
    const a = new PairingInitiator(crypto,phone,qr), b = new PairingResponder(crypto,desktop,qr,phone.publicKey);
    b.confirm(a.accept(b.accept(a.start())));
    const bad = new PairingInitiator(crypto,phone,{ ...qr, pairingSecret: crypto.encode(crypto.random(32)) });
    expect(() => new PairingResponder(crypto,desktop,qr,phone.publicKey).accept(bad.start())).toThrow();
    const attacker = crypto.identity(), forged = { ...qr, desktopKey: attacker.publicKey, desktopId: attacker.deviceId };
    const mitm = new PairingResponder(crypto,attacker,forged,phone.publicKey);
    const honest = new PairingInitiator(crypto,phone,qr);
    expect(() => honest.accept(mitm.accept(honest.start()))).toThrow();
    expect(() => parsePairingQr(encodePairingQr(qr,crypto),crypto,qr.expiresAt)).toThrow();
  });
  it('authenticates both ephemeral keys and rejects replay, wrong peers and tampering', () => {
    const { a,b } = sessions(), other = sessions();
    const frame = a.encrypt({ kind: 'event', seq: 1, name: 'private', data: 'source code' });
    expect(() => other.b.decrypt(frame)).toThrow();
    expect(b.decrypt(frame)).toMatchObject({ data: 'source code' }); expect(() => b.decrypt(frame)).toThrow(/Replayed/);
    expect(() => a.decrypt({ ...frame, counter: 0 })).toThrow();
    const phone = crypto.identity(), desktop = crypto.identity(), attacker = crypto.identity();
    const init = new SessionInitiator(crypto,phone,desktop.publicKey);
    const response = new SessionResponder(crypto,attacker,phone.publicKey,init.start());
    expect(() => init.finish(response.reply)).toThrow();
    expect(a.decrypt(b.encrypt({ kind: 'resume', lastSeq: 1 }))).toEqual({ kind: 'resume', lastSeq: 1 });
  });
  it('bounds chunk memory, validates the full hash and expires abandoned transfers', () => {
    let now = 0; const data = crypto.random(1024 * 1024 + 7), chunks = chunkPayload(crypto,data,'image/png');
    const assembler = new ChunkAssembler(crypto,() => now); let result;
    for (const chunk of chunks) result = assembler.add(chunk);
    expect(result!.data).toEqual(data);
    assembler.add(chunks[0]); now = 61_000; expect(() => assembler.add(chunks[1])).toThrow();
    const damaged = chunks.map(chunk => chunk.kind === 'chunk' ? { ...chunk, sha256: crypto.hash('wrong') } : chunk);
    expect(() => { for (const chunk of damaged) assembler.add(chunk); }).toThrow(/hash/);
  });
});
