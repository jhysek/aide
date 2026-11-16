/** Portable subset of libsodium-wrappers-sumo. An adapter for native sodium must use
 * these Uint8Array return values, and URLSAFE_NO_PADDING base64. */
export interface Sodium {
  base64_variants: { URLSAFE_NO_PADDING: number };
  to_base64(input: Uint8Array, variant: number): string;
  from_base64(input: string, variant: number): Uint8Array;
  randombytes_buf(length: number): Uint8Array;
  crypto_generichash(length: number, input: Uint8Array | string, key?: Uint8Array): Uint8Array;
  crypto_hash_sha256(input: Uint8Array): Uint8Array;
  crypto_sign_seed_keypair(seed: Uint8Array): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_detached(message: string, key: Uint8Array): Uint8Array;
  crypto_sign_verify_detached(signature: Uint8Array, message: string, key: Uint8Array): boolean;
  crypto_kx_seed_keypair(seed: Uint8Array): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_kx_client_session_keys(publicKey: Uint8Array, privateKey: Uint8Array, peerKey: Uint8Array): { sharedRx: Uint8Array; sharedTx: Uint8Array };
  crypto_kx_server_session_keys(publicKey: Uint8Array, privateKey: Uint8Array, peerKey: Uint8Array): { sharedRx: Uint8Array; sharedTx: Uint8Array };
  crypto_aead_xchacha20poly1305_ietf_encrypt(message: Uint8Array, aad: Uint8Array, secretNonce: null, nonce: Uint8Array, key: Uint8Array): Uint8Array;
  crypto_aead_xchacha20poly1305_ietf_decrypt(secretNonce: null, ciphertext: Uint8Array, aad: Uint8Array, nonce: Uint8Array, key: Uint8Array): Uint8Array;
}
