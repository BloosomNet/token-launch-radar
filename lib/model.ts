// Token Launch Radar — empirical-Bayes sector valuation model, board selection,
// programmatic farm-plan generator, and static data serializer.
//
// Model overview (stated in the dashboard and audited per row):
//   1. deriveCategoryMultiples(snapshot):
//      Computes mcap_usd / tvl_usd across all live token-bearing non-CEX protocols,
//      takes the global median, and shrinks each category's median toward the global
//      median with prior weight PRIOR_WEIGHT = 4, bounded to [MIN_MULT, MAX_MULT].
//   2. computeMomentumFactor(change7d):
//      Clamps 7d TVL change to [-60%, +120%] and applies 1 + 0.35 * tanh(g / 45).
//   3. computeMaturityFactor(ageDays):
//      Uses listed_at days vs as_of (default 365 if unknown) in
//      0.70 + 0.45 * (1 - exp(-ageDays / 420)).
//   4. evaluateProtocol(protocol, asOf, multiples):
//      implied_value_usd = max(1, round(tvl_usd * catMult * momentum * maturity)).

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export interface CategoryMultiple {
  category: string;
  sample_size: number;
  raw_median: number | null;
  multiple: number;
}

export interface ModelConfig {
  version: string;
  prior_weight: number;
  min_multiple: number;
  max_multiple: number;
  raw_clamp_min: number;
  raw_clamp_max: number;
  momentum_amplitude: number;
  momentum_scale: number;
  growth_floor: number;
  growth_cap: number;
  maturity_base: number;
  maturity_span: number;
  maturity_half_life: number;
  unknown_age_days: number;
  global_median_multiple: number;
}

export const DEFAULT_CONFIG: Omit<ModelConfig, 'global_median_multiple'> = {
  version: 'bayes-sector-v1',
  prior_weight: 4,
  min_multiple: 0.08,
  max_multiple: 1.5,
  raw_clamp_min: 0.06,
  raw_clamp_max: 1.8,
  momentum_amplitude: 0.35,
  momentum_scale: 45,
  growth_floor: -60,
  growth_cap: 120,
  maturity_base: 0.7,
  maturity_span: 0.45,
  maturity_half_life: 420,
  unknown_age_days: 365,
};

export const BOARD_TARGET = 240;
export const LIVE_DISPLAY_LIMIT = 40;

export interface FarmStepDetail {
  action: string;
  cost: string;
  time: string;
  text: string;
}

export interface ValuationBreakdown {
  category_key: string;
  category_multiple: number;
  category_sample_size: number;
  growth_pct: number;
  momentum_factor: number;
  age_days: number | null;
  effective_age_days: number;
  maturity_factor: number;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  on_watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  model: ValuationBreakdown;
  farm_steps: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  on_watchlist: boolean;
  implied_value_usd: number;
  category_multiple: number;
  category_sample_size: number;
  momentum_factor: number;
  maturity_factor: number;
  farm_details: FarmStepDetail[];
}

export interface LiveBenchmarkRow {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  mcap_tvl_ratio: number | null;
  change_7d: number | null;
  symbol: string | null;
}

export interface RadarDataset {
  as_of: string;
  source: string;
  floor_usd: number;
  total_scanned: number;
  live_token_total: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  config: ModelConfig;
  category_multiples: CategoryMultiple[];
  rows: RadarRow[];
  live_benchmarks: LiveBenchmarkRow[];
}

export class SnapshotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotValidationError';
  }
}

const MS_PER_DAY = 86_400_000;
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;
const WRAPPED_WORD = /\bwrapped\b/i;
const EXCLUDED_NON_WL_CATEGORIES = new Set(['CEX', 'Canonical Bridge', 'Restaked BTC']);

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Parse and validate snapshot.json contents. */
export function parseSnapshot(rawText: string): Snapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SnapshotValidationError('snapshot.json is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SnapshotValidationError('snapshot.json root must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(obj.as_of)) {
    throw new SnapshotValidationError('snapshot.json missing YYYY-MM-DD as_of');
  }
  if (typeof obj.source !== 'string') {
    throw new SnapshotValidationError('snapshot.json missing source');
  }
  if (typeof obj.floor_usd !== 'number' || !Number.isSafeInteger(obj.floor_usd) || obj.floor_usd <= 0) {
    throw new SnapshotValidationError('snapshot.json missing positive integer floor_usd');
  }
  if (!Array.isArray(obj.protocols)) {
    throw new SnapshotValidationError('snapshot.json missing protocols array');
  }
  if (!Array.isArray(obj.watchlist) || obj.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotValidationError('snapshot.json missing watchlist string array');
  }

  const protocols: SnapshotProtocol[] = obj.protocols.map((entry, idx) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new SnapshotValidationError(`protocol[${idx}] is not an object`);
    }
    const p = entry as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotValidationError(`protocol[${idx}] missing slug, name, or tvl_usd`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' && p.category.trim().length > 0 ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });

  return {
    as_of: obj.as_of,
    source: obj.source,
    floor_usd: obj.floor_usd,
    protocols,
    watchlist: obj.watchlist as string[],
  };
}

