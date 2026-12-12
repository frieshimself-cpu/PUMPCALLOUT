import { describe, expect, it } from 'vitest';
import { WalletRegistry } from '../src/wallets/registry.js';
import { evaluateTransfer } from '../src/wallets/policy.js';
import { planFunding } from '../src/wallets/funding.js';
import { assertNoRawKeysInEnv, KmsHotSigner, type KmsClient } from '../src/wallets/keys.js';
import { REGISTRY_RAW, registry, TREASURY, FUNDING, REWARDS, HOT1, STRANGER } from './helpers.js';

const req = (from: string, to: string, amountUsd: number) => ({ from, to, asset: 'USDC', amount: amountUsd, amountUsd });

describe('registry', () => {
  it('loads the example and normalises EVM addresses', () => {
    const r = registry();
    expect(r.get(HOT1.toUpperCase().replace('0X', '0x'))?.label).toBe('PUMPCALLOUT MM #1 (hot)');
    expect(r.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a hot wallet that is not KMS-backed', () => {
    const doc = JSON.parse(REGISTRY_RAW);
    doc.wallets[3].custody = 'multisig';
    doc.wallets[3].signers = '1-of-1';
    expect(() => WalletRegistry.parse(JSON.stringify(doc))).toThrow(/hot wallets must be KMS-backed/);
  });

  it('rejects duplicate labels', () => {
    const doc = JSON.parse(REGISTRY_RAW);
    doc.wallets.push({ ...doc.wallets[3], address: '0x5555555555555555555555555555555555555555' });
    expect(() => WalletRegistry.parse(JSON.stringify(doc))).toThrow(/duplicate label/);
  });

  it('refuses unregistered and retired addresses', () => {
    const r = registry();
    expect(() => r.requireActive(STRANGER)).toThrow(/not in the public registry/);
    const doc = JSON.parse(REGISTRY_RAW);
    doc.wallets[3].retired_at = '2026-12-10T00:00:00Z';
    const retired = WalletRegistry.parse(JSON.stringify(doc));
    expect(() => retired.requireActive(HOT1)).toThrow(/retired/);
    expect(retired.isProtocolAddress(HOT1)).toBe(true);
  });
});

describe('transfer policy', () => {
  const r = registry();
  it('auto-approves warm->hot within caps', () => expect(evaluateTransfer(r, req(FUNDING, HOT1, 10_000), 0).kind).toBe('auto'));
  it('needs cosign above per-tx cap', () => expect(evaluateTransfer(r, req(FUNDING, HOT1, 30_000), 0).kind).toBe('cosign'));
  it('needs cosign when daily cap would be exceeded', () => expect(evaluateTransfer(r, req(FUNDING, HOT1, 10_000), 95_000).kind).toBe('cosign'));
  it('auto-approves hot->warm sweeps', () => expect(evaluateTransfer(r, req(HOT1, FUNDING, 50_000), 0).kind).toBe('auto'));
  it('never automates cold', () => expect(evaluateTransfer(r, req(TREASURY, FUNDING, 1), 0).kind).toBe('cosign'));
  it('denies cold->hot', () => expect(evaluateTransfer(r, req(TREASURY, HOT1, 1), 0).kind).toBe('deny'));
  it('denies hot->rewards', () => expect(evaluateTransfer(r, req(HOT1, REWARDS, 1), 0).kind).toBe('deny'));
  it('denies any unregistered destination', () => {
    const d = evaluateTransfer(r, req(HOT1, STRANGER, 1), 0);
    expect(d).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/not in the public registry/) });
  });
});

describe('funding planner', () => {
  const r = registry();
  const bal = (quoteUsd: number, native = 1) => [{ address: HOT1, quoteAsset: 'USDC', quoteUsd, nativeAsset: 'ETH', native }];

  it('tops up below floor to target', () => {
    const [i] = planFunding(r, bal(4_000), 3_000, 0);
    expect(i).toMatchObject({ from: FUNDING, to: HOT1, amountUsd: 16_000, purpose: 'top_up', decision: { kind: 'auto' } });
  });
  it('sweeps above ceiling back to target', () => {
    const [i] = planFunding(r, bal(45_000), 3_000, 0);
    expect(i).toMatchObject({ from: HOT1, to: FUNDING, amountUsd: 25_000, purpose: 'sweep', decision: { kind: 'auto' } });
  });
  it('does nothing inside the band', () => expect(planFunding(r, bal(20_000), 3_000, 0)).toEqual([]));
  it('tops up gas', () => {
    const [i] = planFunding(r, bal(20_000, 0.1), 3_000, 0);
    expect(i).toMatchObject({ asset: 'ETH', amount: 1.9, purpose: 'gas_top_up' });
    expect(i!.amountUsd).toBeCloseTo(5_700);
  });
  it('refuses to plan for an unregistered hot wallet', () => {
    expect(() => planFunding(r, [{ ...bal(0)[0]!, address: STRANGER }], 3_000, 0)).toThrow();
  });
});

describe('keys', () => {
  it('rejects raw keys in env without echoing them', () => {
    const secret = 'ab'.repeat(32);
    let msg = '';
    try {
      assertNoRawKeysInEnv({ PK: secret });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/PK looks like a hex private key/);
    expect(msg).not.toContain(secret);
    expect(() => assertNoRawKeysInEnv({ SEED: 'abandon '.repeat(11) + 'about' })).toThrow(/mnemonic/);
    expect(() => assertNoRawKeysInEnv({ PATH: '/usr/bin', KMS_KEY_ID: 'arn:aws:kms:us-east-1:1:key/abc' })).not.toThrow();
  });

  it('binds a hot signer only when the KMS key derives to the registered address', async () => {
    const kms = (addr: string): KmsClient => ({ sign: async () => new Uint8Array(65), addressOf: async () => addr });
    const r = registry();
    await expect(KmsHotSigner.bind(r, HOT1, { [HOT1]: 'k1' }, kms(HOT1))).resolves.toBeInstanceOf(KmsHotSigner);
    await expect(KmsHotSigner.bind(r, HOT1, { [HOT1]: 'k1' }, kms(STRANGER))).rejects.toThrow(/derives to/);
    await expect(KmsHotSigner.bind(r, FUNDING, { [FUNDING]: 'k1' }, kms(FUNDING))).rejects.toThrow(/expected hot/);
  });
});
