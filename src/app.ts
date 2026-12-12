/**
 * Process wiring.
 *
 * Startup order:
 *   1. refuse to start if raw key material is in the environment
 *   2. publish the registry to the disclosure DB (idempotent; refuses a changed file under an old version)
 *   3. bind each registered market-maker wallet to its KMS key (fails if the key derives elsewhere)
 *   4. start runners, heartbeat, funding loop, claim loop
 *
 * Every registered market-maker wallet must have a MarketSpec and vice versa,
 * so the process cannot run a wallet the registry does not list.
 */
import type { WalletRegistry } from './wallets/registry.js';
import { assertNoRawKeysInEnv, KmsHotSigner, type HotKeyMap, type KmsClient } from './wallets/keys.js';
import { FundingLoop, type ObservedTransfer, type TransferExecutor } from './wallets/fundingLoop.js';
import type { FundingTargets, HotBalance } from './wallets/funding.js';
import type { FundingLimits } from './wallets/policy.js';
import { DEFAULT_QUOTE_CONFIG, type QuoteConfig } from './quoting/engine.js';
import { CircuitBreaker } from './risk/breakers.js';
import { ClaimLoop, DEFAULT_CLAIM_CONFIG, type ClaimConfig, type RewardSource } from './rewards/claimLoop.js';
import { PgDisclosureSink, type Queryable } from './disclosure/pgSink.js';
import { OwnOrderBook } from './trading/orderManager.js';
import { StrategyRunner } from './trading/runner.js';
import { every, systemClock, type Clock } from './util/clock.js';
import type { BookTop, Fill, VenueAdapter } from './venue/types.js';

export interface MarketSpec {
  wallet: string;
  baseAsset: string;
  quoteAsset: string;
  allocatedCapitalUsd: number;
  initial: { inventory: number; cash: number };
  quoteConfig?: Partial<QuoteConfig>;
}

export interface AppDeps {
  registry: WalletRegistry;
  db: Queryable;
  kms: KmsClient;
  hotKeys: HotKeyMap;
  /** Keyed by the venue name in the registry entry's `venue` field ("<venue>:<market>"). */
  venues: Record<string, VenueAdapter>;
  markets: MarketSpec[];
  referencePrice(venue: string, market: string): number;
  gasNative(wallet: string): number;
  gasFloorNative: number;
  rewards: RewardSource;
  transfers: TransferExecutor;
  balances(): Promise<HotBalance[]>;
  nativeUsd(): Promise<number>;
  quoteAsset: string;
  registrySourceUrl?: string;
  clock?: Clock;
  env?: NodeJS.ProcessEnv;
  /** Must stay well under the R3 budget (250 ms): stale-feed detection lag counts against it. */
  heartbeatMs?: number;
  fundingIntervalMs?: number;
  fundingTargets?: FundingTargets;
  fundingLimits?: FundingLimits;
  claimConfig?: ClaimConfig;
  onError?(err: unknown, where: string): void;
}

export interface App {
  runners: Map<string, StrategyRunner>;
  breakers: Map<string, CircuitBreaker>;
  funding: FundingLoop;
  claims: ClaimLoop;
  sink: PgDisclosureSink;
  onBook(venue: string, book: BookTop): void;
  onFill(fill: Fill): void;
  observeTransfer(t: ObservedTransfer): Promise<void>;
  resetBreaker(wallet: string, operator: string, reason: string): void;
  runFunding(): Promise<void>;
  flush(): Promise<void>;
  stop(): void;
}

export function parseVenue(field: string | undefined): { venue: string; market: string } {
  const i = field?.indexOf(':') ?? -1;
  if (!field || i <= 0 || i === field.length - 1) throw new Error(`registry venue must be "<venue>:<market>", got ${field}`);
  return { venue: field.slice(0, i), market: field.slice(i + 1) };
}