/** True only when a protocol records no token in DefiLlama (gecko_id, symbol, and mcap_usd all null). */
export function hasNoRecordedToken(p: SnapshotProtocol): boolean {
  return p.gecko_id === null && p.symbol === null && p.mcap_usd === null;
}

/** Whole days between listed_at and as_of, or null when listed_at is absent/invalid. */
export function computeAgeDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const endMs = Date.parse(`${asOf}T00:00:00Z`);
  const startMs = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(endMs) || !Number.isFinite(startMs)) return null;
  return Math.max(0, Math.floor((endMs - startMs) / MS_PER_DAY));
}

/**
 * Derive Empirical-Bayes FDV/TVL multiples per category from live token-bearing
 * protocols in the snapshot, shrinking small-sample categories toward the global median.
 */
export function deriveCategoryMultiples(
  snapshot: Snapshot,
): { globalMedian: number; byCategory: Map<string, CategoryMultiple>; list: CategoryMultiple[] } {
  const liveComps = snapshot.protocols.filter(
    (p) => !hasNoRecordedToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX',
  );

  const allRatios = liveComps.map((p) => p.mcap_usd! / p.tvl_usd);
  const globalMedian = allRatios.length > 0 ? clamp(median(allRatios), DEFAULT_CONFIG.min_multiple, DEFAULT_CONFIG.max_multiple) : 0.22;

  const grouped = new Map<string, number[]>();
  for (const p of liveComps) {
    const key = p.category ?? 'Uncategorized';
    const arr = grouped.get(key);
    const ratio = p.mcap_usd! / p.tvl_usd;
    if (arr === undefined) grouped.set(key, [ratio]);
    else arr.push(ratio);
  }

  const allCategories = new Set<string>(grouped.keys());
  for (const p of snapshot.protocols) {
    allCategories.add(p.category ?? 'Uncategorized');
  }

  const byCategory = new Map<string, CategoryMultiple>();
  for (const category of [...allCategories].sort(byCodeUnit)) {
    const samples = grouped.get(category) ?? [];
    if (samples.length === 0) {
      byCategory.set(category, {
        category,
        sample_size: 0,
        raw_median: null,
        multiple: round4(globalMedian),
      });
      continue;
    }
    const rawMed = median(samples);
    const boundedRaw = clamp(rawMed, DEFAULT_CONFIG.raw_clamp_min, DEFAULT_CONFIG.raw_clamp_max);
    const shrunk =
      (samples.length * boundedRaw + DEFAULT_CONFIG.prior_weight * globalMedian) /
      (samples.length + DEFAULT_CONFIG.prior_weight);
    byCategory.set(category, {
      category,
      sample_size: samples.length,
      raw_median: round4(rawMed),
      multiple: round4(clamp(shrunk, DEFAULT_CONFIG.min_multiple, DEFAULT_CONFIG.max_multiple)),
    });
  }

  const list = [...byCategory.values()].sort((a, b) => b.sample_size - a.sample_size || byCodeUnit(a.category, b.category));
  return { globalMedian: round4(globalMedian), byCategory, list };
}

/** Smooth bounded 7-day momentum multiplier: 1 + 0.35 * tanh(clamped_change_7d / 45). */
export function computeMomentumFactor(change7d: number | null): { growthPct: number; factor: number } {
  const raw = change7d === null || !Number.isFinite(change7d) ? 0 : change7d;
  const growthPct = clamp(raw, DEFAULT_CONFIG.growth_floor, DEFAULT_CONFIG.growth_cap);
  const factor = 1 + DEFAULT_CONFIG.momentum_amplitude * Math.tanh(growthPct / DEFAULT_CONFIG.momentum_scale);
  return { growthPct: round4(growthPct), factor: round4(factor) };
}

