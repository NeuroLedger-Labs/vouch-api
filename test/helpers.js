import { generateKeyPairSync, sign, randomBytes } from 'node:crypto';
import { encode, VERSION } from '../src/strkey.js';
import { signedMessageHash } from '../src/auth.js';

export function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { address: encode(VERSION.account, raw), signMessage: (m) => sign(null, signedMessageHash(m), privateKey).toString('base64') };
}
export const tokenAddr = () => encode(VERSION.contract, randomBytes(32));
