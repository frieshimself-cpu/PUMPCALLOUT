import { readFileSync } from 'node:fs';
import { WalletRegistry } from '../src/wallets/registry.js';

export const REGISTRY_RAW = readFileSync(new URL('../config/registry.example.json', import.meta.url), 'utf8');
export const registry = () => WalletRegistry.parse(REGISTRY_RAW);

export const TREASURY = '0x1111111111111111111111111111111111111111';
export const FUNDING = '0x2222222222222222222222222222222222222222';
export const REWARDS = '0x3333333333333333333333333333333333333333';
export const HOT1 = '0x4444444444444444444444444444444444444444';
export const STRANGER = '0x9999999999999999999999999999999999999999';

export const HOT2 = '0x5555555555555555555555555555555555555555';

/** Example registry plus a second hot wallet on the same market. */
export const REGISTRY2_RAW = (() => {
  const doc = JSON.parse(REGISTRY_RAW);
  doc.wallets.push({ ...doc.wallets[3], address: HOT2, label: 'PUMPCALLOUT MM #2 (hot)' });
  return JSON.stringify(doc, null, 2);
})();
export const registry2 = () => WalletRegistry.parse(REGISTRY2_RAW);

export const stubSigner = (reg: WalletRegistry, address: string) => ({
  entry: reg.requireActive(address, { tier: 'hot' }),
  signDigest: async () => new Uint8Array(65),
});
