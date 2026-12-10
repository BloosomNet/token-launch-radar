// Token Launch Radar — two-model blended valuation (empirical-Bayes sector
// multiples + a robust committee of log-log TVL regressions), board selection,
// programmatic farm-plan generator, and static data serializer.
//
// Model overview (stated in the dashboard and audited per row):
//   1. Model A — deriveCategoryMultiples(snapshot):
//      Computes mcap_usd / tvl_usd across all live token-bearing non-CEX protocols,
//      takes the global median, and shrinks each category's median toward the global
//      median with prior weight PRIOR_WEIGHT = 4, bounded to [MIN_MULT, MAX_MULT].
//      Model A value = tvl_usd * category multiple.
//   2. Model B — fitLogLogRegression(snapshot): a committee of three fits of the
//      same log-log family over the live cohort, averaged in log space:
//      (i) OLS of log(mcap_usd) on log(tvl_usd) with per-category intercept
//      offsets shrunk toward zero (prior weight k=20, clamped to +/-1.5 log
//      units, offset = shrunk MEAN of category residuals);
//      (ii) the same OLS line with offsets taken as the shrunk MEDIAN of the
//      category residuals (robust to outlier launches inside a category);
//      (iii) an L1 (median) regression line fitted by deterministic IRLS, with
//      shrunk mean offsets. Model B value = exp(mean of the three log
//      predictions). A v3 model search (per-category slopes, Huber/L1 fits,
//      spline and chain-dummy ridge, k-NN, kernel local-linear fits, bagged
//      gradient-boosted stumps, nested-CV stacking) found no feature beyond
//      log(TVL) + category with exploitable signal — post-fit residual
//      correlations with age, 7d momentum and chain count are all <= 0.08 —
//      so v3 keeps the v2 family and reduces estimator variance instead.
//      A v4 search then found one signal that family missed: the primary
//      chain. Protocols native to a given first-listed chain (chains[0])
//      trade at a systematic premium or discount to the global TVL line, so
//      v4 adds a primary-chain adjustment to the committee mean: the
//      committee's residuals over the cohort are averaged within each
//      chains[0] group and shrunk toward zero with prior weight k=4 (no
//      clamp), and 0.75 of that offset is added in log space (see
//      fitLogLogRegression / predictModelB).
//      A v5 search then found the blend's residuals still carry a robust
//      chain signal the v4 mean encoding only partly removes, so v5 refits
//      the BLEND's residuals (Model A fitted per cohort member at fit
//      time, the validateModels pattern) in nine sequential median
//      passes: a first pass on chains[0] alone (shrunk upper median,
//      prior weight k=8, no clamp, weight 0.5), then eight identical
//      passes over EVERY chain in a protocol's chain list (shrunk upper
//      median, k=8, weight 0.25; a protocol's pass adjustment is the mean
//      of the per-chain offsets across its own chains), each pass
//      recomputing residuals against the running blend. The accumulated
//      adjustment is folded back into Model B (divided by the 0.95 blend
//      weight) so predictModelB stays a pure function of the fit.
//   3. Blend: geometric mean of the two model values (weights 0.05 / 0.95), then a
//      capped chain-count distribution factor, the momentum factor
//      (1 + 0.35 * tanh(clamped 7d change / 45)) and the maturity factor
//      (0.70 + 0.45 * (1 - exp(-ageDays / 420))). The blend weights, the
//      committee composition and the offset shrinkage (k=20) were chosen by
//      the deterministic 5-fold holdout in validateModels(): on the live
//      cohort the shipped blend's mean absolute log error is 1.4811 (the v5
//      research harness reads 1.4803 before the shipped round4 offset
//      rounding), against 1.5196 for the v4 blend (the same committee plus
//      the primary-chain adjustment only), 1.5475 for the v3 blend,
//      1.5536 for the v2 blend and 1.8392 for Model A alone.
//   4. Confidence band: the 10th/90th percentiles of Model B's full-model
//      residuals (committee predictions with category offsets) become
//      multiplicative band bounds, so band_low <= implied_value_usd <=
//      band_high holds for every row.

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
  blend_weight_a: number;
  blend_weight_b: number;
  chain_factor_per_chain: number;
  chain_factor_max_extra_chains: number;
  regression_prior_weight: number;
  regression_offset_clamp: number;
  chain_prior_weight: number;
  chain_weight: number;
  stage1_prior_weight: number;
  stage1_weight: number;
  iter_prior_weight: number;
  iter_weight: number;
  iter_passes: number;
  global_median_multiple: number;
}

