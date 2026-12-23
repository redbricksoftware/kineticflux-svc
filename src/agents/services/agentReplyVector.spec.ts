import { KEM_DHKEM_X25519_HKDF_SHA256 } from 'hpke';
import { agentReplyContext } from '@kineticflux/shared-dto/agents/agentSecrets';
import { agentReplySuite, HpkeAgentReplySealer } from './agentReplySealer.service.js';
import vector from '../../../test/agentReplyVector.json' with { type: 'json' };

/** The same file is in the runner, which opens it: both sides then have the same suite, context and encoding. */
describe('the reply that svc and the runner agree on (D95)', () => {
  const ikm = (n: number) => new Uint8Array(32).fill(n);
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

  it('is what svc makes with the keys of the vector', async () => {
    const suite = agentReplySuite(() => {
      const kem = KEM_DHKEM_X25519_HKDF_SHA256();
      return Object.assign(Object.create(kem) as typeof kem, { GenerateKeyPair: () => kem.DeriveKeyPair(ikm(2), false) });
    });
    const { publicKey } = await suite.DeriveKeyPair(ikm(1));
    expect(b64(await suite.SerializePublicKey(publicKey))).toBe(vector.replyKey);
    const info = agentReplyContext(vector.request);
    expect(info).toBe(vector.context);
    const { encapsulatedSecret, ciphertext } = await suite.Seal(publicKey, Buffer.from(vector.plaintext), { info: Buffer.from(info) });
    expect({ enc: b64(encapsulatedSecret), ciphertext: b64(ciphertext) }).toEqual(vector.sealed);
  });

  it('is opened in the same way when the sealer of the app has made it', async () => {
    const suite = agentReplySuite();
    const { enc, ciphertext } = await new HpkeAgentReplySealer().seal(vector.replyKey, agentReplyContext(vector.request), vector.plaintext);
    const opened = await suite.Open(await suite.DeriveKeyPair(ikm(1)), Buffer.from(enc, 'base64url'), Buffer.from(ciphertext, 'base64url'), { info: Buffer.from(vector.context) });
    expect(Buffer.from(opened).toString()).toBe(vector.plaintext);
  });
});