/** Diminishing-returns maturity multiplier from operating age without a token. */
export function computeMaturityFactor(ageDays: number | null): { effectiveAge: number; factor: number } {
  const effectiveAge = ageDays ?? DEFAULT_CONFIG.unknown_age_days;
  const factor = DEFAULT_CONFIG.maturity_base + DEFAULT_CONFIG.maturity_span * (1 - Math.exp(-effectiveAge / DEFAULT_CONFIG.maturity_half_life));
  return { effectiveAge, factor: round4(factor) };
}

/** Evaluate a single pre-token protocol into its implied launch FDV and breakdown. */
export function evaluateProtocol(
  protocol: SnapshotProtocol,
  asOf: string,
  byCategory: Map<string, CategoryMultiple>,
  fallbackMultiple: number,
): { impliedValueUsd: number; breakdown: ValuationBreakdown } {
  const catKey = protocol.category ?? 'Uncategorized';
  const catInfo = byCategory.get(catKey);
  const catMult = catInfo?.multiple ?? fallbackMultiple;
  const sampleSize = catInfo?.sample_size ?? 0;

  const { growthPct, factor: momentumFactor } = computeMomentumFactor(protocol.change_7d);
  const ageDays = computeAgeDays(asOf, protocol.listed_at);
  const { effectiveAge, factor: maturityFactor } = computeMaturityFactor(ageDays);

  const rawImplied = protocol.tvl_usd * catMult * momentumFactor * maturityFactor;
  const impliedValueUsd = Math.min(100_000_000_000_000, Math.max(1, Math.round(rawImplied)));

  return {
    impliedValueUsd,
    breakdown: {
      category_key: catKey,
      category_multiple: catMult,
      category_sample_size: sampleSize,
      growth_pct: growthPct,
      momentum_factor: momentumFactor,
      age_days: ageDays,
      effective_age_days: effectiveAge,
      maturity_factor: maturityFactor,
    },
  };
}

// ---------------------------------------------------------------- Farm Plan Engine

interface ChainProfile {
  wallet: string;
  gasEst: string;
  bridgeNote: string;
  tier: 'l1_eth' | 'l2' | 'svm' | 'btc' | 'alt';
}

const L2_CHAINS = new Set([
  'Arbitrum',
  'Base',
  'Optimism',
  'Linea',
  'Ink',
  'Scroll',
  'Monad',
  'Berachain',
  'Sonic',
  'Polygon',
  'Hyperliquid L1',
  'Plasma',
  'Blast',
  'Mantle',
  'Zircuit',
  'ZKsync Era',
  'Mode',
  'Starknet',
  'Mezo',
  'Pharos',
  'Flare',
  'Bob',
  'Avalanche',
  'Binance',
]);

function chainProfile(chain: string): ChainProfile {
  if (chain === 'Ethereum') {
    return {
      wallet: 'an EVM wallet with ~$40 ETH gas buffer',
      gasEst: '$6-$18 gas (batch during <15 gwei UTC windows)',
      bridgeNote: 'fund directly on Ethereum mainnet to avoid extra bridge hops',
      tier: 'l1_eth',
    };
  }
  if (chain === 'Solana') {
    return {
      wallet: 'a Solana wallet (e.g. Phantom/Solflare) funded with 0.15 SOL for fees and rent',
      gasEst: '$0.01-$0.05 SOL tx fees',
      bridgeNote: 'withdraw USDC/SOL directly to Solana or bridge via CCTP',
      tier: 'svm',
    };
  }
  if (chain === 'Bitcoin' || chain === 'CORE' || chain === 'Babylon Genesis' || chain === 'BSquared') {
    return {
      wallet: 'a Bitcoin/BTCFi wallet (e.g. Xverse or UniSat) plus EVM signer if wrapped',
      gasEst: '$3-$12 network fees',
      bridgeNote: `route BTC liquidity carefully onto ${chain} during low mempool fee rates`,
      tier: 'btc',
    };
  }
  if (L2_CHAINS.has(chain)) {
    return {
      wallet: `an EVM wallet configured for ${chain} with ~$5 native gas`,
      gasEst: '$0.05-$0.40 gas per transaction',
      bridgeNote: `bridge USDC/ETH to ${chain} in a single clean transfer`,
      tier: 'l2',
    };
  }
  return {
    wallet: `a native ${chain} wallet funded with small gas reserves`,
    gasEst: '$0.05-$0.50 network fee',
    bridgeNote: `onboard funds onto ${chain} using its primary canonical or CCTP route`,
    tier: 'alt',
  };
}