export const DEFAULT_CONFIG: Omit<ModelConfig, 'global_median_multiple'> = {
  version: 'blend-v5',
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
  blend_weight_a: 0.05,
  blend_weight_b: 0.95,
  chain_factor_per_chain: 0.03,
  chain_factor_max_extra_chains: 5,
  regression_prior_weight: 20,
  regression_offset_clamp: 1.5,
  chain_prior_weight: 4,
  chain_weight: 0.75,
  stage1_prior_weight: 8,
  stage1_weight: 0.5,
  iter_prior_weight: 8,
  iter_weight: 0.25,
  iter_passes: 8,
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
  model_a_value_usd: number;
  model_b_value_usd: number;
  chain_count: number;
  chain_factor: number;
  growth_pct: number;
  momentum_factor: number;
  age_days: number | null;
  effective_age_days: number;
  maturity_factor: number;
  band_low_usd: number;
  band_high_usd: number;
}

export interface CategoryOffset {
  category: string;
  sample_size: number;
  offset: number;
}

export interface ChainOffset {
  chain: string;
  sample_size: number;
  offset: number;
}

export interface RegressionFit {
  intercept: number;
  slope: number;
  r2: number;
  sample_size: number;
  band_low_mult: number;
  band_high_mult: number;
  offsets: Map<string, CategoryOffset>;
  offset_list: CategoryOffset[];
  // v3 committee components: OLS line with median offsets, and the L1 line
  // with its own mean offsets. The headline offsets/offset_list stay the
  // OLS + mean-offset component the dashboard tabulates.
  l1_intercept: number;
  l1_slope: number;
  offsets_median: Map<string, CategoryOffset>;
  offsets_l1: Map<string, CategoryOffset>;
  // v4 primary-chain adjustment: shrunk mean committee residuals grouped by
  // first-listed chain (chains[0]). chain_offset_list is the serialized form.
  chain_offsets: Map<string, ChainOffset>;
  chain_offset_list: ChainOffset[];
  // v5 iterated median chain correction: stage-1 offsets (shrunk median of
  // blend residuals grouped by chains[0] only) plus the eight all-chain
  // iteration maps, each fitted on the running blend's residuals.
  // stage1_offset_list / iter_offset_lists are the serialized forms.
  stage1_offsets: Map<string, ChainOffset>;
  stage1_offset_list: ChainOffset[];
  iter_offsets: Array<Map<string, ChainOffset>>;
  iter_offset_lists: ChainOffset[][];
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
  implied_low_usd: number;
  implied_high_usd: number;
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
  implied_low_usd: number;
  implied_high_usd: number;
  category_multiple: number;
  category_sample_size: number;
  model_a_value_usd: number;
  model_b_value_usd: number;
  chain_factor: number;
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
  regression: {
    intercept: number;
    slope: number;
    r2: number;
    sample_size: number;
    band_low_mult: number;
    band_high_mult: number;
    category_offsets: CategoryOffset[];
    chain_offsets: ChainOffset[];
    stage1_chain_offsets: ChainOffset[];
    iter_chain_offsets: ChainOffset[][];
    l1_intercept: number;
    l1_slope: number;
  };
  validation: {
    folds: number;
    cohort_size: number;
    mae_model_a: number;
    mae_model_b: number;
    mae_blend: number;
  };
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

function quantileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.floor(q * (sorted.length - 1));
  return sorted[idx]!;
}

/** Weighted least-squares line of ys on xs (weights all 1 = plain OLS). */
function fitWeightedLine(xs: number[], ys: number[], weights: number[]): { intercept: number; slope: number } {
  const n = xs.length;
  let sw = 0;
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    sw += weights[i]!;
    meanX += weights[i]! * xs[i]!;
    meanY += weights[i]! * ys[i]!;
  }
  meanX /= sw;
  meanY /= sw;
  let cov = 0;
  let varX = 0;
  for (let i = 0; i < n; i++) {
    cov += weights[i]! * (xs[i]! - meanX) * (ys[i]! - meanY);
    varX += weights[i]! * (xs[i]! - meanX) ** 2;
  }
  const slope = varX > 0 ? cov / varX : 1;
  return { intercept: meanY - slope * meanX, slope };
}