export async function startApp(deps: AppDeps): Promise<App> {
  const clock = deps.clock ?? systemClock;
  const heartbeatMs = deps.heartbeatMs ?? 100;
  const onError = deps.onError ?? ((err, where) => console.error(`[${where}]`, err));
  const { registry } = deps;

  assertNoRawKeysInEnv(deps.env ?? process.env);

  const sink = new PgDisclosureSink(deps.db);
  await sink.publishRegistry(registry, deps.registrySourceUrl);

  const mmWallets = registry.active({ role: 'market_maker' });
  const specs = new Map(deps.markets.map((m) => [registry.requireActive(m.wallet, { role: 'market_maker' }).address, m]));
  for (const w of mmWallets) if (!specs.has(w.address)) throw new Error(`no MarketSpec for registered wallet ${w.label}`);

  const ownBook = new OwnOrderBook();
  const runners = new Map<string, StrategyRunner>();
  const breakers = new Map<string, CircuitBreaker>();
  const byVenueMarket = new Map<string, StrategyRunner[]>();

  for (const entry of mmWallets) {
    const spec = specs.get(entry.address)!;
    const { venue: venueName, market } = parseVenue(entry.venue);
    const venue = deps.venues[venueName];
    if (!venue) throw new Error(`no adapter for venue ${venueName} (${entry.label})`);
    const signer = await KmsHotSigner.bind(registry, entry.address, deps.hotKeys, deps.kms);
    const breaker = new CircuitBreaker(entry.address, sink, undefined, (err) => onError(err, `breaker ${entry.label}`));
    // A halt survives restarts: only an operator reset clears it.
    breaker.restoreHalt(await sink.unresolvedHalts(entry.address));
    const runner = new StrategyRunner({
      registry, entry, market, venue, signer, ownBook, breaker, clock, sink,
      baseAsset: spec.baseAsset,
      quoteAsset: spec.quoteAsset,
      quoteConfig: { ...DEFAULT_QUOTE_CONFIG, ...spec.quoteConfig },
      allocatedCapitalUsd: spec.allocatedCapitalUsd,
      initial: spec.initial,
      referencePrice: () => deps.referencePrice(venueName, market),
      gas: () => ({ native: deps.gasNative(entry.address), floor: deps.gasFloorNative }),
      onError: (err) => onError(err, `runner ${entry.label}`),
    });
    runners.set(entry.address, runner);
    breakers.set(entry.address, breaker);
    const key = `${venueName}:${market}`;
    byVenueMarket.set(key, [...(byVenueMarket.get(key) ?? []), runner]);
  }

  const funding = new FundingLoop(
    registry, deps.transfers, sink,
    {
      onUnexpectedOutflow: (wallet) => runners.get(wallet)?.noteUnexpectedOutflow(),
      onCapitalFlow: (wallet, _asset, amount) => runners.get(wallet)?.applyCapitalFlow(amount),
    },
    clock, deps.quoteAsset, deps.fundingTargets, deps.fundingLimits,
  );

  const DAY = 86_400_000;
  funding.seedSentToday(await sink.autoTopUpsSince(Math.floor(clock.now() / DAY) * DAY));

  const claims = new ClaimLoop(
    registry, deps.rewards, sink,
    (wallet) => runners.get(wallet)?.mode ?? 'halted',
    deps.claimConfig ?? DEFAULT_CLAIM_CONFIG,
    clock,
  );

  let fundingRun: Promise<void> = Promise.resolve();
  const runFunding = () => {
    fundingRun = fundingRun
      .then(async () => {
        const [balances, px] = await Promise.all([deps.balances(), deps.nativeUsd()]);
        await funding.run(balances, px);
      })
      .catch((err) => onError(err, 'funding'));
    return fundingRun;
  };

  const stopHeartbeat = every(clock, heartbeatMs, () => {
    for (const r of runners.values()) r.heartbeat();
  });
  const stopFunding = every(clock, deps.fundingIntervalMs ?? 60_000, () => void runFunding());
  claims.start();

  return {
    runners,
    breakers,
    funding,
    claims,
    sink,
    onBook(venue, book) {
      const rs = byVenueMarket.get(`${venue}:${book.market}`);
      if (!rs) return;
      for (const r of rs) r.onBook(book);
    },
    onFill(fill) {
      const r = runners.get(registry.get(fill.wallet)?.address ?? '');
      if (!r) throw new Error(`fill for unknown wallet ${fill.wallet}`);
      r.onFill(fill);
    },
    observeTransfer: (t) => funding.observeTransfer(t),
    resetBreaker(wallet, operator, reason) {
      const addr = registry.requireActive(wallet, { role: 'market_maker' }).address;
      runners.get(addr)!.resetBreaker(operator, reason);
    },
    runFunding,
    async flush() {
      await fundingRun;
      await Promise.all([...runners.values()].map((r) => r.flush()));
    },
    stop() {
      stopHeartbeat();
      stopFunding();
      claims.stop();
    },
  };
}