function positionCapital(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 300;
  if (p.tvl_usd >= 250_000_000) return 200;
  if (p.tvl_usd >= 50_000_000) return 120;
  if (p.tvl_usd >= 15_000_000) return 75;
  return 50;
}

function holdDurationDays(ageDays: number | null, change7d: number | null): number {
  let days = 45;
  if (ageDays !== null && ageDays < 180) days = 60;
  else if (ageDays !== null && ageDays >= 540) days = 35;
  if (change7d !== null && change7d < -12) days = Math.min(days, 30);
  return days;
}

function formatStep(action: string, cost: string, time: string): FarmStepDetail {
  let text = `${action} [Est. cost: ${cost} | Time: ${time}]`;
  if (text.length > 600) {
    const budget = 600 - ` [Est. cost: ${cost} | Time: ${time}]`.length - 3;
    text = `${action.slice(0, Math.max(20, budget))}... [Est. cost: ${cost} | Time: ${time}]`;
  }
  return { action, cost, time, text };
}

/**
 * Generate 5-6 concrete, non-generic farm steps tailored to the protocol's
 * category, named chains, TVL tier, 7d TVL trend, and pre-token operating age.
 */
export function buildFarmPlan(p: SnapshotProtocol, ageDays: number | null): FarmStepDetail[] {
  const chains = p.chains.length > 0 ? p.chains : ['its primary chain'];
  const primary = chains[0]!;
  const secondary = chains.length > 1 ? chains[1]! : null;
  const chainSpan = secondary ? `${primary} and ${secondary}` : primary;
  const prof = chainProfile(primary);
  const rawCap = positionCapital(p);
  const cap = p.change_7d !== null && p.change_7d < -12 ? Math.max(40, Math.round(rawCap * 0.6)) : rawCap;
  const holdDays = holdDurationDays(ageDays, p.change_7d);
  const cat = (p.category ?? 'DeFi').toLowerCase();

  const steps: FarmStepDetail[] = [];

  // Step 1: Wallet & Chain Onboarding
  steps.push(
    formatStep(
      `Prepare ${prof.wallet} for ${p.name} and ${prof.bridgeNote}${chains.length > 2 ? ` (${chains.length} chains supported)` : ''}.`,
      prof.gasEst,
      '10 min setup',
    ),
  );

  // Step 2 & 3: Category-specific primary deposit/usage + secondary interaction
  if (cat.includes('risk curator') || cat.includes('capital allocator')) {
    steps.push(
      formatStep(
        `Inspect ${p.name}'s curated vaults on ${primary}, verify vault caps and fee split, and deposit $${cap} USDC or blue-chip collateral into an active vault.`,
        `$${cap} principal + ${prof.gasEst}`,
        '15 min',
      ),
    );
    steps.push(
      formatStep(
        secondary
          ? `Split 25% of allocation onto ${secondary} (if available) or hold receipt shares in an integrated points-boosting vault without churning.`
          : `Opt into ${p.name}'s curator points dashboard on ${primary} and keep vault shares staked rather than idle.`,
        prof.gasEst,
        '10 min',
      ),
    );
  } else if (cat.includes('lending') || cat.includes('cdp') || cat.includes('collateral')) {
    const borrowAmt = Math.round(cap * 0.35);
    steps.push(
      formatStep(
        `Supply $${cap} of liquid collateral on ${p.name} (${primary}) and verify oracle/liquidation thresholds before enabling borrowing.`,
        `$${cap} collateral + ${prof.gasEst}`,
        '15 min',
      ),
    );
    steps.push(
      formatStep(
        `Borrow ~$${borrowAmt} stablecoins (<=35% LTV, health factor >2.0) on ${primary} to qualify for dual supply-and-borrow incentives, then re-deploy conservatively.`,
        `$${borrowAmt} debt interest (~4-8% APR)`,
        '10 min',
      ),
    );
  } else if (cat.includes('dex') || cat.includes('leveraged farm') || cat.includes('liquidity manager')) {
    const swapTarget = cap * 4;
    steps.push(
      formatStep(
        `Execute 4-6 organic swaps totaling ~$${swapTarget} across active pairs on ${p.name} (${chainSpan}) across separate days rather than one burst.`,
        `~$${Math.max(1, Math.round(swapTarget * 0.003))} swap fees + ${prof.gasEst}`,
        '10 min across 1 week',
      ),
    );
    steps.push(
      formatStep(
        `Provide $${cap} concentrated or balanced LP into a high-volume pool on ${primary} and rebalance only when out of range.`,
        `$${cap} LP + IL risk`,
        '15 min',
      ),
    );
  } else if (cat.includes('derivative') || cat.includes('basis') || cat.includes('options')) {
    const volTarget = cap * 10;
    steps.push(
      formatStep(
        `Deposit $${cap} USDC margin into ${p.name} on ${primary} and place maker limit orders to build ~$${volTarget} clean volume with tight stops.`,
        `~$${Math.max(2, Math.round(volTarget * 0.0005))} taker/maker fees`,
        '20 min over 3 sessions',
      ),
    );
    steps.push(
      formatStep(
        `Maintain a small delta-neutral spot/perp hedge or liquidity-vault deposit on ${p.name} so open interest spans multiple weekly epochs.`,
        '~$2-$5 funding/gas',
        '10 min/week',
      ),
    );
  } else if (cat.includes('prediction')) {
    steps.push(
      formatStep(
        `Deposit $${cap} USDC into ${p.name} on ${primary} and place 4-5 limit orders across liquid, near-expiry markets to minimize spread drag.`,
        `$${cap} working capital + ~$2 spread`,
        '20 min',
      ),
    );
    steps.push(
      formatStep(
        `Settle resolved markets weekly and recycle proceeds into new active categories on ${p.name} to grow realized volume and market-count metrics.`,
        prof.gasEst,
        '10 min/week',
      ),
    );
  } else if (cat.includes('rwa')) {
    steps.push(
      formatStep(
        `Complete ${p.name}'s eligibility/allowlist check if gated, then mint or subscribe $${cap} of its yield-bearing RWA token on ${primary}.`,
        `$${cap} principal + ${prof.gasEst}`,
        '20 min',
      ),
    );
    steps.push(
      formatStep(
        `Hold the ${p.name} RWA token in self-custody on ${chainSpan} or deploy it as collateral in a whitelisted DeFi integration for stacked yield.`,
        prof.gasEst,
        '10 min',
      ),
    );
  } else if (cat.includes('staking') || cat.includes('restak')) {
    steps.push(
      formatStep(
        `Stake $${cap} of native or BTC-pegged collateral through ${p.name} on ${primary} to mint its liquid staking/restaking receipt.`,
        `$${cap} staked + ${prof.gasEst}`,
        '10 min',
      ),
    );
    steps.push(
      formatStep(
        `Delegate to an active validator/AVS set inside ${p.name} and hold the receipt token${secondary ? ` (bridging a slice to ${secondary} if rewarded)` : ''}.`,
        prof.gasEst,
        '10 min',
      ),
    );
  } else if (cat.includes('bridge')) {
    steps.push(
      formatStep(
        `Bridge $${cap} USDC via ${p.name} from ${primary} to ${secondary ?? 'a supported L2'} in 2-3 spaced transfers over separate weeks.`,
        `~$2-$6 bridge fees + ${prof.gasEst}`,
        '10 min/transfer',
      ),
    );
    steps.push(
      formatStep(
        `Hold and transact with the bridged funds on the destination chain before bridging back so ${p.name} scores real cross-chain usage.`,
        prof.gasEst,
        '10 min',
      ),
    );
  } else if (cat.includes('yield') || cat.includes('farm') || cat.includes('stable') || cat.includes('index')) {
    steps.push(
      formatStep(
        `Deposit $${cap} into ${p.name}'s flagship yield or stablecoin pool on ${primary} and verify whether LP/vault staking requires a second tx.`,
        `$${cap} deposit + ${prof.gasEst}`,
        '15 min',
      ),
    );
    steps.push(
      formatStep(
        `Claim or compound accrued yield bi-weekly on ${chainSpan} to log recurring onchain activity across distinct snapshot blocks.`,
        prof.gasEst,
        '5 min bi-weekly',
      ),
    );
  } else {
    steps.push(
      formatStep(
        `Open a core $${cap} position in ${p.name}'s primary ${p.category ?? 'protocol'} module on ${primary} and confirm the receipt appears in its dashboard.`,
        `$${cap} deposit + ${prof.gasEst}`,
        '15 min',
      ),
    );
    steps.push(
      formatStep(
        `Repeat one meaningful protocol action every 7-10 days on ${chainSpan} (rebalance, transfer, or governance vote) to maintain active streak.`,
        prof.gasEst,
        '10 min/week',
      ),
    );
  }

  // Step 4: Momentum & TVL-risk / Timing step
  if (p.change_7d !== null && p.change_7d > 12) {
    steps.push(
      formatStep(
        `${p.name} TVL grew +${p.change_7d.toFixed(1)}% in 7d; enter early before epoch caps fill and hold at least ${holdDays} days to avoid points dilution.`,
        `$${cap} locked during window`,
        `${holdDays} days hold`,
      ),
    );
  } else if (p.change_7d !== null && p.change_7d < -10) {
    steps.push(
      formatStep(
        `${p.name} saw ${p.change_7d.toFixed(1)}% 7d outflow; test a small withdrawal first, size conservatively at $${cap}, and keep holding ${holdDays} days.`,
        `0 extra cost (risk check)`,
        `${holdDays} days + 5 min check`,
      ),
    );
  } else {
    const maturityNote = ageDays !== null && ageDays >= 540
      ? `mature (${ageDays}d pre-token) so multi-snapshot consistency matters`
      : `early-stage so longer duration earns higher loyalty weight`;
    steps.push(
      formatStep(
        `Hold the ${p.name} position continuously for ${holdDays}+ days; the protocol is ${maturityNote}.`,
        `$${cap} opportunity cost`,
        `${holdDays} days`,
      ),
    );
  }

  // Step 5: Governance / Verification & Exit Log
  steps.push(
    formatStep(
      `Join ${p.name}'s official announcements/governance channel, verify snapshot eligibility directly from its app, and record tx hashes for tax/unwind tracking.`,
      '$0 (never pay third-party claim fees)',
      '10 min final audit',
    ),
  );

  return steps;
}