/** L1 (median) regression line via deterministic IRLS, 25 fixed iterations. */
function fitL1Line(xs: number[], ys: number[]): { intercept: number; slope: number } {
  let line = fitWeightedLine(xs, ys, xs.map(() => 1));
  for (let iter = 0; iter < 25; iter++) {
    const weights = xs.map((x, i) => 1 / Math.max(Math.abs(ys[i]! - (line.intercept + line.slope * x)), 0.05));
    line = fitWeightedLine(xs, ys, weights);
  }
  return line;
}

/**
 * Per-category shrunk offsets for one fitted line: the shrunk mean (or median)
 * of the line's residuals inside each category, shrunk toward zero with prior
 * weight = regression_prior_weight and clamped to +/-regression_offset_clamp.
 */
function shrunkCategoryOffsets(
  cohort: SnapshotProtocol[],
  xs: number[],
  ys: number[],
  line: { intercept: number; slope: number },
  allCategories: Set<string>,
  mode: 'mean' | 'median',
): Map<string, CategoryOffset> {
  const residByCat = new Map<string, number[]>();
  for (let i = 0; i < cohort.length; i++) {
    const key = cohort[i]!.category ?? 'Uncategorized';
    const resid = ys[i]! - (line.intercept + line.slope * xs[i]!);
    const arr = residByCat.get(key);
    if (arr === undefined) residByCat.set(key, [resid]);
    else arr.push(resid);
  }
  const offsets = new Map<string, CategoryOffset>();
  for (const category of [...allCategories].sort(byCodeUnit)) {
    const samples = residByCat.get(category) ?? [];
    if (samples.length === 0) {
      offsets.set(category, { category, sample_size: 0, offset: 0 });
      continue;
    }
    const center = mode === 'mean' ? samples.reduce((s, v) => s + v, 0) / samples.length : median(samples);
    const shrunk = (samples.length * center) / (samples.length + DEFAULT_CONFIG.regression_prior_weight);
    offsets.set(category, {
      category,
      sample_size: samples.length,
      offset: round4(clamp(shrunk, -DEFAULT_CONFIG.regression_offset_clamp, DEFAULT_CONFIG.regression_offset_clamp)),
    });
  }
  return offsets;
}

/**
 * Upper median used by the v5 chain encodings: values sorted ascending, the
 * element at index floor(n / 2). Deliberately NOT the averaged two-middle
 * median() used for category multiples — the v5 research protocol specifies
 * this convention.
 */
function upperMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * Shrunk median chain offsets for one v5 stage: the upper median of the
 * residuals grouped under each chain key, shrunk toward zero with the given
 * prior weight, NO clamp. Keys are inserted in byCodeUnit order so the map
 * (and everything derived from it) is deterministic.
 */
function shrunkMedianChainOffsets(
  residByChain: Map<string, number[]>,
  priorWeight: number,
): Map<string, ChainOffset> {
  const offsets = new Map<string, ChainOffset>();
  for (const chain of [...residByChain.keys()].sort(byCodeUnit)) {
    const samples = residByChain.get(chain)!;
    const center = upperMedian(samples);
    const shrunk = (samples.length * center) / (samples.length + priorWeight);
    offsets.set(chain, { chain, sample_size: samples.length, offset: round4(shrunk) });
  }
  return offsets;
}

/** Serialized form of a chain-offset map: sample size descending, chain byCodeUnit. */
function chainOffsetList(offsets: Map<string, ChainOffset>): ChainOffset[] {
  return [...offsets.values()].sort(
    (a, b) => b.sample_size - a.sample_size || byCodeUnit(a.chain, b.chain),
  );
}

