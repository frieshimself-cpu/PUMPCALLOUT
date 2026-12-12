/**
 * Public wallet registry.
 *
 * The registry is the source of truth for which addresses belong to the
 * protocol. It is published as-is (config/registry.json) and mirrored into
 * the disclosure database. Every component that moves funds or places orders
 * resolves its wallet through this class, so an unregistered wallet cannot be
 * operated by the system.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const TIERS = ['cold', 'warm', 'hot'] as const;
export type Tier = (typeof TIERS)[number];

export const ROLES = ['treasury', 'funding', 'market_maker', 'reward_receiver'] as const;
export type Role = (typeof ROLES)[number];

export const CUSTODY = ['multisig', 'hardware', 'kms'] as const;
export type Custody = (typeof CUSTODY)[number];

const EntrySchema = z
  .object({
    address: z.string().min(20).max(128),
    label: z.string().min(3).max(64),
    tier: z.enum(TIERS),
    role: z.enum(ROLES),
    custody: z.enum(CUSTODY),
    /** Multisig threshold, e.g. "3-of-5". Required for multisig custody. */
    signers: z.string().regex(/^\d+-of-\d+$/).optional(),
    /** Required for market_maker wallets: which strategy/market it runs. */
    strategy: z.string().optional(),
    venue: z.string().optional(),
    added_at: z.string().datetime(),
    retired_at: z.string().datetime().nullable().default(null),
  })
  .superRefine((e, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${e.label}: ${message}` });
    // Custody follows tier. Hot keys are the only keys a process can use unattended.
    if (e.tier === 'cold' && !(e.custody === 'multisig' || e.custody === 'hardware')) fail('cold wallets must be multisig or hardware');
    if (e.tier === 'warm' && e.custody !== 'multisig') fail('warm wallets must be multisig');
    if (e.tier === 'hot' && e.custody !== 'kms') fail('hot wallets must be KMS-backed');
    if (e.custody === 'multisig' && !e.signers) fail('multisig wallets must declare signers (e.g. "2-of-3")');
    // Role follows tier.
    if (e.role === 'treasury' && e.tier !== 'cold') fail('treasury must be cold');
    if (e.role === 'funding' && e.tier !== 'warm') fail('funding must be warm');
    if (e.role === 'reward_receiver' && e.tier !== 'warm') fail('reward_receiver must be warm');
    if (e.role === 'market_maker') {
      if (e.tier !== 'hot') fail('market_maker must be hot');
      if (!e.strategy || !e.venue) fail('market_maker must declare strategy and venue');
    }
  });

const RegistrySchema = z.object({
  version: z.number().int().positive(),
  published_at: z.string().datetime(),
  wallets: z.array(EntrySchema).min(1),
});

export type RegistryEntry = z.infer<typeof EntrySchema>;
export type RegistryDoc = z.infer<typeof RegistrySchema>;

/** EVM addresses are case-insensitive; base58 (e.g. Solana) addresses are not. */
export function normalizeAddress(address: string): string {
  return address.startsWith('0x') ? address.toLowerCase() : address;
}

export class RegistryError extends Error {}

export class WalletRegistry {
  private readonly byAddress = new Map<string, RegistryEntry>();
  /** sha256 of the published file, recorded alongside every registry version. */
  readonly contentSha256: string;

  constructor(readonly doc: RegistryDoc, rawContent?: string) {
    const labels = new Set<string>();
    for (const entry of doc.wallets) {
      const addr = normalizeAddress(entry.address);
      if (this.byAddress.has(addr)) throw new RegistryError(`duplicate address ${addr}`);
      if (labels.has(entry.label)) throw new RegistryError(`duplicate label ${entry.label}`);
      labels.add(entry.label);
      this.byAddress.set(addr, { ...entry, address: addr });
    }
    for (const role of ['treasury', 'funding', 'reward_receiver'] as const) {
      if (this.active({ role }).length !== 1) throw new RegistryError(`exactly one active ${role} wallet is required`);
    }
    this.contentSha256 = createHash('sha256').update(rawContent ?? JSON.stringify(doc)).digest('hex');
  }

  static parse(raw: string): WalletRegistry {
    return new WalletRegistry(RegistrySchema.parse(JSON.parse(raw)), raw);
  }

  static fromFile(path: string): WalletRegistry {
    return WalletRegistry.parse(readFileSync(path, 'utf8'));
  }

  get(address: string): RegistryEntry | undefined {
    return this.byAddress.get(normalizeAddress(address));
  }

  /** True for any address that has ever been registered, retired or not: history stays attributed. */
  isProtocolAddress(address: string): boolean {
    return this.byAddress.has(normalizeAddress(address));
  }

  /** Resolve an address the system is about to use. Throws unless it is registered, active, and matches. */
  requireActive(address: string, expect: { tier?: Tier; role?: Role } = {}): RegistryEntry {
    const entry = this.get(address);
    if (!entry) throw new RegistryError(`address ${address} is not in the public registry`);
    if (entry.retired_at) throw new RegistryError(`${entry.label} is retired`);
    if (expect.tier && entry.tier !== expect.tier) throw new RegistryError(`${entry.label} is ${entry.tier}, expected ${expect.tier}`);
    if (expect.role && entry.role !== expect.role) throw new RegistryError(`${entry.label} is ${entry.role}, expected ${expect.role}`);
    return entry;
  }

  active(filter: { tier?: Tier; role?: Role } = {}): RegistryEntry[] {
    return [...this.byAddress.values()].filter(
      (e) => !e.retired_at && (!filter.tier || e.tier === filter.tier) && (!filter.role || e.role === filter.role),
    );
  }

  one(role: Role): RegistryEntry {
    const [entry] = this.active({ role });
    if (!entry) throw new RegistryError(`no active ${role}`);
    return entry;
  }
}
