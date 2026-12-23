import { BadRequestException } from '@nestjs/common';
import { KEM_DHKEM_X25519_HKDF_SHA256 } from 'hpke';
import { agentReplySuite, HpkeAgentReplySealer } from './agentReplySealer.service.js';

const hex = (text: string) => Buffer.from(text, 'hex');
const b64 = (text: string) => Buffer.from(text, 'base64url');

/** RFC 9180, appendix A.1.1: base mode, X25519, HKDF-SHA256, AES-128-GCM. */
const RFC = {
  info: hex('4f6465206f6e2061204772656369616e2055726e'),
  ikmE: hex('7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234'),
  ikmR: hex('6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037'),
  pkRm: hex('3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d'),
  enc: '37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431',
  pt: hex('4265617574792069732074727574682c20747275746820626561757479'),
  ct: [
    'f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a',
    'af2d7e9ac9ae7e270f46ba1f975be53c09f8d875bdc8535458c2494e8a6eab251c03d0c22a56b8ca42c2063b84',
    '498dfcabd92e8acedc281e85af1cb4e3e31c7dc394a1ca20e173cb72516491588d96a19ad4a683518973dcc180',
  ],
};

describe('encrypted replies to agents (D95)', () => {
  const sealer = new HpkeAgentReplySealer();
  const suite = agentReplySuite();
  const CONTEXT = 'kf-agent-reply-v1\nrun\nagent\n1\nnonce\n';
  const SECRET = 'marker-Zq83 \u00e4\u{1f511}';

  const agentKey = async () => {
    const pair = await suite.GenerateKeyPair();
    return { pair, replyKey: Buffer.from(await suite.SerializePublicKey(pair.publicKey)).toString('base64url') };
  };
  type Pair = Awaited<ReturnType<typeof agentKey>>['pair'];
  const open = async (pair: Pair, context: string, { enc, ciphertext }: { enc: string; ciphertext: string }) => Buffer.from(await suite.Open(pair, b64(enc), b64(ciphertext), { info: Buffer.from(context) })).toString();

  it('encrypts as the test vectors of the RFC say', async () => {
    // The key that is new for every message is the one of the RFC here.
    const fixed = agentReplySuite(() => {
      const kem = KEM_DHKEM_X25519_HKDF_SHA256();
      return Object.assign(Object.create(kem) as typeof kem, { GenerateKeyPair: () => kem.DeriveKeyPair(RFC.ikmE, false) });
    });
    const { encapsulatedSecret, ctx } = await fixed.SetupSender(await fixed.DeserializePublicKey(RFC.pkRm), { info: RFC.info });
    expect(Buffer.from(encapsulatedSecret).toString('hex')).toBe(RFC.enc);
    for (const [i, expected] of RFC.ct.entries()) {
      expect(Buffer.from(await ctx.Seal(RFC.pt, Buffer.from(`Count-${i}`))).toString('hex')).toBe(expected);
    }
  });

  it('decrypts them as well', async () => {
    const ctx = await suite.SetupRecipient(await suite.DeriveKeyPair(RFC.ikmR), hex(RFC.enc), { info: RFC.info });
    for (const [i, ct] of RFC.ct.entries()) expect(Buffer.from(await ctx.Open(hex(ct), Buffer.from(`Count-${i}`)))).toEqual(RFC.pt);
  });

  it('is opened by the key and the context it was made for, and by no other', async () => {
    const [mine, other] = [await agentKey(), await agentKey()];
    const sealed = await sealer.seal(mine.replyKey, CONTEXT, SECRET);
    await expect(open(mine.pair, CONTEXT, sealed)).resolves.toBe(SECRET);
    await expect(open(other.pair, CONTEXT, sealed)).rejects.toThrow();
    await expect(open(mine.pair, `${CONTEXT}x`, sealed)).rejects.toThrow();
    for (const part of ['enc', 'ciphertext'] as const) {
      const changed = b64(sealed[part]);
      changed[3] ^= 1;
      await expect(open(mine.pair, CONTEXT, { ...sealed, [part]: changed.toString('base64url') })).rejects.toThrow();
    }
  });

  it('never makes the same reply twice', async () => {
    const { replyKey } = await agentKey();
    await sealer.assertUsable(replyKey);
    const [one, two] = [await sealer.seal(replyKey, CONTEXT, SECRET), await sealer.seal(replyKey, CONTEXT, SECRET)];
    expect(one.enc).not.toBe(two.enc);
    expect(one.ciphertext).not.toBe(two.ciphertext);
  });

  it.each([
    ['is too short', 'AAAA'],
    ['is empty', ''],
    ['gives everybody the shared secret', Buffer.alloc(32).toString('base64url')],
    ['does so, too', Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]).toString('base64url')],
  ])('refuses a key that %s, without the secret in the error', async (_name, replyKey) => {
    await expect(sealer.assertUsable(replyKey)).rejects.toBeInstanceOf(BadRequestException);
    const e: unknown = await sealer.seal(replyKey, CONTEXT, SECRET).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(e).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify([(e as BadRequestException).message, (e as BadRequestException).getResponse(), (e as BadRequestException).stack])).not.toContain('marker');
    expect((e as Error).cause).toBeUndefined();
  });
});