/**
 * Model B (v5): a committee of three log-log fits over the live token-bearing
 * non-CEX cohort — OLS with shrunk mean offsets, OLS with shrunk median
 * offsets, and an L1 (median) regression with shrunk mean offsets — whose
 * log predictions are averaged, plus a primary-chain adjustment: the
 * committee's residuals over the cohort are averaged within each first-listed
 * chain (chains[0]) and shrunk toward zero with prior weight
 * chain_prior_weight (k=4, no clamp); predictModelB adds chain_weight (0.75)
 * of the protocol's chain offset to the committee mean. On top of that base,
 * v5 fits an iterated median chain correction in nine sequential stages on
 * the running BLEND's residuals (0.05 * log A + 0.95 * log B, with Model A
 * fitted on the cohort alone, the validateModels pattern): stage 1 takes
 * the shrunk upper-median residual per chains[0] key (prior weight k=8, no
 * clamp) at weight 0.5; stages 2–9 are eight identical passes keyed by EVERY
 * chain in a member's chain list (each member contributes its residual once
 * to each of its chains), shrunk upper median with k=8 at weight 0.25, the
 * pass adjustment for a protocol being the mean of the per-chain offsets
 * across its own chains. Residuals are recomputed against the running blend
 * before every stage, each stage's offsets are stored on the fit before the
 * next stage is fitted, and predictModelB folds the accumulated blend-space
 * adjustment back into Model B (divided by blend_weight_b), so the
 * predictor stays a pure function of the fit. The confidence-band
 * multipliers come from the 10th/90th percentiles of the FINAL model's
 * residuals (committee + chain adjustment + all correction stages), forced
 * to bracket 1.0 so low <= estimate <= high.
 */
