/**
 * Transfer policy: the only routes funds may take between tiers.
 *
 *   cold treasury ──(manual, multisig)──▶ warm funding ──(auto ≤ caps)──▶ hot market_maker
 *         ▲                                    ▲  │                              │
 *         └──────(manual, multisig)────────────┘  └───────(auto sweep)◀──────────┘
 *
 *   reward claims land directly in the warm reward_receiver (see rewards/),
 *   which forwards to treasury or funding by co-signed transfer only.
 *
 * Anything not listed is denied, including any transfer to an address that is
 * not an active registry entry and any hot->hot transfer.
 */
import type { WalletRegistry, RegistryEntry, Role } from './registry.js';

export interface FundingLimits {
  /** Largest single automated warm->hot top-up. */
  warmToHotMaxPerTxUsd: number;
  /** Total automated warm->hot top-ups per UTC day, across all hot wallets. */
  warmToHotMaxDailyUsd: number;
}

export const DEFAULT_FUNDING_LIMITS: FundingLimits = {
  warmToHotMaxPerTxUsd: 25_000,
  warmToHotMaxDailyUsd: 100_000,
};

export interface TransferRequest {
  from: string;
  to: string;
  asset: string;
  amount: number;
  amountUsd: number;
}

export type Approval = 'auto' | 'cosign';
export type Decision = { kind: Approval; reason: string } | { kind: 'deny'; reason: string };

type RouteKey = `${Role}->${Role}`;
type RouteRule = (req: TransferRequest, autoSentTodayUsd: number, limits: FundingLimits) => Decision;

const ROUTES: Partial<Record<RouteKey, RouteRule>> = {
  'treasury->funding': () => ({ kind: 'cosign', reason: 'cold treasury movements are always manual' }),
  'funding->treasury': () => ({ kind: 'cosign', reason: 'returns to cold are manual' }),
  'funding->market_maker': (req, sent, limits) => {
    if (req.amountUsd > limits.warmToHotMaxPerTxUsd) {
      return { kind: 'cosign', reason: `top-up $${req.amountUsd} exceeds per-tx cap $${limits.warmToHotMaxPerTxUsd}` };
    }
    if (sent + req.amountUsd > limits.warmToHotMaxDailyUsd) {
      return { kind: 'cosign', reason: `daily auto cap $${limits.warmToHotMaxDailyUsd} would be exceeded` };
    }
    return { kind: 'auto', reason: 'top-up within caps' };
  },
  'market_maker->funding': () => ({ kind: 'auto', reason: 'sweep to warm' }),
  'reward_receiver->treasury': () => ({ kind: 'cosign', reason: 'reward forwarding is manual' }),
  'reward_receiver->funding': () => ({ kind: 'cosign', reason: 'reward forwarding is manual' }),
};

export function evaluateTransfer(
  registry: WalletRegistry,
  req: TransferRequest,
  autoSentTodayUsd: number,
  limits: FundingLimits = DEFAULT_FUNDING_LIMITS,
): Decision {
  if (!(req.amount > 0) || !(req.amountUsd >= 0)) return { kind: 'deny', reason: 'amount must be positive' };
  let from: RegistryEntry, to: RegistryEntry;
  try {
    from = registry.requireActive(req.from);
    to = registry.requireActive(req.to);
  } catch (err) {
    return { kind: 'deny', reason: (err as Error).message };
  }
  if (from.address === to.address) return { kind: 'deny', reason: 'self-transfer' };
  const rule = ROUTES[`${from.role}->${to.role}`];
  if (!rule) return { kind: 'deny', reason: `route ${from.role}->${to.role} is not permitted` };
  return rule(req, autoSentTodayUsd, limits);
}