// ---------------------------------------------------------------- Board Selection & Assembly

function isCleanEarlyCandidate(p: SnapshotProtocol): boolean {
  if (!hasNoRecordedToken(p)) return false;
  if (p.category !== null && EXCLUDED_NON_WL_CATEGORIES.has(p.category)) return false;
  if (VERSION_SUFFIX.test(p.name)) return false;
  if (EXCHANGE_PREFIX.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  return true;
}

/** Build the complete ranked board and compact dashboard dataset from a parsed snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarDataset } {
  const { globalMedian, byCategory, list: categoryMultiples } = deriveCategoryMultiples(snapshot);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const watchlistSet = new Set(snapshot.watchlist);

  const selected = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined && hasNoRecordedToken(p)) {
      selected.set(slug, p);
    }
  }

  const belowFloorCandidates = snapshot.protocols
    .filter((p) => !selected.has(p.slug) && p.tvl_usd < snapshot.floor_usd && isCleanEarlyCandidate(p))
    .map((p) => ({
      p,
      evalResult: evaluateProtocol(p, snapshot.as_of, byCategory, globalMedian),
    }))
    .sort((a, b) => b.evalResult.impliedValueUsd - a.evalResult.impliedValueUsd || b.p.tvl_usd - a.p.tvl_usd || byCodeUnit(a.p.slug, b.p.slug));

  const remainingSlots = Math.max(0, BOARD_TARGET - selected.size);
  for (const item of belowFloorCandidates.slice(0, remainingSlots)) {
    selected.set(item.p.slug, item.p);
  }

  const scored = [...selected.values()].map((p) => {
    const { impliedValueUsd, breakdown } = evaluateProtocol(p, snapshot.as_of, byCategory, globalMedian);
    const farmDetails = buildFarmPlan(p, breakdown.age_days);
    return { p, impliedValueUsd, breakdown, farmDetails };
  });

  scored.sort(
    (a, b) =>
      b.impliedValueUsd - a.impliedValueUsd ||
      b.p.tvl_usd - a.p.tvl_usd ||
      byCodeUnit(a.p.slug, b.p.slug),
  );

  const board: BoardRow[] = scored.map((item, idx) => ({
    rank: idx + 1,
    slug: item.p.slug,
    name: item.p.name,
    category: item.p.category,
    chains: item.p.chains,
    tvl_usd: item.p.tvl_usd,
    change_7d: item.p.change_7d,
    mcap_usd: item.p.mcap_usd,
    listed_at: item.p.listed_at,
    gecko_id: item.p.gecko_id,
    symbol: item.p.symbol,
    on_watchlist: watchlistSet.has(item.p.slug),
    age_days: item.breakdown.age_days,
    implied_value_usd: item.impliedValueUsd,
    model: item.breakdown,
    farm_steps: item.farmDetails.map((s) => s.text),
  }));

  const radarRows: RadarRow[] = scored.map((item, idx) => ({
    rank: idx + 1,
    slug: item.p.slug,
    name: item.p.name,
    category: item.p.category ?? 'Uncategorized',
    chains: item.p.chains,
    tvl_usd: item.p.tvl_usd,
    change_7d: item.p.change_7d,
    listed_at: item.p.listed_at,
    age_days: item.breakdown.age_days,
    on_watchlist: watchlistSet.has(item.p.slug),
    implied_value_usd: item.impliedValueUsd,
    category_multiple: item.breakdown.category_multiple,
    category_sample_size: item.breakdown.category_sample_size,
    momentum_factor: item.breakdown.momentum_factor,
    maturity_factor: item.breakdown.maturity_factor,
    farm_details: item.farmDetails,
  }));

  const allLive = snapshot.protocols.filter((p) => !hasNoRecordedToken(p) && p.category !== 'CEX');
  const liveBenchmarks: LiveBenchmarkRow[] = allLive
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || byCodeUnit(a.slug, b.slug))
    .slice(0, LIVE_DISPLAY_LIMIT)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category ?? 'Uncategorized',
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      mcap_tvl_ratio: p.tvl_usd > 0 ? round4(p.mcap_usd! / p.tvl_usd) : null,
      change_7d: p.change_7d,
      symbol: p.symbol,
    }));

  const earlyCount = board.filter((r) => !r.on_watchlist).length;

  const radar: RadarDataset = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    total_scanned: snapshot.protocols.length,
    live_token_total: allLive.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: earlyCount,
    config: {
      ...DEFAULT_CONFIG,
      global_median_multiple: globalMedian,
    },
    category_multiples: categoryMultiples,
    rows: radarRows,
    live_benchmarks: liveBenchmarks,
  };

  return { board, radar };
}

/** Self-check enforcing all hard gate constraints before writing board.json. */
export function verifyBoardGate(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) {
    return `row count ${board.length} outside [100, 4000]`;
  }
  const snapshotMap = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const seenSlugs = new Set<string>();
  const seenRanks = new Set<number>();

  for (let i = 0; i < board.length; i++) {
    const row = board[i]!;
    const proto = snapshotMap.get(row.slug);
    if (proto === undefined) return `unknown slug ${row.slug}`;
    if (!hasNoRecordedToken(proto)) return `token-bearing protocol ${row.slug} on board`;
    if (seenSlugs.has(row.slug)) return `duplicate slug ${row.slug}`;
    seenSlugs.add(row.slug);

    if (row.name.trim().length === 0) return `empty name on ${row.slug}`;
    if (!Number.isSafeInteger(row.rank) || row.rank < 1 || row.rank > board.length) {
      return `invalid rank ${row.rank} on ${row.slug}`;
    }
    if (seenRanks.has(row.rank)) return `duplicate rank ${row.rank}`;
    seenRanks.add(row.rank);

    if (
      !Number.isSafeInteger(row.implied_value_usd) ||
      row.implied_value_usd <= 0 ||
      row.implied_value_usd > 100_000_000_000_000
    ) {
      return `invalid implied_value_usd ${row.implied_value_usd} on ${row.slug}`;
    }
    if (i > 0 && row.implied_value_usd > board[i - 1]!.implied_value_usd) {
      return `implied_value_usd increased from rank ${board[i - 1]!.rank} to ${row.rank}`;
    }
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) {
      return `${row.slug} has ${row.farm_steps.length} farm_steps`;
    }
    for (const step of row.farm_steps) {
      const trimmed = step.trim();
      if (trimmed.length < 20 || trimmed.length > 600) {
        return `${row.slug} has farm_step of trimmed length ${trimmed.length}`;
      }
    }
  }

  for (const wlSlug of snapshot.watchlist) {
    if (!seenSlugs.has(wlSlug)) return `missing watchlist slug ${wlSlug}`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'all rows share the same implied_value_usd';
  }
  return null;
}

/** Serialize the dashboard dataset as a deterministic, network-free global script. */
export function dataScript(radar: RadarDataset): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