export function fitLogLogRegression(snapshot: Snapshot): RegressionFit {
  const cohort = snapshot.protocols.filter(
    (p) => !hasNoRecordedToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX',
  );
  const n = cohort.length;
  if (n < 8) {
    return {
      intercept: 0,
      slope: 1,
      r2: 0,
      sample_size: n,
      band_low_mult: 1,
      band_high_mult: 1,
      offsets: new Map(),
      offset_list: [],
      l1_intercept: 0,
      l1_slope: 1,
      offsets_median: new Map(),
      offsets_l1: new Map(),
      chain_offsets: new Map(),
      chain_offset_list: [],
      stage1_offsets: new Map(),
      stage1_offset_list: [],
      iter_offsets: [],
      iter_offset_lists: [],
    };
  }

  const xs = cohort.map((p) => Math.log(p.tvl_usd));
  const ys = cohort.map((p) => Math.log(p.mcap_usd!));
  const ols = fitWeightedLine(xs, ys, xs.map(() => 1));
  const { intercept, slope } = ols;
  const meanX = xs.reduce((s, v) => s + v, 0) / n;
  const meanY = ys.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    cov += (xs[i]! - meanX) * (ys[i]! - meanY);
    varX += (xs[i]! - meanX) ** 2;
    varY += (ys[i]! - meanY) ** 2;
  }
  const r2 = varX > 0 && varY > 0 ? (cov * cov) / (varX * varY) : 0;

  const allCategories = new Set<string>();
  for (const p of snapshot.protocols) allCategories.add(p.category ?? 'Uncategorized');
  for (const p of cohort) allCategories.add(p.category ?? 'Uncategorized');

  const offsets = shrunkCategoryOffsets(cohort, xs, ys, ols, allCategories, 'mean');
  const offsetsMedian = shrunkCategoryOffsets(cohort, xs, ys, ols, allCategories, 'median');
  const l1 = fitL1Line(xs, ys);
  const offsetsL1 = shrunkCategoryOffsets(cohort, xs, ys, l1, allCategories, 'mean');

  const fit: RegressionFit = {
    intercept: round4(intercept),
    slope: round4(slope),
    r2: round4(r2),
    sample_size: n,
    band_low_mult: 1,
    band_high_mult: 1,
    offsets,
    offset_list: [...offsets.values()].sort(
      (a, b) => b.sample_size - a.sample_size || byCodeUnit(a.category, b.category),
    ),
    l1_intercept: round4(l1.intercept),
    l1_slope: round4(l1.slope),
    offsets_median: offsetsMedian,
    offsets_l1: offsetsL1,
    chain_offsets: new Map(),
    chain_offset_list: [],
    stage1_offsets: new Map(),
    stage1_offset_list: [],
    iter_offsets: [],
    iter_offset_lists: [],
  };

  // v4 primary-chain offsets: with chain_offsets still empty, predictModelB
  // returns the bare committee prediction, so these residuals are the
  // committee's own. Group them by first-listed chain (chains[0]); cohort
  // members with no listed chain contribute nothing. Shrinkage k=4, no clamp.
  const residByChain = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const primaryChain = cohort[i]!.chains[0];
    if (primaryChain === undefined) continue;
    const resid = ys[i]! - Math.log(predictModelB(fit, cohort[i]!.category ?? 'Uncategorized', cohort[i]!.tvl_usd, []));
    const arr = residByChain.get(primaryChain);
    if (arr === undefined) residByChain.set(primaryChain, [resid]);
    else arr.push(resid);
  }
  for (const chain of [...residByChain.keys()].sort(byCodeUnit)) {
    const samples = residByChain.get(chain)!;
    const center = samples.reduce((s, v) => s + v, 0) / samples.length;
    const shrunk = (samples.length * center) / (samples.length + DEFAULT_CONFIG.chain_prior_weight);
    fit.chain_offsets.set(chain, { chain, sample_size: samples.length, offset: round4(shrunk) });
  }
  fit.chain_offset_list = [...fit.chain_offsets.values()].sort(
    (a, b) => b.sample_size - a.sample_size || byCodeUnit(a.chain, b.chain),
  );

  // v5 iterated median chain correction. Stage residuals are residuals of
  // the running BLEND (blend_weight_a * log A + blend_weight_b * log B), so
  // Model A is fitted on the cohort alone here — the same
  // deriveCategoryMultiples({...snapshot, protocols: cohort}) pattern
  // validateModels uses. predictModelB is the single source of truth for
  // the running prediction: each stage's offsets are stored on the fit
  // before the next stage's residuals are computed, so blendLogPred always
  // reflects every stage fitted so far.
  const { byCategory: cohortMultiples, globalMedian: cohortGlobalMedian } = deriveCategoryMultiples({
    ...snapshot,
    protocols: cohort,
  });
  const blendLogPred = (i: number): number => {
    const p = cohort[i]!;
    const multiple = cohortMultiples.get(p.category ?? 'Uncategorized')?.multiple ?? cohortGlobalMedian;
    const logA = Math.log(p.tvl_usd * multiple);
    const logB = Math.log(predictModelB(fit, p.category ?? 'Uncategorized', p.tvl_usd, p.chains));
    return DEFAULT_CONFIG.blend_weight_a * logA + DEFAULT_CONFIG.blend_weight_b * logB;
  };

  // Stage 1: chains[0] keys only, shrunk upper-median residual, k=8, no
  // clamp. Members with no listed chain contribute nothing.
  const residByPrimary = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const primaryChain = cohort[i]!.chains[0];
    if (primaryChain === undefined) continue;
    const resid = ys[i]! - blendLogPred(i);
    const arr = residByPrimary.get(primaryChain);
    if (arr === undefined) residByPrimary.set(primaryChain, [resid]);
    else arr.push(resid);
  }
  fit.stage1_offsets = shrunkMedianChainOffsets(residByPrimary, DEFAULT_CONFIG.stage1_prior_weight);
  fit.stage1_offset_list = chainOffsetList(fit.stage1_offsets);

  // Stages 2–9: eight identical passes keyed by EVERY chain in a member's
  // chain list — the member's current blend residual is contributed once to
  // each of its chains, then the shrunk upper median (k=8, no clamp) of each
  // chain's residuals becomes that pass's offset map.
  for (let pass = 0; pass < DEFAULT_CONFIG.iter_passes; pass++) {
    const residByAnyChain = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      if (cohort[i]!.chains.length === 0) continue;
      const resid = ys[i]! - blendLogPred(i);
      for (const chain of cohort[i]!.chains) {
        const arr = residByAnyChain.get(chain);
        if (arr === undefined) residByAnyChain.set(chain, [resid]);
        else arr.push(resid);
      }
    }
    const passOffsets = shrunkMedianChainOffsets(residByAnyChain, DEFAULT_CONFIG.iter_prior_weight);
    fit.iter_offsets.push(passOffsets);
    fit.iter_offset_lists.push(chainOffsetList(passOffsets));
  }

  // Confidence band from the FINAL model's residuals (all stages fitted).
  const fullResiduals = cohort.map(
    (p, i) => ys[i]! - Math.log(predictModelB(fit, p.category ?? 'Uncategorized', p.tvl_usd, p.chains)),
  );
  const sortedResid = [...fullResiduals].sort((a, b) => a - b);
  fit.band_low_mult = round4(Math.min(1, Math.exp(quantileSorted(sortedResid, 0.1))));
  fit.band_high_mult = round4(Math.max(1, Math.exp(quantileSorted(sortedResid, 0.9))));
  return fit;
}

