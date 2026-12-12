/**
 * Key storage.
 *
 *   cold  hardware wallets / multisig signers held offline by named operators.
 *         No cold key material ever exists on a server. The system can only
 *         produce unsigned proposals for cold wallets.
 *   warm  multisig (e.g. 2-of-3). The service never holds a warm key: it
 *         proposes, and human signers co-sign. Automated warm->hot top-ups go
 *         through a multisig module/policy scoped to registered hot addresses
 *         and capped by FundingLimits (see policy.ts).
 *   hot   one key per market-maker wallet, generated inside a KMS/HSM and
 *         non-exportable. The process holds a key *id*, never a private key.
 *
 * The process refuses to start if anything resembling raw key material is in
 * its environment.
 */
import type { WalletRegistry, RegistryEntry } from './registry.js';

/** Minimal KMS surface. Back it with AWS KMS, GCP KMS, a cloud HSM, or Vault transit. */
export interface KmsClient {
  /** Sign a pre-hashed digest with a non-exportable key. */
  sign(keyId: string, digest: Uint8Array): Promise<Uint8Array>;
  /** Address derived from the key's public key, for the startup binding check. */
  addressOf(keyId: string): Promise<string>;
}

export interface HotSigner {
  readonly entry: RegistryEntry;
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
}

/** Non-secret mapping from hot wallet address to KMS key id. Lives in config. */
export type HotKeyMap = Record<string, string>;

export class KmsHotSigner implements HotSigner {
  private constructor(readonly entry: RegistryEntry, private readonly keyId: string, private readonly kms: KmsClient) {}

  /**
   * Bind a registered hot wallet to its KMS key. Fails unless the wallet is an
   * active, registered, KMS-custodied hot wallet AND the key actually derives
   * to that address.
   */
  static async bind(registry: WalletRegistry, address: string, keys: HotKeyMap, kms: KmsClient): Promise<KmsHotSigner> {
    const entry = registry.requireActive(address, { tier: 'hot', role: 'market_maker' });
    const keyId = keys[entry.address] ?? keys[address];
    if (!keyId) throw new Error(`no KMS key id configured for ${entry.label}`);
    const derived = await kms.addressOf(keyId);
    if (registry.get(derived)?.address !== entry.address) {
      throw new Error(`KMS key ${keyId} derives to ${derived}, not ${entry.label} (${entry.address})`);
    }
    return new KmsHotSigner(entry, keyId, kms);
  }

  signDigest(digest: Uint8Array): Promise<Uint8Array> {
    return this.kms.sign(this.keyId, digest);
  }
}

const RAW_KEY_PATTERNS: Array<[string, RegExp]> = [
  ['hex private key', /^(0x)?[0-9a-fA-F]{64}$/],
  ['base58 64-byte secret key', /^[1-9A-HJ-NP-Za-km-z]{86,90}$/],
  ['JSON byte-array secret key', /^\[\s*\d{1,3}(\s*,\s*\d{1,3}){31,63}\s*\]$/],
  ['BIP-39 mnemonic', /^([a-z]{3,8}\s+){11}([a-z]{3,8})$|^([a-z]{3,8}\s+){23}([a-z]{3,8})$/],
];

/** Throws, naming the variable but never echoing its value, if raw key material is in the environment. */
export function assertNoRawKeysInEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const trimmed = value.trim();
    for (const [kind, pattern] of RAW_KEY_PATTERNS) {
      if (pattern.test(trimmed)) {
        throw new Error(`refusing to start: env var ${name} looks like a ${kind}. Hot keys must live in KMS.`);
      }
    }
  }
}