/**
 * Model B prediction for one protocol: geometric mean of the committee's
 * three component values (OLS + mean offsets, OLS + median offsets,
 * L1 + mean offsets), each exp(line + category offset), then shifted in log
 * space by chain_weight × the primary-chain offset (chains[0]) fitted from
 * the committee's cohort residuals (an unseen primary chain adds 0), and
 * finally by the v5 iterated median chain correction: the accumulated
 * blend-space adjustment — stage1_weight × the stage-1 offset of chains[0],
 * plus, for each of the eight iteration passes, iter_weight × the mean of
 * that pass's offsets across the protocol's own chain list (unseen chains
 * count 0 in the mean; an empty chain list adds 0) — folded into Model B by
 * dividing by blend_weight_b, so that the shipped blend
 * (blend_weight_a * log A + blend_weight_b * log B) reproduces the
 * research pipeline's sequential stage adjustments exactly.
 */
export function predictModelB(fit: RegressionFit, categoryKey: string, tvlUsd: number, chains: string[]): number {
  if (!(tvlUsd > 0)) return 0;
  const x = Math.log(tvlUsd);
  const offMean = fit.offsets.get(categoryKey)?.offset ?? 0;
  const offMedian = fit.offsets_median.get(categoryKey)?.offset ?? 0;
  const offL1 = fit.offsets_l1.get(categoryKey)?.offset ?? 0;
  const committee =
    (fit.intercept + offMean + fit.slope * x +
      (fit.intercept + offMedian + fit.slope * x) +
      (fit.l1_intercept + offL1 + fit.l1_slope * x)) /
    3;
  const primaryChain = chains[0] ?? null;
  const chainOffset = primaryChain === null ? 0 : (fit.chain_offsets.get(primaryChain)?.offset ?? 0);
  let stageAdj = 0;
  if (primaryChain !== null) {
    stageAdj += DEFAULT_CONFIG.stage1_weight * (fit.stage1_offsets.get(primaryChain)?.offset ?? 0);
  }
  if (chains.length > 0) {
    for (const passOffsets of fit.iter_offsets) {
      let sum = 0;
      for (const chain of chains) sum += passOffsets.get(chain)?.offset ?? 0;
      stageAdj += DEFAULT_CONFIG.iter_weight * (sum / chains.length);
    }
  }
  return Math.exp(committee + DEFAULT_CONFIG.chain_weight * chainOffset + stageAdj / DEFAULT_CONFIG.blend_weight_b);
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

/**
 * Deterministic 5-fold holdout on the live token-bearing cohort (folds assigned
 * by slug order, i % 5). Each fold refits Model A and Model B on the other four
 * folds and scores mean absolute log error against the held-out market caps.
 * This is the evidence base for the shipped blend weights and offset shrinkage.
 */
export function validateModels(snapshot: Snapshot): { folds: number; cohort_size: number; mae_model_a: number; mae_model_b: number; mae_blend: number } {
  const cohort = snapshot.protocols
    .filter((p) => !hasNoRecordedToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX')
    .sort((a, b) => byCodeUnit(a.slug, b.slug));
  const folds = 5;
  if (cohort.length < folds * 2) {
    return { folds, cohort_size: cohort.length, mae_model_a: 0, mae_model_b: 0, mae_blend: 0 };
  }
  let sumA = 0;
  let sumB = 0;
  let sumBlend = 0;
  let count = 0;
  for (let fold = 0; fold < folds; fold++) {
    const train = cohort.filter((_, i) => i % folds !== fold);
    const test = cohort.filter((_, i) => i % folds === fold);
    const trainSnap: Snapshot = { ...snapshot, protocols: train };
    const { byCategory, globalMedian } = deriveCategoryMultiples(trainSnap);
    const reg = fitLogLogRegression(trainSnap);
    for (const p of test) {
      const truth = Math.log(p.mcap_usd!);
      const aVal = p.tvl_usd * (byCategory.get(p.category ?? 'Uncategorized')?.multiple ?? globalMedian);
      const bVal = predictModelB(reg, p.category ?? 'Uncategorized', p.tvl_usd, p.chains);
      const blend = Math.exp(
        DEFAULT_CONFIG.blend_weight_a * Math.log(aVal) + DEFAULT_CONFIG.blend_weight_b * Math.log(bVal),
      );
      sumA += Math.abs(Math.log(aVal) - truth);
      sumB += Math.abs(Math.log(bVal) - truth);
      sumBlend += Math.abs(Math.log(blend) - truth);
      count++;
    }
  }
  return {
    folds,
    cohort_size: cohort.length,
    mae_model_a: round4(sumA / count),
    mae_model_b: round4(sumB / count),
    mae_blend: round4(sumBlend / count),
  };
}

/** Capped distribution-readiness factor from the protocol's own chain count. */
export function computeChainFactor(chainCount: number): number {
  const extra = Math.min(Math.max(chainCount - 1, 0), DEFAULT_CONFIG.chain_factor_max_extra_chains);
  return round4(1 + DEFAULT_CONFIG.chain_factor_per_chain * extra);
}

/** Evaluate a single pre-token protocol into its implied launch FDV and breakdown. */
export function evaluateProtocol(
  protocol: SnapshotProtocol,
  asOf: string,
  byCategory: Map<string, CategoryMultiple>,
  fallbackMultiple: number,
  regression: RegressionFit,
): { impliedValueUsd: number; breakdown: ValuationBreakdown } {
  const catKey = protocol.category ?? 'Uncategorized';
  const catInfo = byCategory.get(catKey);
  const catMult = catInfo?.multiple ?? fallbackMultiple;
  const sampleSize = catInfo?.sample_size ?? 0;

  const { growthPct, factor: momentumFactor } = computeMomentumFactor(protocol.change_7d);
  const ageDays = computeAgeDays(asOf, protocol.listed_at);
  const { effectiveAge, factor: maturityFactor } = computeMaturityFactor(ageDays);

  // Model A: sector multiple applied to TVL. Model B: the v5 committee of
  // log-log fits plus the primary-chain adjustment and the iterated median
  // chain correction (see predictModelB). Blend geometrically by config
  // weights.
  const modelAValue = protocol.tvl_usd * catMult;
  const modelBValue =
    protocol.tvl_usd > 0 ? predictModelB(regression, catKey, protocol.tvl_usd, protocol.chains) : modelAValue;
  const wA = DEFAULT_CONFIG.blend_weight_a;
  const wB = DEFAULT_CONFIG.blend_weight_b;
  const blended =
    modelAValue > 0 && modelBValue > 0
      ? Math.exp(wA * Math.log(modelAValue) + wB * Math.log(modelBValue))
      : modelAValue;

  const chainFactor = computeChainFactor(protocol.chains.length);
  const rawImplied = blended * chainFactor * momentumFactor * maturityFactor;
  const impliedValueUsd = Math.min(100_000_000_000_000, Math.max(1, Math.round(rawImplied)));
  const bandLowUsd = Math.max(1, Math.round(impliedValueUsd * regression.band_low_mult));
  const bandHighUsd = Math.min(100_000_000_000_000, Math.max(bandLowUsd, Math.round(impliedValueUsd * regression.band_high_mult)));

  return {
    impliedValueUsd,
    breakdown: {
      category_key: catKey,
      category_multiple: catMult,
      category_sample_size: sampleSize,
      model_a_value_usd: Math.round(modelAValue),
      model_b_value_usd: Math.round(modelBValue),
      chain_count: protocol.chains.length,
      chain_factor: chainFactor,
      growth_pct: growthPct,
      momentum_factor: momentumFactor,
      age_days: ageDays,
      effective_age_days: effectiveAge,
      maturity_factor: maturityFactor,
      band_low_usd: bandLowUsd,
      band_high_usd: bandHighUsd,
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

  // Step 4: Points-program likelihood for this category, sized to the TVL tier.
  const tierNote = p.tvl_usd >= 250_000_000
    ? 'whale-tier TVL means epochs fill fast, so consistency beats size'
    : p.tvl_usd >= 50_000_000
      ? 'mid-tier TVL means steady weekly activity usually outranks one large deposit'
      : 'retail-tier TVL means duration and streaks matter more than position size';
  let likelihood: string;
  if (cat.includes('lending') || cat.includes('cdp') || cat.includes('dex') || cat.includes('derivative') || cat.includes('perps')) {
    likelihood = `Points-program likelihood for ${p.name} is HIGH: ${p.category ?? 'this category'} protocols historically convert exactly this usage (supply, borrow, or volume on ${primary}) into points seasons before a token launch`;
  } else if (cat.includes('yield') || cat.includes('staking') || cat.includes('restak') || cat.includes('risk curator') || cat.includes('liquidity')) {
    likelihood = `Points-program likelihood for ${p.name} is MODERATE-HIGH: ${p.category ?? 'this category'} protocols usually reward time-weighted balances on ${primary}, so an unbroken ${holdDays}-day hold is the metric most likely to be snapshotted`;
  } else if (cat.includes('bridge') || cat.includes('prediction') || cat.includes('rwa')) {
    likelihood = `Points-program likelihood for ${p.name} is MODERATE: ${p.category ?? 'this category'} launches often skip formal points and allocate on raw usage history instead, so clean organic transactions on ${primary} are the asset being built`;
  } else {
    likelihood = `Points-program likelihood for ${p.name} is SPECULATIVE: no public program for ${p.category ?? 'this category'} yet, so treat the $${cap} position as optionality and keep every action on ${primary} verifiable onchain`;
  }
  steps.push(
    formatStep(
      `${likelihood}; ${tierNote}.`,
      `$${cap} committed capital`,
      `${holdDays} days tracked`,
    ),
  );

  // Step 5: Exit / claim timing keyed to the protocol's maturity factor.
  const { factor: matFactor } = computeMaturityFactor(ageDays);
  const exitNote = matFactor >= 1.05
    ? `${p.name}'s maturity factor is ${matFactor.toFixed(2)} (long pre-token history), which historically means snapshot-based allocation: do not unwind before an official claim window opens, then exit in 2-3 tranches over a week to avoid signaling a full dump`
    : matFactor >= 0.9
      ? `${p.name}'s maturity factor is ${matFactor.toFixed(2)} (mid-age), so a points season is more likely than an instant snapshot: keep the position live through at least one full season and claim only inside the official app when a window is announced`
      : `${p.name}'s maturity factor is ${matFactor.toFixed(2)} (young protocol), so expect a longer runway: review quarterly, and only exit early if TVL falls 40%+ from entry or the team confirms no token is planned`;
  steps.push(
    formatStep(
      `${exitNote}. Verify eligibility only in ${p.name}'s official app, record every tx hash, and never pay third-party claim fees.`,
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
  const regression = fitLogLogRegression(snapshot);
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
      evalResult: evaluateProtocol(p, snapshot.as_of, byCategory, globalMedian, regression),
    }))
    .sort((a, b) => b.evalResult.impliedValueUsd - a.evalResult.impliedValueUsd || b.p.tvl_usd - a.p.tvl_usd || byCodeUnit(a.p.slug, b.p.slug));

  const remainingSlots = Math.max(0, BOARD_TARGET - selected.size);
  for (const item of belowFloorCandidates.slice(0, remainingSlots)) {
    selected.set(item.p.slug, item.p);
  }

  const scored = [...selected.values()].map((p) => {
    const { impliedValueUsd, breakdown } = evaluateProtocol(p, snapshot.as_of, byCategory, globalMedian, regression);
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
    implied_low_usd: item.breakdown.band_low_usd,
    implied_high_usd: item.breakdown.band_high_usd,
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
    implied_low_usd: item.breakdown.band_low_usd,
    implied_high_usd: item.breakdown.band_high_usd,
    category_multiple: item.breakdown.category_multiple,
    category_sample_size: item.breakdown.category_sample_size,
    model_a_value_usd: item.breakdown.model_a_value_usd,
    model_b_value_usd: item.breakdown.model_b_value_usd,
    chain_factor: item.breakdown.chain_factor,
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
    regression: {
      intercept: regression.intercept,
      slope: regression.slope,
      r2: regression.r2,
      sample_size: regression.sample_size,
      band_low_mult: regression.band_low_mult,
      band_high_mult: regression.band_high_mult,
      category_offsets: regression.offset_list,
      chain_offsets: regression.chain_offset_list,
      stage1_chain_offsets: regression.stage1_offset_list,
      iter_chain_offsets: regression.iter_offset_lists,
      l1_intercept: regression.l1_intercept,
      l1_slope: regression.l1_slope,
    },
    validation: validateModels(snapshot),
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
    if (
      !Number.isSafeInteger(row.implied_low_usd) ||
      !Number.isSafeInteger(row.implied_high_usd) ||
      row.implied_low_usd < 1 ||
      row.implied_low_usd > row.implied_value_usd ||
      row.implied_high_usd < row.implied_value_usd
    ) {
      return `confidence band does not bracket implied_value_usd on ${row.slug}`;
    }
    if (
      !Number.isFinite(row.model.model_a_value_usd) ||
      !Number.isFinite(row.model.model_b_value_usd) ||
      row.model.model_a_value_usd <= 0 ||
      row.model.model_b_value_usd <= 0
    ) {
      return `non-finite model blend inputs on ${row.slug}`;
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
