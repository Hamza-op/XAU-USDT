import {
  ActiveSweep5m,
  ActiveTradeCoach,
  AlphaRegime,
  BookLevel,
  BookTicker,
  Candle,
  CrossVenueConsensus,
  FakeoutReason,
  GoldMicrostructureState,
  GoldVenueId,
  LiquidityApproachAlert,
  LiquidityPool,
  LiquidityState,
  LiquiditySweepSetup,
  LiquidityTimeframe,
  MarketSymbol,
  PersistedSessionState,
  RenderMode,
  SignalState,
  TerminalConfig,
  UpstreamLeadSignal,
  UpstreamLeadVenue,
  VenueQuote,
  isGoldSymbol,
} from '../types/terminal';

export const SESSION_STORAGE_KEY = 'arena_sniper_session_v1';

export const DEFAULT_TERMINAL_CONFIG: TerminalConfig = {
  symbol: 'XAUUSDT',
  lagSeconds: 0.0,
  gapThreshold: 0.8,
  min3sVolume: 25000,
  activeFeed: 'spot',
  showLiquidity: false,
  liquidityTfFilter: 'ALL',
  renderMode: 'turbo',
  renderModeVersion: 3,
  antiFakeoutShield: true,
  adaptiveAtrThreshold: true,
  showTradeRoyaleGhost: true,
  audioAlerts: false,
};

const VALID_TF_FILTERS: ReadonlyArray<'ALL' | LiquidityTimeframe> = ['ALL', '1D', '1H', '15M', '5M'];

export const MAX_1M_CANDLE_HISTORY = 1440; // 24 full hours (1 day) of 1-minute candles

/**
 * Sanitizes 1-minute candle series to prevent multi-feed basis collisions (e.g. PAXG vs XAU)
 * or corrupted cache entries from producing artificial giant wicks/bodies.
 * Retains up to `maxCandles` (default 1,440 = 24 hours / 1 full day).
 */
export function sanitizeCandleSeries(
  candles: Candle[],
  maxCandles: number = MAX_1M_CANDLE_HISTORY
): Candle[] {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  const valid = candles
    .filter(
      (c) =>
        c &&
        typeof c.time === 'number' &&
        c.time > 0 &&
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close) &&
        c.open > 0 &&
        c.close > 0
    )
    .map((c) => ({ ...c }))
    .sort((a, b) => a.time - b.time);

  if (valid.length === 0) return [];

  const lastClose = valid[valid.length - 1].close;
  const isGoldScale = lastClose < 10000;
  const maxSingleBarBody = isGoldScale ? 6.5 : 450;
  const maxSingleWickExtension = isGoldScale ? 4.5 : 300;
  // Allow full 24-hour intraday range ($250 on Gold, $12,000 on BTC) while dropping wrong-asset cache
  const maxDeviationFromAnchor = isGoldScale ? 250.0 : 12000;

  const scaleFiltered = valid.filter(
    (c) => Math.abs(c.close - lastClose) <= maxDeviationFromAnchor
  );
  if (scaleFiltered.length === 0) return [];

  for (let i = 0; i < scaleFiltered.length; i++) {
    const c = scaleFiltered[i];
    if (i > 0 && c.time - scaleFiltered[i - 1].time === 60) {
      c.open = scaleFiltered[i - 1].close;
    }
    // Clamp corrupted giant bodies caused by stale cache merges
    if (Math.abs(c.close - c.open) > maxSingleBarBody) {
      const dir = c.close >= c.open ? 1 : -1;
      c.open = Number((c.close - dir * maxSingleBarBody).toFixed(2));
    }
    const bodyHigh = Math.max(c.open, c.close);
    const bodyLow = Math.min(c.open, c.close);
    c.high = Number(Math.min(Math.max(c.high, bodyHigh), bodyHigh + maxSingleWickExtension).toFixed(2));
    c.low = Number(Math.max(Math.min(c.low, bodyLow), bodyLow - maxSingleWickExtension).toFixed(2));
  }

  return scaleFiltered.slice(-maxCandles);
}

/**
 * Loads user session configuration and recent candle cache from localStorage.
 * If the user refreshes the page, all of their changes (market symbol, Gold liquidity ON/OFF,
 * HTF timeframe filter, lag offset, gap threshold, volume filter, zoom mode, swept pools) are preserved.
 * Clearing browser cache / site data naturally resets to factory defaults.
 */
export function loadPersistedSession(
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined' ? window.localStorage : null,
  now: number = Date.now()
): PersistedSessionState | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSessionState>;
    if (!parsed || typeof parsed !== 'object' || !parsed.config) return null;

    const rawCfg = parsed.config as Partial<TerminalConfig> & { symbol?: string };
    // Migrate any legacy saved XAUUSD session cleanly to clean Main Gold (XAUUSDT)
    const symbol: MarketSymbol = rawCfg.symbol === 'BTCUSDT' ? 'BTCUSDT' : 'XAUUSDT';
    const preset = getMarketPreset(symbol);

    const lagSeconds =
      typeof rawCfg.lagSeconds === 'number' && Number.isFinite(rawCfg.lagSeconds)
        ? Math.max(0, Math.min(5, rawCfg.lagSeconds))
        : 0.0;
    const gapThreshold =
      typeof rawCfg.gapThreshold === 'number' && rawCfg.gapThreshold > 0
        ? rawCfg.gapThreshold
        : preset.defaultGapThreshold;
    const min3sVolume =
      typeof rawCfg.min3sVolume === 'number' && rawCfg.min3sVolume >= 5000
        ? rawCfg.min3sVolume
        : preset.defaultMin3sVolume;
    const activeFeed: 'spot' | 'futures' = rawCfg.activeFeed === 'futures' ? 'futures' : 'spot';
    const showLiquidity = rawCfg.showLiquidity === true;
    const liquidityTfFilter: 'ALL' | LiquidityTimeframe =
      rawCfg.liquidityTfFilter && VALID_TF_FILTERS.includes(rawCfg.liquidityTfFilter)
        ? rawCfg.liquidityTfFilter
        : 'ALL';
    const renderMode: RenderMode =
      rawCfg.renderModeVersion !== 3
        ? 'turbo'
        : rawCfg.renderMode === 'stable' || rawCfg.renderMode === 'smooth'
        ? rawCfg.renderMode
        : 'turbo';
    const renderModeVersion = 3;
    const antiFakeoutShield = rawCfg.antiFakeoutShield !== false;
    const adaptiveAtrThreshold = rawCfg.adaptiveAtrThreshold !== false;
    const showTradeRoyaleGhost = rawCfg.showTradeRoyaleGhost !== false;
    const audioAlerts = rawCfg.audioAlerts === true;

    const zoomMode: '15m' | '60m' = parsed.zoomMode === '15m' ? '15m' : '60m';
    const isDrawerOpen = Boolean(parsed.isDrawerOpen);
    const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0;
    const isCacheFresh = now - updatedAt < 15 * 60 * 1000; // 15 minutes freshness for candle cache

    const rawCached = parsed.cachedCandles as
      | (Partial<Record<MarketSymbol, Candle[]>> & { XAUUSD?: Candle[] })
      | undefined;
    const goldCached =
      rawCached?.XAUUSDT && rawCached.XAUUSDT.length > 0
        ? rawCached.XAUUSDT
        : rawCached?.XAUUSD || [];

    const sanitizedCachedCandles =
      isCacheFresh && rawCached
        ? {
            BTCUSDT: sanitizeCandleSeries(rawCached.BTCUSDT || []),
            XAUUSDT: sanitizeCandleSeries(goldCached),
          }
        : undefined;

    return {
      config: {
        symbol,
        lagSeconds,
        gapThreshold,
        min3sVolume,
        activeFeed,
        showLiquidity,
        liquidityTfFilter,
        renderMode,
        renderModeVersion,
        antiFakeoutShield,
        adaptiveAtrThreshold,
        showTradeRoyaleGhost,
        audioAlerts,
      },
      zoomMode,
      isDrawerOpen,
      sweptPoolIds: Array.isArray(parsed.sweptPoolIds)
        ? parsed.sweptPoolIds.filter((id): id is string => typeof id === 'string').slice(-50)
        : [],
      cachedCandles: sanitizedCachedCandles,
      cachedGoldMtf: isCacheFresh && parsed.cachedGoldMtf ? parsed.cachedGoldMtf : undefined,
      updatedAt: updatedAt || now,
    };
  } catch {
    return null;
  }
}

export function savePersistedSession(
  state: PersistedSessionState,
  storage: Pick<Storage, 'setItem'> | null = typeof window !== 'undefined' ? window.localStorage : null
): void {
  if (!storage) return;
  try {
    const compactState: PersistedSessionState = state.cachedCandles
      ? {
          ...state,
          cachedCandles: {
            BTCUSDT: state.cachedCandles.BTCUSDT?.slice(-180),
            XAUUSDT: state.cachedCandles.XAUUSDT?.slice(-180),
          },
        }
      : state;
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(compactState));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearPersistedSession(
  storage: Pick<Storage, 'removeItem'> | null = typeof window !== 'undefined' ? window.localStorage : null
): void {
  if (!storage) return;
  try {
    storage.removeItem(SESSION_STORAGE_KEY);
  } catch {}
}

/**
 * Inline WebAssembly (Wasm) Binary Kernel for Sub-Microsecond Gap & Polarity Math.
 * Compiled synchronously at module load time from raw Wasm bytecode.
 * Exports:
 * - computeGap(currentPrice: f64, delayedPrice: f64) -> f64
 */
const WASM_KERNEL_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, // magic "\0asm"
  0x01, 0x00, 0x00, 0x00, // version 1
  // Type section: 1 func type (f64, f64) -> f64
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7c, 0x7c, 0x01, 0x7c,
  // Function section: 1 function of type 0
  0x03, 0x02, 0x01, 0x00,
  // Export section: export "computeGap" -> func 0
  0x07, 0x0e, 0x01, 0x0a, 0x63, 0x6f, 0x6d, 0x70, 0x75, 0x74, 0x65, 0x47, 0x61, 0x70, 0x00, 0x00,
  // Code section: local.get 0, local.get 1, f64.sub, end
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0xa1, 0x0b,
]);

let wasmComputeGap: (currentPrice: number, delayedPrice: number) => number = (a, b) => a - b;
try {
  const wasmModule = new WebAssembly.Module(WASM_KERNEL_BYTES);
  const wasmInstance = new WebAssembly.Instance(wasmModule);
  if (typeof wasmInstance.exports.computeGap === 'function') {
    wasmComputeGap = wasmInstance.exports.computeGap as (a: number, b: number) => number;
  }
} catch {
  // Fallback to native IEEE-754 subtraction if Wasm is restricted
}

export { wasmComputeGap };

/**
 * Computes the effective delayed reference price to maximize lead time (>1.5s–2.5s) over Play.TradeRoyale.com.
 * - Play.TradeRoyale.com batches Binance Futures XAUUSDT ticks on a 1,000ms server timer + ~200ms Socket.IO hop
 *   + 700ms client cubic-ease-out animation (`Mt=700`), lagging the raw exchange matching engine by ~1.8s.
 * - In ZERO DELAY mode (`lagSeconds === 0`), this compares both the current 1m candle open and the 1.8s rolling
 *   tick buffer so mid-candle 1.5s–2.0s institutional breakouts trigger immediately.
 */
export function computeEffectiveLeadReferencePrice(
  ringBuffer: RingPriceBuffer,
  nowMs: number,
  currentPrice: number,
  candleOpen: number,
  lagSeconds: number
): number {
  const safeOpen = candleOpen > 0 ? candleOpen : currentPrice;
  if (lagSeconds > 0) {
    return ringBuffer.getPriceSecondsAgo(nowMs, lagSeconds) || safeOpen;
  }
  const price1800msAgo = ringBuffer.getPriceSecondsAgo(nowMs, 1.8);
  if (price1800msAgo !== null && price1800msAgo > 0) {
    const gap1800ms = Math.abs(wasmComputeGap(currentPrice, price1800msAgo));
    const gapOpen = Math.abs(wasmComputeGap(currentPrice, safeOpen));
    if (gap1800ms > gapOpen) {
      return price1800msAgo;
    }
  }
  return safeOpen;
}

/**
 * Ultra-fast zero-locale USD price formatter (e.g. 96542.75 -> "$96,542.75").
 * Avoids slow Intl / Number.prototype.toLocaleString allocations on the render/DOM path.
 */
export function formatFastUsdPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '$---';
  const totalCents = Math.round(price * 100);
  const whole = Math.floor(totalCents / 100);
  const cents = totalCents % 100;
  const centsStr = cents < 10 ? `0${cents}` : `${cents}`;
  if (whole >= 1000) {
    const thousands = Math.floor(whole / 1000);
    const rem = whole % 1000;
    const hundredsStr = rem < 10 ? `00${rem}` : rem < 100 ? `0${rem}` : `${rem}`;
    return `$${thousands},${hundredsStr}.${centsStr}`;
  }
  return `$${whole}.${centsStr}`;
}

/**
 * Zero-Allocation Contiguous Float64Array Circular Ring Buffer for Tick History.
 * Eliminates all per-tick V8 heap allocations and garbage collection pauses.
 */
export class RingPriceBuffer {
  private times: Float64Array;
  private prices: Float64Array;
  private capacity: number;
  private head: number = 0;
  private size: number = 0;
  private lastTime: number = 0;

  constructor(capacity: number = 16384) {
    this.capacity = capacity;
    this.times = new Float64Array(capacity);
    this.prices = new Float64Array(capacity);
  }

  public push(time: number, price: number): void {
    if (!Number.isFinite(price) || price <= 0) return;
    // Ignore genuinely ancient historical timestamps (>10 minutes older than latest tick)
    if (this.size > 0 && time < this.lastTime - 600000) {
      return;
    }
    // Self-heal if clock calibration shifted timestamp backwards slightly (<10m):
    // Reset stale future-clock entries so the circular buffer remains strictly monotonic for O(log N) binary search
    if (this.size > 0 && time < this.lastTime - 1500) {
      this.head = 0;
      this.size = 0;
      this.lastTime = time;
    }
    const safeTime = time > this.lastTime ? time : this.lastTime;
    this.lastTime = safeTime;

    this.times[this.head] = safeTime;
    this.prices[this.head] = price;
    this.head = (this.head + 1) % this.capacity;
    if (this.size < this.capacity) {
      this.size++;
    }
  }

  public getLatestPrice(): number | null {
    if (this.size === 0) return null;
    const latestIdx = (this.head - 1 + this.capacity) % this.capacity;
    return this.prices[latestIdx];
  }

  public getSize(): number {
    return this.size;
  }

  /**
   * Find price nearest to (now - secondsAgo * 1000) in O(log N) time with zero allocations.
   */
  public getPriceSecondsAgo(now: number, secondsAgo: number): number | null {
    if (this.size === 0) return null;
    if (secondsAgo <= 0) return this.getLatestPrice();

    const cap = this.capacity;
    const sz = this.size;
    const hd = this.head;
    const times = this.times;
    const prices = this.prices;

    const latestIdx = (hd - 1 + cap) % cap;
    const latestTime = times[latestIdx];
    const refNow = now < latestTime ? now : latestTime || now;
    const targetTime = refNow - secondsAgo * 1000;

    // Logical index 0 is oldest, sz - 1 is newest
    const oldestOffset = (hd - sz + cap) % cap;
    const oldestTime = times[oldestOffset];

    // Fast boundary checks & monotonic binary search
    if (targetTime <= oldestTime) {
      return prices[oldestOffset];
    }
    if (targetTime >= latestTime) {
      return prices[latestIdx];
    }

    let lo = 0;
    let hi = sz - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const idx = (oldestOffset + mid) % cap;
      if (times[idx] < targetTime) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const idxHi = (oldestOffset + lo) % cap;
    if (lo === 0) return prices[idxHi];
    const idxLo = (oldestOffset + lo - 1) % cap;
    const diffHi = Math.abs(times[idxHi] - targetTime);
    const diffLo = Math.abs(times[idxLo] - targetTime);
    return diffLo <= diffHi ? prices[idxLo] : prices[idxHi];
  }

  public getTrailPrices(now: number): { now: number; s1: number; s2: number; s3: number; s5: number } {
    const latest = this.getLatestPrice() || 0;
    return {
      now: latest,
      s1: this.getPriceSecondsAgo(now, 1.0) || latest,
      s2: this.getPriceSecondsAgo(now, 2.0) || latest,
      s3: this.getPriceSecondsAgo(now, 3.0) || latest,
      s5: this.getPriceSecondsAgo(now, 5.0) || latest,
    };
  }

  public clear(): void {
    this.head = 0;
    this.size = 0;
    this.lastTime = 0;
  }
}

/**
 * Polarity helper for candlestick coloring.
 */
export function computeCandlePolarity(
  open: number,
  close: number,
  prevIsBull: boolean,
  deadband: number = 0.0
): boolean {
  const diff = close - open;
  if (diff > deadband) return true;
  if (diff < -deadband) return false;
  return prevIsBull;
}

/**
 * Frame-rate-independent exponential smoothing for live candlestick close rendering.
 * Prevents brutal tick-by-tick visual thrashing while converging cleanly with zero overshoot.
 */
export function stepSmoothCandleClose(
  displayedClose: number,
  targetClose: number,
  dtMs: number,
  snapEpsilon: number = 0.01,
  tauMs: number = 85
): number {
  if (!Number.isFinite(displayedClose) || displayedClose <= 0) return targetClose;
  if (!Number.isFinite(targetClose) || targetClose <= 0) return displayedClose;
  const diff = targetClose - displayedClose;
  if (Math.abs(diff) <= snapEpsilon) return targetClose;
  const clampedDt = Math.max(1, Math.min(80, dtMs));
  const alpha = 1 - Math.exp(-clampedDt / Math.max(15, tauMs));
  const next = displayedClose + diff * alpha;
  return Math.abs(targetClose - next) <= snapEpsilon ? targetClose : next;
}

/**
 * Adaptive momentum-aware candle close smoothing.
 * Locks aggressively (fastTauMs ~28ms) on genuine breakouts and body continuations so price
 * impulses lead TradeRoyale by >1s, while smoothly damping tiny spread micro-chatter
 * (calmTauMs ~115ms) so live candlesticks stay rock-solid with zero twitching or overshoot.
 */
export function stepAdaptiveSmoothClose(
  displayedClose: number,
  targetClose: number,
  candleOpen: number,
  dtMs: number,
  snapEpsilon: number = 0.01,
  breakoutThreshold: number = 0.08,
  fastTauMs: number = 28,
  calmTauMs: number = 115
): number {
  if (!Number.isFinite(displayedClose) || displayedClose <= 0) return targetClose;
  if (!Number.isFinite(targetClose) || targetClose <= 0) return displayedClose;
  const diff = targetClose - displayedClose;
  const absDiff = Math.abs(diff);
  if (absDiff <= snapEpsilon) return targetClose;

  const isBreakout = absDiff >= breakoutThreshold;
  const bodyDir = targetClose - candleOpen;
  const isExpandingImpulse =
    Math.abs(bodyDir) >= breakoutThreshold * 0.5 &&
    ((bodyDir > 0 && diff > 0) || (bodyDir < 0 && diff < 0));

  let effectiveTau: number;
  if (isBreakout) {
    effectiveTau = fastTauMs;
  } else if (isExpandingImpulse) {
    effectiveTau = fastTauMs + (calmTauMs - fastTauMs) * 0.3;
  } else {
    const ratio = Math.min(1, absDiff / Math.max(snapEpsilon, breakoutThreshold));
    effectiveTau = calmTauMs - (calmTauMs - fastTauMs) * ratio * 0.5;
  }

  const clampedDt = Math.max(1, Math.min(80, dtMs));
  const alpha = 1 - Math.exp(-clampedDt / Math.max(12, effectiveTau));
  const next = displayedClose + diff * alpha;
  return Math.abs(targetClose - next) <= snapEpsilon ? targetClose : next;
}

/**
 * 0ms Direct-Snap Turbo Candle Close Renderer.
 * Snaps immediately to live exchange price on any move >= hysteresisEps (default $0.02)
 * or when crossing candleOpen, eliminating 50-350ms of exponential smoothing lag while
 * filtering out 1-cent bid/ask visual vibration.
 */
export function stepTurboCandleClose(
  displayedClose: number,
  targetClose: number,
  candleOpen: number,
  hysteresisEps: number = 0.02,
  _snapBreakoutEps: number = 0.04
): number {
  if (!Number.isFinite(targetClose) || targetClose <= 0) return displayedClose;
  if (!Number.isFinite(displayedClose) || displayedClose <= 0) return targetClose;
  if (Math.abs(targetClose - displayedClose) >= hysteresisEps - 1e-6) {
    return targetClose;
  }
  // Also snap immediately if price crossed the candle open polarity boundary
  if (
    (displayedClose < candleOpen && targetClose >= candleOpen + hysteresisEps * 0.5) ||
    (displayedClose > candleOpen && targetClose <= candleOpen - hysteresisEps * 0.5)
  ) {
    return targetClose;
  }
  return displayedClose;
}

/**
 * 3-Sample Rolling Median Filter (zero allocation).
 * Eliminates single-tick spike teleports with ~1 tick (~15ms) cost.
 */
export class RollingMedian3 {
  private a: number = 0;
  private b: number = 0;
  private c: number = 0;
  private count: number = 0;

  public push(price: number): number {
    if (!Number.isFinite(price) || price <= 0) return this.c || price;
    if (this.count === 0) {
      this.a = this.b = this.c = price;
      this.count = 1;
      return price;
    }
    if (this.count === 1) {
      this.a = this.b;
      this.b = this.c;
      this.c = price;
      this.count = 2;
      return (this.b + this.c) * 0.5;
    }
    this.a = this.b;
    this.b = this.c;
    this.c = price;
    this.count = 3;
    if (this.a <= this.b) {
      if (this.b <= this.c) return this.b;
      return this.a >= this.c ? this.a : this.c;
    }
    if (this.a <= this.c) return this.a;
    return this.b >= this.c ? this.b : this.c;
  }

  public reset(): void {
    this.a = 0;
    this.b = 0;
    this.c = 0;
    this.count = 0;
  }
}

/**
 * Volatility-Adaptive Critically-Damped Stable Lead Renderer.
 * - Adaptive noise deadband holds rock-solid against micro-chatter.
 * - Fast lock (34ms tau) on expanding breakouts (~1.3s-1.7s ahead of TradeRoyale).
 * - Calm damping (145ms tau) on counter-tick whip-saw reversals.
 * - Frame slew cap prevents sudden visual teleporting.
 */
export function stepStableLeadClose(
  displayedClose: number,
  targetClose: number,
  candleOpen: number,
  dtMs: number,
  atr1m: number = 1.0,
  isGold: boolean = true
): number {
  if (!Number.isFinite(targetClose) || targetClose <= 0) return displayedClose;
  if (!Number.isFinite(displayedClose) || displayedClose <= 0) return targetClose;

  const diff = targetClose - displayedClose;
  const absDiff = Math.abs(diff);
  const deadband = isGold ? Math.max(0.04, Math.min(0.14, atr1m * 0.04)) : 1.0;
  if (absDiff < deadband) return displayedClose;

  const breakoutThreshold = isGold ? Math.max(0.10, atr1m * 0.10) : 18.0;
  const bodyDir = targetClose - candleOpen;
  const isExpanding =
    absDiff >= breakoutThreshold ||
    (Math.abs(bodyDir) >= breakoutThreshold * 0.5 &&
      ((bodyDir > 0 && diff > 0) || (bodyDir < 0 && diff < 0)));

  const effectiveTau = isExpanding ? 34 : 145;
  const clampedDt = Math.max(1, Math.min(80, dtMs));
  const alpha = 1 - Math.exp(-clampedDt / effectiveTau);
  let step = diff * alpha;

  const maxStep = isGold ? Math.max(0.35, atr1m * 0.45) : 120;
  if (Math.abs(step) > maxStep) {
    step = Math.sign(step) * maxStep;
  }

  const next = displayedClose + step;
  if (diff > 0) return Math.min(targetClose, next);
  return Math.max(targetClose, next);
}

/**
 * Validates top-of-book bid/ask quotes so inverted or abnormally wide depth frames
 * never inject violent spikes into live candlestick bars.
 */
export function isValidBboSpread(bidPrice: number, askPrice: number): boolean {
  if (!Number.isFinite(bidPrice) || !Number.isFinite(askPrice)) return false;
  if (bidPrice <= 0 || askPrice < bidPrice) return false;
  return (askPrice - bidPrice) / bidPrice <= 0.0035;
}

export interface OrderBookLeadResult {
  leadPrice: number;
  isSellSweep: boolean;
  sweptQty: number;
  bidImbalancePct: number;
}

/**
 * Zero-Lag L1+L2 Order-Book Micro-Price & Sweep Lead Engine.
 * Eliminates spread-freeze delays (when @trade is quiet for 1-3s) by computing queue-weighted
 * micro-price + 5-level depth pressure bounded strictly inside live exchange [bidPrice, askPrice].
 * Captures directional shifts at 0ms — 1,000ms-2,500ms ahead of TradeRoyale's batched+eased feed
 * without injecting phantom wicks outside the exchange book.
 */
export function computeOrderBookLeadPrice(
  bidPrice: number,
  bidQty: number,
  askPrice: number,
  askQty: number,
  lastKnownPrice: number,
  prevBidPrice: number = 0,
  prevAskPrice: number = 0,
  bidDepth5: number = bidQty,
  askDepth5: number = askQty
): OrderBookLeadResult {
  if (!isValidBboSpread(bidPrice, askPrice)) {
    return { leadPrice: 0, isSellSweep: false, sweptQty: 0, bidImbalancePct: 50 };
  }

  const safeBidQty = Math.max(0.001, bidQty || 0);
  const safeAskQty = Math.max(0.001, askQty || 0);
  const l1Total = safeBidQty + safeAskQty;
  const l1Micro = (bidPrice * safeAskQty + askPrice * safeBidQty) / l1Total;
  const l1Skew = (safeBidQty - safeAskQty) / l1Total; // [-1, +1]

  const safeBidD5 = Math.max(safeBidQty, bidDepth5 || 0);
  const safeAskD5 = Math.max(safeAskQty, askDepth5 || 0);
  const l5Total = safeBidD5 + safeAskD5;
  const l5Skew = l5Total > 0 ? (safeBidD5 - safeAskD5) / l5Total : l1Skew;

  const pressure = l1Skew * 0.6 + l5Skew * 0.4;
  const bidImbalancePct = Math.max(1, Math.min(99, (pressure + 1) * 50));

  const round2 = (v: number) => Math.round(v * 100) / 100;
  const clampToBook = (v: number) => Math.max(bidPrice, Math.min(askPrice, round2(v)));
  const microCents = clampToBook(l1Micro);
  const spread = askPrice - bidPrice;

  if (lastKnownPrice <= 0) {
    return {
      leadPrice: microCents,
      isSellSweep: pressure < 0,
      sweptQty: 0,
      bidImbalancePct,
    };
  }

  let leadPrice = 0;
  let isSellSweep = pressure < 0;
  let sweptQty = 0;

  // 1. Hard BBO Breach: bid stepped above last trade or ask stepped below last trade (100% exchange-proven)
  if (bidPrice > lastKnownPrice) {
    leadPrice = bidPrice;
    isSellSweep = false;
    sweptQty = Math.round(Math.max(0.15, Math.min(8, safeBidQty * 0.15)) * 1000) / 1000;
  } else if (askPrice < lastKnownPrice) {
    leadPrice = askPrice;
    isSellSweep = true;
    sweptQty = Math.round(Math.max(0.15, Math.min(8, safeAskQty * 0.15)) * 1000) / 1000;
  } else if (prevBidPrice > 0 && prevAskPrice > 0 && spread >= 0.005) {
    // 2. Confirmed Full-Book Shift (both bid AND ask stepped in same direction — including Binance XAUUSDT's $0.01 spread!)
    const bothUp = bidPrice > prevBidPrice && askPrice > prevAskPrice;
    const bothDown = bidPrice < prevBidPrice && askPrice < prevAskPrice;
    if (bothUp) {
      const targetUp = pressure >= 0.12 ? askPrice : microCents;
      if (targetUp > lastKnownPrice) {
        leadPrice = targetUp;
        isSellSweep = false;
        sweptQty = Math.round(Math.max(0.12, Math.min(6, safeBidQty * 0.12)) * 1000) / 1000;
      }
    } else if (bothDown) {
      const targetDown = pressure <= -0.12 ? bidPrice : microCents;
      if (targetDown < lastKnownPrice) {
        leadPrice = targetDown;
        isSellSweep = true;
        sweptQty = Math.round(Math.max(0.12, Math.min(6, safeAskQty * 0.12)) * 1000) / 1000;
      }
    } else {
      // 3. Directional One-Sided Book Shift with L1+L5 Pressure Confirmation
      const oneSideUp =
        (bidPrice > prevBidPrice && askPrice >= prevAskPrice) ||
        (askPrice > prevAskPrice && bidPrice >= prevBidPrice);
      const oneSideDown =
        (askPrice < prevAskPrice && bidPrice <= prevBidPrice) ||
        (bidPrice < prevBidPrice && askPrice <= prevBidPrice);

      if (oneSideUp && pressure >= 0.25 && microCents > lastKnownPrice) {
        leadPrice = microCents;
        isSellSweep = false;
        sweptQty = Math.round(Math.max(0.1, Math.min(5, safeBidQty * 0.1)) * 1000) / 1000;
      } else if (oneSideDown && pressure <= -0.25 && microCents < lastKnownPrice) {
        leadPrice = microCents;
        isSellSweep = true;
        sweptQty = Math.round(Math.max(0.1, Math.min(5, safeAskQty * 0.1)) * 1000) / 1000;
      }
    }
  }

  return { leadPrice, isSellSweep, sweptQty, bidImbalancePct };
}

/**
 * Detects whether a 1-minute candle series has any missing minute holes inside the recent
 * window or has fallen behind the current exchange minute (e.g., after background tab suspension).
 */
export function hasCandleTimelineGap(
  candles: Candle[],
  exchangeNowMs: number,
  recentWindow: number = 60
): boolean {
  if (candles.length === 0) return true;
  const startIdx = Math.max(1, candles.length - recentWindow);
  for (let i = startIdx; i < candles.length; i++) {
    if (candles[i].time - candles[i - 1].time > 60) {
      return true;
    }
  }
  const expectedMinuteSec = Math.floor(exchangeNowMs / 60000) * 60;
  const lastTime = candles[candles.length - 1].time;
  return expectedMinuteSec - lastTime >= 60;
}

export interface LogicalRange {
  from: number;
  to: number;
}

/**
 * Computes the exact preserved visible logical range after a candle array is replaced
 * (e.g., by an authoritative background klines backfill or wick-mode toggle) so the
 * user's zoom width and pan location NEVER jump or snap back.
 */
export function computePreservedLogicalRange(
  prevRange: LogicalRange | null,
  prevCandles: Candle[],
  nextCandles: Candle[]
): LogicalRange | null {
  if (!prevRange || prevCandles.length === 0 || nextCandles.length === 0) {
    return null;
  }
  const span = prevRange.to - prevRange.from;
  if (!Number.isFinite(span) || span <= 0) return null;

  const prevFirstTime = prevCandles[0].time;
  const nextFirstTime = nextCandles[0].time;
  let shift = 0;

  if (prevFirstTime !== nextFirstTime) {
    const idxInNext = nextCandles.findIndex((c) => c.time === prevFirstTime);
    if (idxInNext !== -1) {
      shift = idxInNext;
    } else {
      const idxInPrev = prevCandles.findIndex((c) => c.time === nextFirstTime);
      if (idxInPrev !== -1) {
        shift = -idxInPrev;
      } else {
        shift = Math.round((prevFirstTime - nextFirstTime) / 60);
      }
    }
  }

  return {
    from: prevRange.from + shift,
    to: prevRange.to + shift,
  };
}

/**
 * Full 24-hour (1,440 1-minute candles = 1 day) candle manager with zero-lag tick updates
 * and seamless open-to-close bar continuity.
 */
export class CandleManager {
  private candles: Candle[] = [];
  private readonly MAX_CANDLES: number;

  constructor(initialCandles: Candle[] = [], maxCandles: number = MAX_1M_CANDLE_HISTORY) {
    this.MAX_CANDLES = Math.max(1, maxCandles);
    if (initialCandles.length > 0) {
      this.setCandles(initialCandles);
    }
  }

  public setCandles(candles: Candle[]): void {
    this.candles = sanitizeCandleSeries(candles, this.MAX_CANDLES).slice(-this.MAX_CANDLES);
  }

  /**
   * Safely merges authoritative historical bootstrap candles from the exchange
   * with any in-flight live WebSocket ticks for the current forming minute bar.
   * Historical completed bars (time < latestHistorical.time) are NEVER polluted
   * by stale cached or fallback candles.
   */
  public mergeHistoricalCandles(historical: Candle[]): Candle[] {
    if (historical.length === 0) return this.candles;
    const cleanHistorical = sanitizeCandleSeries(historical, this.MAX_CANDLES);
    if (cleanHistorical.length === 0) return this.candles;

    const latestHist = cleanHistorical[cleanHistorical.length - 1];
    const isGoldScale = latestHist.close < 10000;
    const maxLiveBasisDiff = isGoldScale ? 4.0 : 250.0;
    const maxLiveBarRange = isGoldScale ? 5.0 : 350.0;

    const map = new Map<number, Candle>();
    for (const c of cleanHistorical) {
      map.set(c.time, { ...c });
    }

    // Only merge live in-flight WebSocket bars at or after the latest historical minute
    // and only if price-aligned with the authoritative historical close
    for (const live of this.candles) {
      if (live.time < latestHist.time) continue;
      if (
        Math.abs(live.close - latestHist.close) > maxLiveBasisDiff ||
        live.high - live.low > maxLiveBarRange
      ) {
        continue;
      }
      const existing = map.get(live.time);
      if (existing) {
        existing.high = Math.max(existing.high, live.high);
        existing.low = Math.min(existing.low, live.low);
        existing.close = live.close;
        existing.volume = Math.max(existing.volume, live.volume);
      } else {
        map.set(live.time, { ...live });
      }
    }

    const merged = Array.from(map.values()).sort((a, b) => a.time - b.time);
    for (let i = 1; i < merged.length; i++) {
      const prev = merged[i - 1];
      const curr = merged[i];
      if (curr.time - prev.time === 60) {
        curr.open = prev.close;
        curr.high = Math.max(curr.high, curr.open, curr.close);
        curr.low = Math.min(curr.low, curr.open, curr.close);
      }
    }
    this.candles = merged.slice(-this.MAX_CANDLES);
    return this.candles;
  }

  /**
   * Fast, history-preserving backfill merge for recent exchange 1m klines (e.g., after
   * tab focus return or mobile OS background suspension). Preserves all earlier 24h bars
   * before `recent[0].time`, authoritatively replaces/heals every closed bar in the backfill
   * window, and merges the live forming bar without clobbering newer live ticks.
   */
  public mergeRecentBackfill(recent: Candle[]): Candle[] {
    if (recent.length === 0) return this.candles;
    const cleanRecent = sanitizeCandleSeries(recent, this.MAX_CANDLES);
    if (cleanRecent.length === 0) return this.candles;

    const earliestRecentTime = cleanRecent[0].time;
    const latestRecent = cleanRecent[cleanRecent.length - 1];
    const isGoldScale = latestRecent.close < 10000;
    const maxLiveBasisDiff = isGoldScale ? 4.0 : 250.0;
    const maxLiveBarRange = isGoldScale ? 5.0 : 350.0;

    const map = new Map<number, Candle>();

    // 1. Preserve older historical bars prior to the recent backfill window
    for (const old of this.candles) {
      if (old.time < earliestRecentTime) {
        map.set(old.time, { ...old });
      }
    }

    // 2. Authoritatively insert/heal every bar from the exchange backfill
    for (const c of cleanRecent) {
      map.set(c.time, { ...c });
    }

    // 3. Re-apply active in-flight live forming ticks at or after latestRecent.time
    for (const live of this.candles) {
      if (live.time < latestRecent.time) continue;
      if (
        Math.abs(live.close - latestRecent.close) > maxLiveBasisDiff ||
        live.high - live.low > maxLiveBarRange
      ) {
        continue;
      }
      const existing = map.get(live.time);
      if (existing) {
        existing.high = Math.max(existing.high, live.high);
        existing.low = Math.min(existing.low, live.low);
        if (live.volume > 0 || existing.volume === 0) {
          existing.close = live.close;
        }
        existing.volume = Math.max(existing.volume, live.volume);
      } else {
        map.set(live.time, { ...live });
      }
    }

    const merged = Array.from(map.values()).sort((a, b) => a.time - b.time);
    for (let i = 1; i < merged.length; i++) {
      const prev = merged[i - 1];
      const curr = merged[i];
      if (curr.time - prev.time === 60) {
        curr.open = prev.close;
        curr.high = Math.max(curr.high, curr.open, curr.close);
        curr.low = Math.min(curr.low, curr.open, curr.close);
      }
    }
    this.candles = merged.slice(-this.MAX_CANDLES);
    return this.candles;
  }

  public getCandles(): Candle[] {
    return this.candles;
  }

  public getCurrentCandle(): Candle | null {
    return this.candles.length > 0 ? this.candles[this.candles.length - 1] : null;
  }

  /**
   * Updates or opens a new 1-minute candle immediately on every raw tick (zero artificial filtering).
   * Anchors new sequential minute open to previous minute close and bridges any skipped minutes
   * so candles never leave holes even if the tab was unfocused or throttled.
   */
  public updateTick(
    timeMs: number,
    price: number,
    qty: number
  ): { candle: Candle; isNewBar: boolean; gapMissedMinutes: number } {
    const candleTimeSec = Math.floor(timeMs / 60000) * 60;
    const lastCandle = this.getCurrentCandle();
    const maxSanityGap = price < 10000 ? 8.0 : 500.0;

    if (!lastCandle || candleTimeSec > lastCandle.time) {
      const missedMinutes = lastCandle
        ? Math.max(0, Math.floor((candleTimeSec - lastCandle.time) / 60) - 1)
        : 0;
      const isContinuous =
        lastCandle !== null &&
        candleTimeSec - lastCandle.time <= 900 &&
        Math.abs(price - lastCandle.close) <= maxSanityGap;

      // Immediately bridge any intermediate skipped minutes so no blank hole ever appears
      // while authoritative Binance REST backfill fetches the official OHLCV in parallel
      if (lastCandle && missedMinutes > 0 && missedMinutes <= 15 && isContinuous) {
        const bridgePrice = lastCandle.close;
        for (let t = lastCandle.time + 60; t < candleTimeSec; t += 60) {
          this.candles.push({
            time: t,
            open: bridgePrice,
            high: bridgePrice,
            low: bridgePrice,
            close: bridgePrice,
            volume: 0,
          });
        }
      }

      const openPrice = isContinuous && lastCandle ? lastCandle.close : price;
      const newCandle: Candle = {
        time: candleTimeSec,
        open: openPrice,
        high: openPrice > price ? openPrice : price,
        low: openPrice < price ? openPrice : price,
        close: price,
        volume: qty,
      };

      this.candles.push(newCandle);

      while (this.candles.length > this.MAX_CANDLES) {
        this.candles.shift();
      }

      return { candle: newCandle, isNewBar: true, gapMissedMinutes: missedMinutes };
    }

    // Drop late out-of-order ticks belonging to an already-closed previous minute bar
    if (candleTimeSec < lastCandle.time) {
      return { candle: lastCandle, isNewBar: false, gapMissedMinutes: 0 };
    }

    // Guard against an unaligned fallback bar getting stretched by the first real exchange tick
    if (Math.abs(price - lastCandle.open) > maxSanityGap) {
      lastCandle.open = price;
      lastCandle.high = price;
      lastCandle.low = price;
      lastCandle.close = price;
      lastCandle.volume = qty;
      return { candle: lastCandle, isNewBar: false, gapMissedMinutes: 0 };
    }
    lastCandle.close = price;
    if (price > lastCandle.high) lastCandle.high = price;
    if (price < lastCandle.low) lastCandle.low = price;
    lastCandle.volume += qty;

    return { candle: lastCandle, isNewBar: false, gapMissedMinutes: 0 };
  }

  /**
   * Immediately rolls over to a new 1-minute bar at 00:00.000 exchange server time
   * even before the first trade of the new minute prints — filling any skipped minutes
   * continuously if the tab timer was background-throttled.
   */
  public ensureCurrentMinuteBar(exchangeNowMs: number): Candle | null {
    const lastCandle = this.getCurrentCandle();
    if (!lastCandle) return null;

    const candleTimeSec = Math.floor(exchangeNowMs / 60000) * 60;
    const elapsedSec = candleTimeSec - lastCandle.time;
    if (elapsedSec >= 60 && elapsedSec <= 900) {
      const price = lastCandle.close;
      let latestBar: Candle | null = null;
      for (let t = lastCandle.time + 60; t <= candleTimeSec; t += 60) {
        latestBar = {
          time: t,
          open: price,
          high: price,
          low: price,
          close: price,
          volume: 0,
        };
        this.candles.push(latestBar);
      }
      while (this.candles.length > this.MAX_CANDLES) {
        this.candles.shift();
      }
      return latestBar;
    }
    return null;
  }
}

export interface DeltaStats {
  net3sDelta: number;
  spot3sDelta: number;
  futures3sDelta: number;
  total3sVolume: number;
  buyAggressionPct: number;
  sellAggressionPct: number;
  net1sDelta: number;
  tps: number;
  whaleCvd10s: number;
  whaleCvd5s: number;
  total10sVolume: number;
  buy10sVolume: number;
  sell10sVolume: number;
  priceMove10s: number;
  wallEaterDirection: 'LONG' | 'SHORT' | 'NEUTRAL';
}

/**
 * Zero-Allocation TypedArray Circular Order-Flow CVD, Whale Print & Wall-Eater Tracker.
 * Computes 1s, 3s, 5s, and 10s rolling microstructure flow in a single reverse ring pass.
 */
export class RollingDeltaTracker {
  private readonly capacity: number = 16384;
  private times: Float64Array;
  private prices: Float64Array;
  private quoteQtys: Float64Array;
  private flags: Uint8Array; // bit 0: isBuy (1=buy, 0=sell), bit 1: isFutures (2=futures, 0=spot)
  private head: number = 0;
  private size: number = 0;

  constructor() {
    this.times = new Float64Array(this.capacity);
    this.prices = new Float64Array(this.capacity);
    this.quoteQtys = new Float64Array(this.capacity);
    this.flags = new Uint8Array(this.capacity);
  }

  public addTrade(
    time: number,
    price: number,
    qty: number,
    isBuyerMaker: boolean,
    source: 'spot' | 'futures' = 'spot'
  ): void {
    const idx = this.head;
    this.times[idx] = time;
    this.prices[idx] = price;
    this.quoteQtys[idx] = price * qty;
    this.flags[idx] = (!isBuyerMaker ? 1 : 0) | (source === 'futures' ? 2 : 0);
    this.head = (idx + 1) & (this.capacity - 1);
    if (this.size < this.capacity) {
      this.size++;
    }
  }

  public computeStats(now: number): DeltaStats {
    const cutoff10s = now - 10000;
    const cutoff5s = now - 5000;
    const cutoff3s = now - 3000;
    const cutoff1s = now - 1000;

    let buy3s = 0;
    let sell3s = 0;
    let spot3sDelta = 0;
    let futures3sDelta = 0;
    let buy1s = 0;
    let sell1s = 0;
    let tradesIn1s = 0;

    let buy10s = 0;
    let sell10s = 0;
    let whaleCvd10s = 0;
    let whaleCvd5s = 0;
    let latestPrice10s = 0;
    let latestTime10s = -1;
    let oldestPrice10s = 0;
    let oldestTime10s = Infinity;

    const sz = this.size;
    const hd = this.head;
    const mask = this.capacity - 1;
    const times = this.times;
    const prices = this.prices;
    const quoteQtys = this.quoteQtys;
    const flags = this.flags;

    for (let i = 0; i < sz; i++) {
      const idx = (hd - 1 - i) & mask;
      const t = times[idx];
      if (t < cutoff10s - 250) {
        break;
      }
      if (t < cutoff10s) {
        continue;
      }
      const q = quoteQtys[idx];
      const p = prices[idx];
      const f = flags[idx];
      const isBuy = (f & 1) !== 0;
      const isFutures = (f & 2) !== 0;
      const signedQty = isBuy ? q : -q;

      if (p > 0) {
        if (t > latestTime10s) {
          latestTime10s = t;
          latestPrice10s = p;
        }
        if (t <= oldestTime10s) {
          oldestTime10s = t;
          oldestPrice10s = p;
        }
      }

      if (isBuy) {
        buy10s += q;
      } else {
        sell10s += q;
      }

      if (q >= 5000) {
        whaleCvd10s += signedQty;
        if (t >= cutoff5s) {
          whaleCvd5s += signedQty;
        }
      }

      if (t >= cutoff3s) {
        if (isBuy) {
          buy3s += q;
        } else {
          sell3s += q;
        }

        if (isFutures) {
          futures3sDelta += signedQty;
        } else {
          spot3sDelta += signedQty;
        }

        if (t >= cutoff1s) {
          tradesIn1s++;
          if (isBuy) {
            buy1s += q;
          } else {
            sell1s += q;
          }
        }
      }
    }

    const net3sDelta = buy3s - sell3s;
    const total3sVolume = buy3s + sell3s;
    const buyAggressionPct = total3sVolume > 0 ? (buy3s / total3sVolume) * 100 : 50;
    const sellAggressionPct = 100 - buyAggressionPct;
    const net1sDelta = buy1s - sell1s;

    const total10sVolume = buy10s + sell10s;
    const priceMove10s =
      latestPrice10s > 0 && oldestPrice10s > 0
        ? Math.round((latestPrice10s - oldestPrice10s) * 1000) / 1000
        : 0;
    const buy10sShare = total10sVolume > 0 ? buy10s / total10sVolume : 0.5;
    const sell10sShare = total10sVolume > 0 ? sell10s / total10sVolume : 0.5;
    let wallEaterDirection: 'LONG' | 'SHORT' | 'NEUTRAL' = 'NEUTRAL';
    if (total10sVolume >= 100000 && Math.abs(priceMove10s) <= 0.2) {
      if (buy10sShare >= 0.68) {
        wallEaterDirection = 'LONG';
      } else if (sell10sShare >= 0.68) {
        wallEaterDirection = 'SHORT';
      }
    }

    return {
      net3sDelta,
      spot3sDelta,
      futures3sDelta,
      total3sVolume,
      buyAggressionPct,
      sellAggressionPct,
      net1sDelta,
      tps: tradesIn1s,
      whaleCvd10s: Math.round(whaleCvd10s * 100) / 100,
      whaleCvd5s: Math.round(whaleCvd5s * 100) / 100,
      total10sVolume: Math.round(total10sVolume * 100) / 100,
      buy10sVolume: Math.round(buy10s * 100) / 100,
      sell10sVolume: Math.round(sell10s * 100) / 100,
      priceMove10s,
      wallEaterDirection,
    };
  }

  public clear(): void {
    this.head = 0;
    this.size = 0;
  }
}

export interface MarketPreset {
  symbol: MarketSymbol;
  shortLabel: string;
  displayLabel: string;
  defaultGapThreshold: number;
  gapMin: number;
  gapMax: number;
  gapStep: number;
  defaultMin3sVolume: number;
  defaultDrillGap: number;
}

export function getMarketPreset(symbol: MarketSymbol): MarketPreset {
  if (symbol === 'XAUUSDT') {
    return {
      symbol: 'XAUUSDT',
      shortLabel: 'XAU/USDT',
      displayLabel: 'XAU/USDT',
      defaultGapThreshold: 0.8,
      gapMin: 0.3,
      gapMax: 15.0,
      gapStep: 0.1,
      defaultMin3sVolume: 25000,
      defaultDrillGap: 3.5,
    };
  }
  return {
    symbol: 'BTCUSDT',
    shortLabel: 'BTC/USDT',
    displayLabel: 'BTC/USDT',
    defaultGapThreshold: 25,
    gapMin: 10,
    gapMax: 100,
    gapStep: 5,
    defaultMin3sVolume: 100000,
    defaultDrillGap: 42,
  };
}

/**
 * Computes top-of-book bid/ask pressure for the 1-Minute Candle Close Sniper (:55 to :00)
 */
export function computeClosingPressure(book: BookTicker | null): {
  closingSide: 'bull' | 'bear' | 'neutral';
  bidImbalancePct: number;
} {
  if (!book || (book.bidQty <= 0 && book.askQty <= 0)) {
    return { closingSide: 'neutral', bidImbalancePct: 50 };
  }
  const total = book.bidQty + book.askQty;
  const bidImbalancePct = (book.bidQty / total) * 100;
  if (bidImbalancePct >= 58) {
    return { closingSide: 'bull', bidImbalancePct };
  }
  if (bidImbalancePct <= 42) {
    return { closingSide: 'bear', bidImbalancePct };
  }
  return { closingSide: 'neutral', bidImbalancePct };
}

/**
 * Zero-Allocation Kaufman Directional Efficiency Ratio (ER) & Whipsaw Tracker.
 * Distinguishes clean institutional breakouts (ER >= 0.55) from chaotic Gold chop (ER < 0.42, reversals >= 3).
 */
export class TickEfficiencyTracker {
  private readonly capacity: number = 2048;
  private times: Float64Array;
  private prices: Float64Array;
  private head: number = 0;
  private size: number = 0;

  constructor() {
    this.times = new Float64Array(this.capacity);
    this.prices = new Float64Array(this.capacity);
  }

  public push(timeMs: number, price: number): void {
    if (!Number.isFinite(price) || price <= 0) return;
    const idx = this.head;
    this.times[idx] = timeMs;
    this.prices[idx] = price;
    this.head = (idx + 1) & (this.capacity - 1);
    if (this.size < this.capacity) this.size++;
  }

  public compute(
    nowMs: number,
    windowMs: number = 2000
  ): {
    efficiencyRatio: number;
    netMove: number;
    pathLength: number;
    reversals: number;
    velocityUsdPerSec: number;
  } {
    if (this.size < 2) {
      return { efficiencyRatio: 1, netMove: 0, pathLength: 0, reversals: 0, velocityUsdPerSec: 0 };
    }
    const cutoff = nowMs - windowMs;
    const mask = this.capacity - 1;
    const hd = this.head;
    const sz = this.size;

    let firstPrice = 0;
    let lastPrice = 0;
    let prevPrice = 0;
    let pathLength = 0;
    let reversals = 0;
    let lastDir = 0;
    let count = 0;

    // Walk backwards to find window start, then accumulate
    let startBack = 0;
    for (let i = 0; i < sz; i++) {
      const idx = (hd - 1 - i) & mask;
      if (this.times[idx] < cutoff) break;
      startBack = i;
      count++;
    }

    if (count < 2) {
      return { efficiencyRatio: 1, netMove: 0, pathLength: 0, reversals: 0, velocityUsdPerSec: 0 };
    }

    for (let i = startBack; i >= 0; i--) {
      const idx = (hd - 1 - i) & mask;
      const p = this.prices[idx];
      if (i === startBack) {
        firstPrice = p;
        prevPrice = p;
      } else {
        const step = p - prevPrice;
        const absStep = Math.abs(step);
        if (absStep >= 0.01) {
          pathLength += absStep;
          const dir = step > 0 ? 1 : -1;
          if (lastDir !== 0 && dir !== lastDir && absStep >= 0.02) {
            reversals++;
          }
          lastDir = dir;
          prevPrice = p;
        }
      }
      lastPrice = p;
    }

    const netMove = lastPrice - firstPrice;
    const absNet = Math.abs(netMove);
    const efficiencyRatio = pathLength > 0.02 ? Math.min(1, absNet / pathLength) : 1;
    const velocityUsdPerSec = absNet / Math.max(0.25, windowMs / 1000);

    return {
      efficiencyRatio: Math.round(efficiencyRatio * 1000) / 1000,
      netMove: Math.round(netMove * 1000) / 1000,
      pathLength: Math.round(pathLength * 1000) / 1000,
      reversals,
      velocityUsdPerSec: Math.round(velocityUsdPerSec * 100) / 100,
    };
  }

  public clear(): void {
    this.head = 0;
    this.size = 0;
  }
}

const L5_EXP_WEIGHTS = [
  1.0,
  Math.exp(-0.55),
  Math.exp(-1.1),
  Math.exp(-1.65),
  Math.exp(-2.2),
];

/**
 * Zero-Allocation Harmonic 5-Level Cont-Kukanov-Stoikov Order Flow Imbalance (OFI),
 * MultiBook (0.30*L1 + 0.40*L5_exp + 0.30*L20_exp) & Spread Anomaly Tracker.
 */
export class OrderFlowImbalanceTracker {
  private readonly capacity: number = 2048;
  private times: Float64Array;
  private ofiVals: Float64Array;
  private head: number = 0;
  private size: number = 0;

  private prevBid: number = 0;
  private prevBidQty: number = 0;
  private prevAsk: number = 0;
  private prevAskQty: number = 0;
  private prevBids5: Float64Array = new Float64Array(10); // [p0,q0,p1,q1,...]
  private prevAsks5: Float64Array = new Float64Array(10);
  private prevBids5Len: number = 0;
  private prevAsks5Len: number = 0;
  private hasPrevL5: boolean = false;

  private latestBidQty: number = 0;
  private latestAskQty: number = 0;
  private latestBookTimeMs: number = 0;
  private latestL5Imb: number = 0;
  private latestL5TimeMs: number = 0;
  private latestL20Imb: number = 0;
  private latestL20TimeMs: number = 0;

  private currentSpread: number = 0.01;
  private emaSpread: number = 0.01;

  constructor() {
    this.times = new Float64Array(this.capacity);
    this.ofiVals = new Float64Array(this.capacity);
  }

  public updateBook(
    timeMs: number,
    bidPrice: number,
    bidQty: number,
    askPrice: number,
    askQty: number,
    bidDepth5: number = bidQty,
    askDepth5: number = askQty,
    bids5?: BookLevel[],
    asks5?: BookLevel[]
  ): void {
    if (bidPrice <= 0 || askPrice < bidPrice) return;
    const spread = askPrice - bidPrice;
    this.currentSpread = spread;
    if (this.emaSpread <= 0) this.emaSpread = Math.max(0.01, spread);
    else this.emaSpread = this.emaSpread * 0.96 + Math.max(0.01, spread) * 0.04;

    const hasLevels =
      bids5 !== undefined &&
      asks5 !== undefined &&
      bids5.length > 0 &&
      asks5.length > 0;

    this.latestBidQty = bidQty > 0 ? bidQty : hasLevels ? bids5[0][1] : 0;
    this.latestAskQty = askQty > 0 ? askQty : hasLevels ? asks5[0][1] : 0;
    this.latestBookTimeMs = timeMs;

    if (hasLevels) {
      const bLen = Math.min(5, bids5.length);
      const aLen = Math.min(5, asks5.length);

      let bw5 = 0;
      for (let k = 0; k < bLen; k++) {
        bw5 += bids5[k][1] * L5_EXP_WEIGHTS[k];
      }
      let aw5 = 0;
      for (let k = 0; k < aLen; k++) {
        aw5 += asks5[k][1] * L5_EXP_WEIGHTS[k];
      }
      this.latestL5Imb = bw5 + aw5 > 0 ? (bw5 - aw5) / (bw5 + aw5) : 0;
      this.latestL5TimeMs = timeMs;

      if (this.hasPrevL5) {
        const kMax = Math.min(5, this.prevBids5Len, bLen, this.prevAsks5Len, aLen);
        let harmonicOfi = 0;
        for (let k = 0; k < kMax; k++) {
          const w = 1 / (k + 1);
          const pb = this.prevBids5[k * 2];
          const pqb = this.prevBids5[k * 2 + 1];
          const cb = bids5[k][0];
          const cqb = bids5[k][1];

          const pa = this.prevAsks5[k * 2];
          const pqa = this.prevAsks5[k * 2 + 1];
          const ca = asks5[k][0];
          const cqa = asks5[k][1];

          const bidContrib = cb > pb ? cqb : cb === pb ? cqb - pqb : -pqb;
          const askContrib = ca < pa ? cqa : ca === pa ? cqa - pqa : -pqa;
          harmonicOfi += w * (bidContrib - askContrib);
        }

        const idx = this.head;
        this.times[idx] = timeMs;
        this.ofiVals[idx] = harmonicOfi;
        this.head = (idx + 1) & (this.capacity - 1);
        if (this.size < this.capacity) this.size++;
      }

      for (let k = 0; k < bLen; k++) {
        this.prevBids5[k * 2] = bids5[k][0];
        this.prevBids5[k * 2 + 1] = bids5[k][1];
      }
      for (let k = 0; k < aLen; k++) {
        this.prevAsks5[k * 2] = asks5[k][0];
        this.prevAsks5[k * 2 + 1] = asks5[k][1];
      }
      this.prevBids5Len = bLen;
      this.prevAsks5Len = aLen;
      this.hasPrevL5 = true;
    } else {
      // Backward-compatible L1 CKS fallback (no unadjusted depth5 sum bug)
      const d5Sum = bidDepth5 + askDepth5;
      this.latestL5Imb = d5Sum > 0 ? (bidDepth5 - askDepth5) / d5Sum : 0;
      this.latestL5TimeMs = timeMs;

      if (this.prevBid > 0 && this.prevAsk > 0) {
        let bidContrib = 0;
        if (bidPrice > this.prevBid) bidContrib = bidQty;
        else if (bidPrice === this.prevBid) bidContrib = bidQty - this.prevBidQty;
        else bidContrib = -this.prevBidQty;

        let askContrib = 0;
        if (askPrice < this.prevAsk) askContrib = askQty;
        else if (askPrice === this.prevAsk) askContrib = askQty - this.prevAskQty;
        else askContrib = -this.prevAskQty;

        const e = bidContrib - askContrib;

        const idx = this.head;
        this.times[idx] = timeMs;
        this.ofiVals[idx] = e;
        this.head = (idx + 1) & (this.capacity - 1);
        if (this.size < this.capacity) this.size++;
      }
    }

    this.prevBid = bidPrice;
    this.prevBidQty = bidQty;
    this.prevAsk = askPrice;
    this.prevAskQty = askQty;
  }

  public updateDepth20(l20Imb: number, timeMs: number): void {
    if (!Number.isFinite(l20Imb)) return;
    this.latestL20Imb = Math.max(-1, Math.min(1, l20Imb));
    this.latestL20TimeMs = timeMs;
  }

  public computeMultiBook(
    bidQty: number = this.latestBidQty,
    askQty: number = this.latestAskQty,
    nowMs?: number
  ): {
    multiBook: number;
    multiBookScore: number;
    l1Imb: number;
    l5Imb: number;
    l20Imb: number;
    hasL20: boolean;
  } {
    const l1Denom = bidQty + askQty;
    const l1Imb = l1Denom > 0 ? (bidQty - askQty) / l1Denom : 0;
    const refTime = nowMs !== undefined ? nowMs : Math.max(this.latestBookTimeMs, this.latestL20TimeMs);
    const hasL5 = this.latestL5TimeMs > 0 && refTime - this.latestL5TimeMs <= 2500;
    const hasL20 = this.latestL20TimeMs > 0 && refTime - this.latestL20TimeMs <= 2000;

    const w1 = 0.3;
    const w5 = hasL5 ? 0.4 : 0;
    const w20 = hasL20 ? 0.3 : 0;
    const wSum = w1 + w5 + w20;
    const l5Val = hasL5 ? this.latestL5Imb : 0;
    const l20Val = hasL20 ? this.latestL20Imb : 0;

    const rawMb = wSum > 0 ? (w1 * l1Imb + w5 * l5Val + w20 * l20Val) / wSum : 0;
    const multiBook = Math.max(-1, Math.min(1, Math.round(rawMb * 10000) / 10000));
    const multiBookScore = Math.max(-100, Math.min(100, Math.round(rawMb * 100)));

    return {
      multiBook,
      multiBookScore,
      l1Imb: Math.round(l1Imb * 10000) / 10000,
      l5Imb: Math.round(l5Val * 10000) / 10000,
      l20Imb: Math.round(l20Val * 10000) / 10000,
      hasL20,
    };
  }

  public computeOfi(
    nowMs: number,
    windowMs: number = 3000
  ): { ofiScore: number; spreadUsd: number; spreadRatio: number; l5Imb: number } {
    const cutoff = nowMs - windowMs;
    const mask = this.capacity - 1;
    const hd = this.head;
    let netOfi = 0;
    let absOfi = 0;

    for (let i = 0; i < this.size; i++) {
      const idx = (hd - 1 - i) & mask;
      if (this.times[idx] < cutoff) break;
      const v = this.ofiVals[idx];
      netOfi += v;
      absOfi += Math.abs(v);
    }

    const ofiScore = absOfi > 0.001 ? Math.round((netOfi / absOfi) * 100) : 0;
    const spreadRatio = this.emaSpread > 0 ? Math.round((this.currentSpread / this.emaSpread) * 100) / 100 : 1;
    return {
      ofiScore: Math.max(-100, Math.min(100, ofiScore)),
      spreadUsd: Math.round(this.currentSpread * 100) / 100,
      spreadRatio,
      l5Imb: Math.round(this.latestL5Imb * 10000) / 10000,
    };
  }

  public clear(): void {
    this.head = 0;
    this.size = 0;
    this.prevBid = 0;
    this.prevBidQty = 0;
    this.prevAsk = 0;
    this.prevAskQty = 0;
    this.prevBids5Len = 0;
    this.prevAsks5Len = 0;
    this.hasPrevL5 = false;
    this.latestBidQty = 0;
    this.latestAskQty = 0;
    this.latestBookTimeMs = 0;
    this.latestL5Imb = 0;
    this.latestL5TimeMs = 0;
    this.latestL20Imb = 0;
    this.latestL20TimeMs = 0;
    this.currentSpread = 0.01;
    this.emaSpread = 0.01;
  }
}

const PEER_LABELS: Record<GoldVenueId, string> = {
  binance: 'Binance XAUUSDT',
  bitget: 'Bitget XAUUSDT',
  gate: 'Gate.io XAU_USDT',
  bybit: 'Bybit XAUUSDT',
  hyperliquid: 'Hyperliquid GOLD',
};

const PEER_IDS: Exclude<GoldVenueId, 'binance'>[] = ['bitget', 'gate', 'bybit', 'hyperliquid'];

/**
 * Fixed-capacity zero-allocation ring buffer for O(1) 1-second message Hz counting.
 */
class FastRateRing {
  private buf: Float64Array;
  private mask: number;
  private head: number = 0;
  private size: number = 0;

  constructor(capacityPow2: number = 512) {
    this.buf = new Float64Array(capacityPow2);
    this.mask = capacityPow2 - 1;
  }

  public push(ts: number): void {
    this.buf[this.head] = ts;
    this.head = (this.head + 1) & this.mask;
    if (this.size <= this.mask) this.size++;
  }

  public countWithin(nowMs: number, windowMs: number = 1000): number {
    const cutoff = nowMs - windowMs;
    let count = 0;
    for (let i = 0; i < this.size; i++) {
      const idx = (this.head - 1 - i) & this.mask;
      if (this.buf[idx] < cutoff) break;
      count++;
    }
    return count;
  }

  public clear(): void {
    this.head = 0;
    this.size = 0;
  }
}

/**
 * Multi-Venue Gold Fair-Value & Anti-Fakeout Consensus Tracker.
 * Normalizes cross-venue basis (e.g. Hyperliquid USD vs USDT) via slow EMA and detects
 * single-venue stop-runs vs genuine multi-exchange institutional moves with zero O(N) shifts.
 */
export class CrossVenueConsensusTracker {
  private binanceMid: number = 0;
  private binanceBid: number = 0;
  private binanceAsk: number = 0;
  private binanceLastMs: number = 0;
  private binanceRate: FastRateRing = new FastRateRing(512);
  private freshMidsScratch: number[] = [];

  private peers: Record<
    Exclude<GoldVenueId, 'binance'>,
    {
      connected: boolean;
      bid: number;
      ask: number;
      mid: number;
      basisOffset: number;
      basisInit: boolean;
      lastUpdateMs: number;
      rate: FastRateRing;
      histTimes: Float64Array;
      histMids: Float64Array;
      histHead: number;
      histSize: number;
    }
  > = {
    bitget: { connected: false, bid: 0, ask: 0, mid: 0, basisOffset: 0, basisInit: false, lastUpdateMs: 0, rate: new FastRateRing(256), histTimes: new Float64Array(256), histMids: new Float64Array(256), histHead: 0, histSize: 0 },
    gate: { connected: false, bid: 0, ask: 0, mid: 0, basisOffset: 0, basisInit: false, lastUpdateMs: 0, rate: new FastRateRing(256), histTimes: new Float64Array(256), histMids: new Float64Array(256), histHead: 0, histSize: 0 },
    bybit: { connected: false, bid: 0, ask: 0, mid: 0, basisOffset: 0, basisInit: false, lastUpdateMs: 0, rate: new FastRateRing(256), histTimes: new Float64Array(256), histMids: new Float64Array(256), histHead: 0, histSize: 0 },
    hyperliquid: { connected: false, bid: 0, ask: 0, mid: 0, basisOffset: 0, basisInit: false, lastUpdateMs: 0, rate: new FastRateRing(256), histTimes: new Float64Array(256), histMids: new Float64Array(256), histHead: 0, histSize: 0 },
  };

  public setPeerConnected(id: Exclude<GoldVenueId, 'binance'>, connected: boolean): void {
    if (this.peers[id]) {
      this.peers[id].connected = connected;
    }
  }

  public updateBinance(mid: number, bid: number, ask: number, nowMs: number): void {
    if (mid <= 0) return;
    this.binanceMid = mid;
    this.binanceBid = bid > 0 ? bid : mid;
    this.binanceAsk = ask > 0 ? ask : mid;
    this.binanceLastMs = nowMs;
    this.binanceRate.push(nowMs);
  }

  public updatePeer(id: Exclude<GoldVenueId, 'binance'>, bid: number, ask: number, nowMs: number): void {
    const p = this.peers[id];
    if (!p || bid <= 0 || ask < bid) return;
    const mid = (bid + ask) * 0.5;
    p.connected = true;
    p.bid = bid;
    p.ask = ask;
    p.mid = mid;
    p.lastUpdateMs = nowMs;

    if (this.binanceMid > 0) {
      const rawBasis = this.binanceMid - mid;
      if (!p.basisInit) {
        p.basisOffset = rawBasis;
        p.basisInit = true;
      } else if (Math.abs(rawBasis - p.basisOffset) < 25) {
        p.basisOffset = p.basisOffset * 0.985 + rawBasis * 0.015;
      }
    }

    const normMid = mid + p.basisOffset;
    p.histTimes[p.histHead] = nowMs;
    p.histMids[p.histHead] = normMid;
    p.histHead = (p.histHead + 1) & 255;
    if (p.histSize < 256) p.histSize++;
    p.rate.push(nowMs);
  }

  public getConsensus(
    nowMs: number,
    binanceMoveUsd: number = 0,
    includeVenues: boolean = true
  ): CrossVenueConsensus {
    const venues: VenueQuote[] = includeVenues
      ? [
          {
            id: 'binance',
            label: PEER_LABELS.binance,
            connected: this.binanceLastMs > 0 && nowMs - this.binanceLastMs < 3500,
            bid: this.binanceBid,
            ask: this.binanceAsk,
            mid: this.binanceMid,
            normalizedMid: this.binanceMid,
            basisOffset: 0,
            deltaVsBinance: 0,
            hz: this.binanceRate.countWithin(nowMs, 1000),
            lastUpdateMs: this.binanceLastMs,
            isStale: this.binanceLastMs === 0 || nowMs - this.binanceLastMs > 3500,
          },
        ]
      : [];

    const freshMids = this.freshMidsScratch;
    freshMids.length = 0;
    if (this.binanceMid > 0) freshMids.push(this.binanceMid);

    let activePeerCount = 0;
    let confirmingLongCount = 0;
    let confirmingShortCount = 0;

    for (let pi = 0; pi < PEER_IDS.length; pi++) {
      const id = PEER_IDS[pi];
      const p = this.peers[id];
      const isStale = !p.connected || p.lastUpdateMs === 0 || nowMs - p.lastUpdateMs > 3500 || p.mid <= 0;
      const normMid = p.mid > 0 ? p.mid + p.basisOffset : 0;
      const deltaVsBinance =
        normMid > 0 && this.binanceMid > 0 ? Math.round((normMid - this.binanceMid) * 100) / 100 : 0;

      if (!isStale && normMid > 0) {
        activePeerCount++;
        freshMids.push(normMid);

        const target2s = nowMs - 2000;
        let oldNorm = normMid;
        for (let i = 0; i < p.histSize; i++) {
          const idx = (p.histHead - 1 - i) & 255;
          const t = p.histTimes[idx];
          if (t >= target2s) {
            oldNorm = p.histMids[idx];
          } else {
            break;
          }
        }
        const move2s = normMid - oldNorm;
        if (move2s >= 0.12 || deltaVsBinance >= 0.12) confirmingLongCount++;
        if (move2s <= -0.12 || deltaVsBinance <= -0.12) confirmingShortCount++;
      }

      if (includeVenues) {
        venues.push({
          id,
          label: PEER_LABELS[id],
          connected: p.connected,
          bid: p.bid,
          ask: p.ask,
          mid: p.mid,
          normalizedMid: Math.round(normMid * 100) / 100,
          basisOffset: Math.round(p.basisOffset * 100) / 100,
          deltaVsBinance,
          hz: p.rate.countWithin(nowMs, 1000),
          lastUpdateMs: p.lastUpdateMs,
          isStale,
        });
      }
    }

    // Insertion sort on <=5 elements (zero comparator overhead)
    for (let i = 1; i < freshMids.length; i++) {
      const key = freshMids[i];
      let j = i - 1;
      while (j >= 0 && freshMids[j] > key) {
        freshMids[j + 1] = freshMids[j];
        j--;
      }
      freshMids[j + 1] = key;
    }
    const fairValuePrice =
      freshMids.length > 0
        ? Math.round(freshMids[freshMids.length >> 1] * 100) / 100
        : this.binanceMid;
    const leadDeltaUsd =
      this.binanceMid > 0 && fairValuePrice > 0
        ? Math.round((fairValuePrice - this.binanceMid) * 100) / 100
        : 0;

    const direction: 'LONG' | 'SHORT' | 'NEUTRAL' =
      confirmingLongCount > confirmingShortCount && confirmingLongCount >= 1
        ? 'LONG'
        : confirmingShortCount > confirmingLongCount && confirmingShortCount >= 1
        ? 'SHORT'
        : 'NEUTRAL';

    const isSingleVenueDivergence =
      activePeerCount >= 2 &&
      ((binanceMoveUsd >= 0.35 && confirmingLongCount === 0) ||
        (binanceMoveUsd <= -0.35 && confirmingShortCount === 0));

    return {
      activePeerCount,
      totalPeerCount: PEER_IDS.length,
      confirmingLongCount,
      confirmingShortCount,
      fairValuePrice,
      leadDeltaUsd,
      direction,
      isSingleVenueDivergence,
      venues,
    };
  }

  public clear(): void {
    this.binanceMid = 0;
    this.binanceBid = 0;
    this.binanceAsk = 0;
    this.binanceLastMs = 0;
    this.binanceRate.clear();
    for (const id of PEER_IDS) {
      this.peers[id].bid = 0;
      this.peers[id].ask = 0;
      this.peers[id].mid = 0;
      this.peers[id].basisOffset = 0;
      this.peers[id].basisInit = false;
      this.peers[id].lastUpdateMs = 0;
      this.peers[id].rate.clear();
      this.peers[id].histHead = 0;
      this.peers[id].histSize = 0;
    }
  }
}

/**
 * Models Play.TradeRoyale.com's 1,000ms server batching + 200ms Socket.IO hop + 700ms cubic-ease-out
 * client animation (`Mt=700`) so traders see the exact unpriced edge on-screen.
 */
export class TradeRoyaleGhostTracker {
  private lastSampleBucketMs: number = 0;
  private animStartMs: number = 0;
  private animFromPrice: number = 0;
  private animToPrice: number = 0;
  private currentGhostPrice: number = 0;

  public update(
    nowMs: number,
    livePrice: number,
    ringBuffer: RingPriceBuffer,
    lagOverrideSec: number = 0
  ): { ghostPrice: number; edgeUsd: number } {
    if (livePrice <= 0) return { ghostPrice: 0, edgeUsd: 0 };

    if (lagOverrideSec > 0) {
      const delayed = ringBuffer.getPriceSecondsAgo(nowMs, lagOverrideSec) || livePrice;
      this.currentGhostPrice = delayed;
      return {
        ghostPrice: Number(delayed.toFixed(2)),
        edgeUsd: Number((livePrice - delayed).toFixed(2)),
      };
    }

    const bucketMs = Math.floor(nowMs / 1000) * 1000;
    if (bucketMs > this.lastSampleBucketMs) {
      this.lastSampleBucketMs = bucketMs;
      // TradeRoyale receives the 1s-batched server tick ~200ms late, then eases over 700ms
      const sampled1200msAgo = ringBuffer.getPriceSecondsAgo(nowMs, 1.2) || livePrice;
      this.animFromPrice = this.currentGhostPrice > 0 ? this.currentGhostPrice : sampled1200msAgo;
      this.animToPrice = sampled1200msAgo;
      this.animStartMs = nowMs;
    }

    const elapsed = Math.max(0, nowMs - this.animStartMs);
    const t = Math.min(1, elapsed / 700);
    const eased = 1 - Math.pow(1 - t, 3);
    const ghost =
      this.animFromPrice > 0
        ? this.animFromPrice + (this.animToPrice - this.animFromPrice) * eased
        : livePrice;
    this.currentGhostPrice = ghost;

    return {
      ghostPrice: Math.round(ghost * 100) / 100,
      edgeUsd: Math.round((livePrice - ghost) * 100) / 100,
    };
  }

  public reset(): void {
    this.lastSampleBucketMs = 0;
    this.animStartMs = 0;
    this.animFromPrice = 0;
    this.animToPrice = 0;
    this.currentGhostPrice = 0;
  }
}

/**
 * Zero-Allocation 1Hz Perp-vs-Index Basis Z-Score Tracker over a rolling 30-minute ring (1,800 samples).
 * Uses shifted-anchor O(1) running sum & sum-of-squares for numerical stability.
 */
export class IndexBasisTracker {
  private readonly capacity: number = 1800;
  private samples: Float64Array;
  private head: number = 0;
  private count: number = 0;
  private anchor: number = 0;
  private sum: number = 0;
  private sumSq: number = 0;
  private lastSampleSec: number = -1;
  private latestIndexPrice: number = 0;
  private latestMarkPrice: number = 0;
  private latestBasisUsd: number = 0;
  private latestTimeMs: number = 0;

  constructor() {
    this.samples = new Float64Array(this.capacity);
  }

  public update(
    perpMid: number,
    indexPrice: number,
    timeMs: number,
    markPrice?: number
  ): { indexPrice: number; basisUsd: number; basisZ30m: number; sampleCount: number } {
    if (!Number.isFinite(perpMid) || !Number.isFinite(indexPrice) || perpMid <= 0 || indexPrice <= 0) {
      const s = this.getState();
      return {
        indexPrice: s.indexPrice,
        basisUsd: s.basisUsd,
        basisZ30m: s.basisZ30m,
        sampleCount: s.sampleCount,
      };
    }

    const basis = perpMid - indexPrice;
    this.latestIndexPrice = indexPrice;
    if (markPrice && Number.isFinite(markPrice) && markPrice > 0) {
      this.latestMarkPrice = markPrice;
    }
    this.latestBasisUsd = basis;
    this.latestTimeMs = timeMs;

    const sec = Math.floor(timeMs / 1000);
    if (this.count === 0) {
      this.anchor = basis;
      this.samples[0] = 0;
      this.head = 1;
      this.count = 1;
      this.sum = 0;
      this.sumSq = 0;
      this.lastSampleSec = sec;
    } else if (sec === this.lastSampleSec) {
      const lastIdx = (this.head - 1 + this.capacity) % this.capacity;
      const oldX = this.samples[lastIdx];
      const newX = basis - this.anchor;
      this.sum += newX - oldX;
      this.sumSq += newX * newX - oldX * oldX;
      this.samples[lastIdx] = newX;
    } else if (sec > this.lastSampleSec) {
      const newX = basis - this.anchor;
      if (this.count === this.capacity) {
        const evicted = this.samples[this.head];
        this.sum -= evicted;
        this.sumSq -= evicted * evicted;
      } else {
        this.count++;
      }
      this.samples[this.head] = newX;
      this.sum += newX;
      this.sumSq += newX * newX;
      this.head = (this.head + 1) % this.capacity;
      this.lastSampleSec = sec;
    }

    const s = this.getState();
    return {
      indexPrice: s.indexPrice,
      basisUsd: s.basisUsd,
      basisZ30m: s.basisZ30m,
      sampleCount: s.sampleCount,
    };
  }

  public getState(): {
    indexPrice: number;
    markPrice: number;
    basisUsd: number;
    basisZ30m: number;
    meanBasis: number;
    stdBasis: number;
    sampleCount: number;
    lastUpdateMs: number;
  } {
    const meanX = this.count > 0 ? this.sum / this.count : 0;
    const variance = this.count > 1 ? Math.max(0, this.sumSq / this.count - meanX * meanX) : 0;
    const std = Math.sqrt(variance);
    let z = 0;
    if (this.count >= 30 && std >= 0.01) {
      const rawZ = (this.latestBasisUsd - this.anchor - meanX) / std;
      z = Math.max(-10, Math.min(10, Math.round(rawZ * 100) / 100));
    }

    return {
      indexPrice: Math.round(this.latestIndexPrice * 100) / 100,
      markPrice: Math.round(this.latestMarkPrice * 100) / 100,
      basisUsd: Math.round(this.latestBasisUsd * 1000) / 1000,
      basisZ30m: z,
      meanBasis: Math.round((this.anchor + meanX) * 1000) / 1000,
      stdBasis: Math.round(std * 1000) / 1000,
      sampleCount: this.count,
      lastUpdateMs: this.latestTimeMs,
    };
  }

  public clear(): void {
    this.head = 0;
    this.count = 0;
    this.anchor = 0;
    this.sum = 0;
    this.sumSq = 0;
    this.lastSampleSec = -1;
    this.latestIndexPrice = 0;
    this.latestMarkPrice = 0;
    this.latestBasisUsd = 0;
    this.latestTimeMs = 0;
  }
}

/**
 * Zero-Allocation Real-Time 5-Minute High/Low Sweep & Rejection Detector.
 * Tracks rolling 5m High/Low excluding the current forming 10s window, emitting 5m_SWEEP_REJECT
 * whenever price sweeps >= $0.05 beyond 5m H/L and snaps back >= $0.15 inside.
 */
export class Rolling5mSweepTracker {
  private readonly capacity: number = 512; // power of 2, > 310s
  private secTimes: Float64Array;
  private secHighs: Float64Array;
  private secLows: Float64Array;
  private head: number = 0;
  private size: number = 0;
  private lastSec: number = -1;
  private latestPrice: number = 0;
  private latestSweep: ActiveSweep5m | null = null;

  constructor() {
    this.secTimes = new Float64Array(this.capacity);
    this.secHighs = new Float64Array(this.capacity);
    this.secLows = new Float64Array(this.capacity);
  }

  public seedFromCandles(candles: Candle[]): void {
    if (!Array.isArray(candles) || candles.length === 0) return;
    const recent = candles.slice(-6);
    for (let i = 0; i < recent.length; i++) {
      const c = recent[i];
      if (!c || c.high <= 0 || c.low <= 0) continue;
      // Place bar high/low at bar start so prior 5m range is immediately warmed up
      const sec = Math.floor(c.time);
      if (sec <= this.lastSec) continue;
      const idx = this.head;
      this.secTimes[idx] = sec;
      this.secHighs[idx] = c.high;
      this.secLows[idx] = c.low;
      this.head = (idx + 1) & (this.capacity - 1);
      if (this.size < this.capacity) this.size++;
      this.lastSec = sec;
      this.latestPrice = c.close;
    }
  }

  public update(timeMs: number, price: number): ActiveSweep5m | null {
    if (!Number.isFinite(price) || price <= 0) return this.latestSweep;
    this.latestPrice = price;
    const sec = Math.floor(timeMs / 1000);
    const mask = this.capacity - 1;

    if (this.size > 0 && sec === this.lastSec) {
      const lastIdx = (this.head - 1) & mask;
      if (price > this.secHighs[lastIdx]) this.secHighs[lastIdx] = price;
      if (price < this.secLows[lastIdx]) this.secLows[lastIdx] = price;
    } else if (sec > this.lastSec) {
      const idx = this.head;
      this.secTimes[idx] = sec;
      this.secHighs[idx] = price;
      this.secLows[idx] = price;
      this.head = (idx + 1) & mask;
      if (this.size < this.capacity) this.size++;
      this.lastSec = sec;
    }

    const levels = this.getLevels(timeMs);
    this.latestSweep = levels.activeSweep;
    return this.latestSweep;
  }

  public getLevels(nowMs: number): {
    high5m: number;
    low5m: number;
    recentHigh: number;
    recentLow: number;
    activeSweep: ActiveSweep5m | null;
  } {
    const sec = Math.floor(nowMs / 1000);
    const formingCutoff = sec - 10; // [sec - 9, sec] is forming 10s window
    const fiveMinCutoff = sec - 300; // [sec - 300, sec - 10] is prior 5m reference window
    const mask = this.capacity - 1;
    const hd = this.head;

    let priorHigh = -Infinity;
    let priorLow = Infinity;
    let recentHigh = -Infinity;
    let recentLow = Infinity;

    for (let i = 0; i < this.size; i++) {
      const idx = (hd - 1 - i) & mask;
      const t = this.secTimes[idx];
      if (t < fiveMinCutoff) break;
      const h = this.secHighs[idx];
      const l = this.secLows[idx];
      if (t > formingCutoff) {
        if (h > recentHigh) recentHigh = h;
        if (l < recentLow) recentLow = l;
      } else {
        if (h > priorHigh) priorHigh = h;
        if (l < priorLow) priorLow = l;
      }
    }

    let activeSweep: ActiveSweep5m | null = null;
    const price = this.latestPrice;

    if (
      price > 0 &&
      priorHigh > -Infinity &&
      priorLow < Infinity &&
      recentHigh > -Infinity &&
      recentLow < Infinity
    ) {
      const bearRej = recentHigh - price;
      const bullRej = price - recentLow;
      const bearSweep =
        recentHigh - priorHigh >= 0.05 - 1e-6 &&
        bearRej >= 0.15 - 1e-6 &&
        price <= priorHigh + 0.1 + 1e-6;
      const bullSweep =
        priorLow - recentLow >= 0.05 - 1e-6 &&
        bullRej >= 0.15 - 1e-6 &&
        price >= priorLow - 0.1 - 1e-6;

      if (bearSweep && (!bullSweep || bearRej >= bullRej)) {
        activeSweep = {
          direction: 'SHORT',
          sweptLevel: Math.round(priorHigh * 100) / 100,
          rejectionUsd: Math.round(bearRej * 100) / 100,
        };
      } else if (bullSweep) {
        activeSweep = {
          direction: 'LONG',
          sweptLevel: Math.round(priorLow * 100) / 100,
          rejectionUsd: Math.round(bullRej * 100) / 100,
        };
      }
    }

    return {
      high5m: priorHigh > -Infinity ? Math.round(priorHigh * 100) / 100 : 0,
      low5m: priorLow < Infinity ? Math.round(priorLow * 100) / 100 : 0,
      recentHigh: recentHigh > -Infinity ? Math.round(recentHigh * 100) / 100 : 0,
      recentLow: recentLow < Infinity ? Math.round(recentLow * 100) / 100 : 0,
      activeSweep,
    };
  }

  public clear(): void {
    this.head = 0;
    this.size = 0;
    this.lastSec = -1;
    this.latestPrice = 0;
    this.latestSweep = null;
  }
}

const UPSTREAM_LEADER_PRIORITY: UpstreamLeadVenue[] = ['swissquote', 'extended', 'lighter'];
const UPSTREAM_BASE_CONFIDENCE: Record<UpstreamLeadVenue, number> = {
  swissquote: 78,
  extended: 76,
  lighter: 64,
};

/**
 * Zero-Allocation Upstream Gold Leader Tracker.
 * Tracks basis-normalized EMA mids for empirically verified upstream & burst leaders
 * (Swissquote FX, Extended XAU-USD, Lighter XAU) vs Binance XAUUSDT.
 * Fires whenever an active leader jumps >= $0.10 in 500ms AND diverges >= $0.08 ahead of Binance.
 */
export class UpstreamLeadTracker {
  private binanceMid: number = 0;
  private binanceLastMs: number = 0;

  private leaders: Record<
    UpstreamLeadVenue,
    {
      bid: number;
      ask: number;
      mid: number;
      basisOffset: number;
      basisInit: boolean;
      lastUpdateMs: number;
      histTimes: Float64Array;
      histMids: Float64Array;
      histHead: number;
      histSize: number;
    }
  >;

  constructor() {
    const makeLeader = () => ({
      bid: 0,
      ask: 0,
      mid: 0,
      basisOffset: 0,
      basisInit: false,
      lastUpdateMs: 0,
      histTimes: new Float64Array(64),
      histMids: new Float64Array(64),
      histHead: 0,
      histSize: 0,
    });
    this.leaders = {
      swissquote: makeLeader(),
      extended: makeLeader(),
      lighter: makeLeader(),
    };
  }

  public updateBinance(mid: number, nowMs: number): void {
    if (!Number.isFinite(mid) || mid <= 0) return;
    this.binanceMid = mid;
    this.binanceLastMs = nowMs;
  }

  public updateLeader(venue: UpstreamLeadVenue, bid: number, ask: number, nowMs: number): void {
    const l = this.leaders[venue];
    if (!l || bid <= 0 || ask < bid) return;
    const mid = (bid + ask) * 0.5;

    if (this.binanceMid > 0) {
      const rawBasis = this.binanceMid - mid;
      if (!l.basisInit) {
        l.basisOffset = rawBasis;
        l.basisInit = true;
      } else {
        const diff = Math.abs(rawBasis - l.basisOffset);
        if (diff < 0.08) {
          l.basisOffset = l.basisOffset * 0.985 + rawBasis * 0.015;
        } else if (diff < 25) {
          // Ultra-slow adaptation during active divergence so jump/lead is not absorbed
          l.basisOffset = l.basisOffset * 0.998 + rawBasis * 0.002;
        }
      }
    }

    l.bid = bid;
    l.ask = ask;
    l.mid = mid;
    l.lastUpdateMs = nowMs;

    if (l.basisInit) {
      const normMid = mid + l.basisOffset;
      const idx = l.histHead;
      l.histTimes[idx] = nowMs;
      l.histMids[idx] = normMid;
      l.histHead = (idx + 1) & 63;
      if (l.histSize < 64) l.histSize++;
    }
  }

  public evaluate(nowMs: number): UpstreamLeadSignal {
    if (this.binanceMid <= 0) {
      return { direction: 'NEUTRAL', venue: '', jumpUsd: 0, divUsd: 0, projectedPrice: 0, confidence: 0 };
    }

    let best: UpstreamLeadSignal | null = null;
    let agreeLong = 0;
    let agreeShort = 0;

    // First pass: count multi-leader alignment
    for (let vi = 0; vi < UPSTREAM_LEADER_PRIORITY.length; vi++) {
      const venue = UPSTREAM_LEADER_PRIORITY[vi];
      const l = this.leaders[venue];
      if (!l.basisInit || l.lastUpdateMs === 0 || nowMs - l.lastUpdateMs > 2500 || l.mid <= 0) continue;
      const div = l.mid + l.basisOffset - this.binanceMid;
      if (div >= 0.06) agreeLong++;
      else if (div <= -0.06) agreeShort++;
    }

    // Second pass: evaluate each leader in empirical priority order
    for (let vi = 0; vi < UPSTREAM_LEADER_PRIORITY.length; vi++) {
      const venue = UPSTREAM_LEADER_PRIORITY[vi];
      const l = this.leaders[venue];
      if (!l.basisInit || l.lastUpdateMs === 0 || nowMs - l.lastUpdateMs > 2500 || l.mid <= 0) continue;
      if (l.histSize < 2) continue;

      const curNorm = l.mid + l.basisOffset;
      const divUsd = curNorm - this.binanceMid;
      if (Math.abs(divUsd) < 0.08 - 1e-6) continue;

      // Step-function price active at (nowMs - 500ms) so sparse 1-2Hz feeds (Extended) capture exact 500ms jumps
      const target500 = nowMs - 500;
      const maxBaselineAge = nowMs - 3000;
      let baselineNorm = curNorm;
      let foundBaseline = false;

      for (let i = 0; i < l.histSize; i++) {
        const idx = (l.histHead - 1 - i) & 63;
        const t = l.histTimes[idx];
        const m = l.histMids[idx];
        if (t >= target500) {
          baselineNorm = m;
          foundBaseline = true;
        } else {
          if (t >= maxBaselineAge) {
            baselineNorm = m;
            foundBaseline = true;
          }
          break;
        }
      }

      if (!foundBaseline) continue;
      const jumpUsd = curNorm - baselineNorm;
      if (Math.abs(jumpUsd) < 0.1 - 1e-6 || Math.sign(jumpUsd) !== Math.sign(divUsd)) continue;

      const direction: 'LONG' | 'SHORT' = divUsd > 0 ? 'LONG' : 'SHORT';
      const multiBonus = (direction === 'LONG' ? agreeLong : agreeShort) >= 2 ? 8 : 0;
      const magBonus = Math.min(
        20,
        Math.round((Math.abs(divUsd) - 0.08) * 100 + (Math.abs(jumpUsd) - 0.1) * 50)
      );
      const confidence = Math.min(99, UPSTREAM_BASE_CONFIDENCE[venue] + magBonus + multiBonus);

      const candidate: UpstreamLeadSignal = {
        direction,
        venue,
        jumpUsd: Math.round(jumpUsd * 1000) / 1000,
        divUsd: Math.round(divUsd * 1000) / 1000,
        projectedPrice: Math.round(curNorm * 100) / 100,
        confidence,
      };

      if (!best || candidate.confidence > best.confidence) {
        best = candidate;
      }
    }

    return (
      best ?? {
        direction: 'NEUTRAL',
        venue: '',
        jumpUsd: 0,
        divUsd: 0,
        projectedPrice: 0,
        confidence: 0,
      }
    );
  }

  public getBinanceLastMs(): number {
    return this.binanceLastMs;
  }

  public clear(): void {
    this.binanceMid = 0;
    this.binanceLastMs = 0;
    for (let vi = 0; vi < UPSTREAM_LEADER_PRIORITY.length; vi++) {
      const l = this.leaders[UPSTREAM_LEADER_PRIORITY[vi]];
      l.bid = 0;
      l.ask = 0;
      l.mid = 0;
      l.basisOffset = 0;
      l.basisInit = false;
      l.lastUpdateMs = 0;
      l.histHead = 0;
      l.histSize = 0;
    }
  }
}

/**
 * Predictive Pre-Move Lead Vector:
 * Driven by MultiBook (L1+L5+L20) pressure + 3.0s harmonic CKS OFI + L1 bid imbalance.
 * Removed inverted peerFair-binance trigger (which lost OOS because Binance leads crypto peers);
 * activePeerCount / fairValueLeadUsd is retained strictly as an extreme divergence sanity guard.
 */
export function computePreMoveLead(
  ofiScore: number,
  fairValueLeadUsd: number,
  bidImbalancePct: number,
  activePeerCount: number,
  multiBookScore?: number
): { direction: 'LONG' | 'SHORT' | 'NEUTRAL'; strength: number; reason: string } {
  const hasMb = typeof multiBookScore === 'number' && Number.isFinite(multiBookScore);
  const effectiveMb = hasMb ? multiBookScore : Math.round((bidImbalancePct - 50) * 2);

  // Sanity guard: if >=2 active peers show Binance is already an extreme $1.50+ single-venue outlier, suppress chasing
  const extremeLongOutlier = activePeerCount >= 2 && fairValueLeadUsd <= -1.5;
  const extremeShortOutlier = activePeerCount >= 2 && fairValueLeadUsd >= 1.5;

  const mbBull = hasMb && effectiveMb >= 45 && ofiScore >= 38 && bidImbalancePct >= 55;
  const mbBear = hasMb && effectiveMb <= -45 && ofiScore <= -38 && bidImbalancePct <= 45;
  const ofiBull = ofiScore >= 55 && bidImbalancePct >= 62 && (!hasMb || effectiveMb >= 25);
  const ofiBear = ofiScore <= -55 && bidImbalancePct <= 38 && (!hasMb || effectiveMb <= -25);

  if ((mbBull || ofiBull) && !extremeLongOutlier) {
    const strength = Math.min(
      99,
      Math.round(
        Math.max(0, ofiScore) * 0.5 +
          Math.max(0, effectiveMb) * 0.45 +
          Math.max(0, bidImbalancePct - 50) * 0.3
      )
    );
    return {
      direction: 'LONG',
      strength,
      reason: mbBull ? 'MULTIBOOK + CKS OFI' : 'L5 BOOK SWEEP',
    };
  }

  if ((mbBear || ofiBear) && !extremeShortOutlier) {
    const strength = Math.min(
      99,
      Math.round(
        Math.max(0, -ofiScore) * 0.5 +
          Math.max(0, -effectiveMb) * 0.45 +
          Math.max(0, 50 - bidImbalancePct) * 0.3
      )
    );
    return {
      direction: 'SHORT',
      strength,
      reason: mbBear ? 'MULTIBOOK + CKS OFI' : 'L5 BOOK SWEEP',
    };
  }

  return { direction: 'NEUTRAL', strength: 0, reason: '' };
}

/**
 * 2-Frame Confirmation Guard for Extreme Single-Frame Price Glitches.
 * Normal moves (<= $4.50 Gold / <= $250 BTC) pass at 0ms with zero delay.
 * Extreme single-frame spikes (> $4.50 Gold) require a confirming 2nd tick within 300ms
 * so phantom exchange/network glitches never corrupt candles or trigger false signals.
 */
export class ExtremeTickGlitchGuard {
  private pendingPrice: number = 0;
  private pendingTimeMs: number = 0;

  public check(price: number, lastKnownPrice: number, nowMs: number, isGold: boolean, elapsedMs: number = 0): boolean {
    if (lastKnownPrice <= 0 || elapsedMs > 400) {
      this.pendingPrice = 0;
      return true;
    }
    const diff = price - lastKnownPrice;
    const absDiff = Math.abs(diff);
    const threshold = isGold ? 4.5 : 250;
    if (absDiff <= threshold) {
      this.pendingPrice = 0;
      return true;
    }

    const confirmTol = isGold ? 1.5 : 80;
    if (
      this.pendingPrice > 0 &&
      nowMs - this.pendingTimeMs <= 300 &&
      Math.sign(this.pendingPrice - lastKnownPrice) === Math.sign(diff) &&
      Math.abs(price - this.pendingPrice) <= confirmTol
    ) {
      this.pendingPrice = 0;
      return true;
    }

    this.pendingPrice = price;
    this.pendingTimeMs = nowMs;
    return false;
  }

  public reset(): void {
    this.pendingPrice = 0;
    this.pendingTimeMs = 0;
  }
}

/**
 * Early Warning Signal Evaluator powered by Wasm gap computation,
 * 3-Regime Gold Alpha Engine + Upstream Lead + 120s Active Trade Exit Coach.
 */
export class SignalEvaluator {
  private activeImpulse: {
    type: 'LONG' | 'SHORT';
    triggerPrice: number;
    extremePrice: number;
    triggerTime: number;
  } | null = null;

  private activeTrade: {
    direction: 'LONG' | 'SHORT';
    regime: AlphaRegime;
    entryPrice: number;
    peakPrice: number;
    entryTimeMs: number;
    isScalp: boolean;
  } | null = null;

  private drillSignal: {
    type: 'LONG' | 'SHORT' | 'TAKE_PROFIT';
    until: number;
    gap: number;
    regime?: AlphaRegime;
    exitReason?: string;
    activeTradeCoach?: ActiveTradeCoach;
  } | null = null;

  public reset(): void {
    this.activeImpulse = null;
    this.activeTrade = null;
    this.drillSignal = null;
  }

  public getActiveTradeCoach(now: number, currentPrice: number): ActiveTradeCoach | null {
    if (!this.activeTrade) return null;
    const ageMs = Math.max(0, now - this.activeTrade.entryTimeMs);
    if (ageMs >= 120_000) return null;
    const dir = this.activeTrade.direction === 'LONG' ? 1 : -1;
    const peakPrice =
      dir === 1
        ? Math.max(this.activeTrade.peakPrice, currentPrice)
        : Math.min(this.activeTrade.peakPrice, currentPrice);
    const pnlUsd = Math.round((currentPrice - this.activeTrade.entryPrice) * dir * 100) / 100;
    return {
      direction: this.activeTrade.direction,
      regime: this.activeTrade.regime,
      entryPrice: this.activeTrade.entryPrice,
      peakPrice,
      pnlUsd,
      shouldExit: false,
      ageSec: Math.round((ageMs / 1000) * 10) / 10,
    };
  }

  public forceDrillSignal(
    type: 'LONG' | 'SHORT' | 'TAKE_PROFIT',
    now: number,
    gapAmount: number = 42
  ): void {
    this.activeImpulse = null;
    this.activeTrade = null;
    this.drillSignal = {
      type,
      until: now + 2600,
      gap: type === 'SHORT' ? -Math.abs(gapAmount) : Math.abs(gapAmount),
    };
  }

  public evaluate(
    now: number,
    currentPrice: number,
    delayedPrice: number,
    gapThreshold: number,
    min3sVolume: number,
    stats: {
      net3sDelta: number;
      spot3sDelta?: number;
      futures3sDelta?: number;
      total3sVolume: number;
      buyAggressionPct: number;
      sellAggressionPct: number;
      net1sDelta: number;
      whaleCvd10s?: number;
      whaleCvd5s?: number;
      total10sVolume?: number;
      buy10sVolume?: number;
      sell10sVolume?: number;
      priceMove10s?: number;
      wallEaterDirection?: 'LONG' | 'SHORT' | 'NEUTRAL';
    },
    suppressWarnings: boolean = false,
    goldMicro?: GoldMicrostructureState & {
      antiFakeoutShield?: boolean;
      adaptiveAtrThreshold?: boolean;
    }
  ): SignalState {
    const unpricedGap = wasmComputeGap(currentPrice, delayedPrice);
    const useGoldShield = !suppressWarnings && Boolean(goldMicro?.antiFakeoutShield);
    const effectiveGapThreshold =
      useGoldShield && goldMicro?.adaptiveAtrThreshold && goldMicro.effectiveThreshold > 0
        ? goldMicro.effectiveThreshold
        : gapThreshold;
    const isFakeoutRisk = suppressWarnings ? false : stats.total3sVolume < min3sVolume;
    const spot3sDelta = stats.spot3sDelta ?? stats.net3sDelta;
    const futures3sDelta = stats.futures3sDelta ?? 0;

    if (this.drillSignal && now < this.drillSignal.until) {
      const drillGap = this.drillSignal.gap;
      if (this.drillSignal.type === 'TAKE_PROFIT') {
        return {
          type: 'TAKE_PROFIT',
          unpricedGap,
          currentPrice,
          delayedPrice,
          net3sDelta: stats.net3sDelta,
          spot3sDelta,
          futures3sDelta,
          buyAggressionPct: stats.buyAggressionPct,
          sellAggressionPct: stats.sellAggressionPct,
          isFakeoutRisk: false,
          regime: this.drillSignal.regime,
          exitReason: this.drillSignal.exitReason,
          activeTradeCoach: this.drillSignal.activeTradeCoach,
          message: this.drillSignal.exitReason
            ? `${this.drillSignal.regime === 'BOOK_FLIP_EXIT' ? 'BOOK FLIP EXIT' : 'TRAIL EXIT'} — ${this.drillSignal.exitReason}`
            : 'MOMENTUM DYING — TAKE PROFIT / EXIT NOW',
          timestamp: now,
        };
      }
      const isLongDrill = this.drillSignal.type === 'LONG';
      return {
        type: isLongDrill ? 'LONG' : 'SHORT',
        unpricedGap: isLongDrill
          ? Math.max(unpricedGap, drillGap)
          : Math.min(unpricedGap, drillGap),
        currentPrice,
        delayedPrice,
        net3sDelta: stats.net3sDelta,
        spot3sDelta,
        futures3sDelta,
        buyAggressionPct: stats.buyAggressionPct,
        sellAggressionPct: stats.sellAggressionPct,
        isFakeoutRisk: false,
        message: isLongDrill
          ? `+$${Math.max(unpricedGap, drillGap).toFixed(2)} UNPRICED GAP — CLICK LONG NOW`
          : `-$${Math.abs(Math.min(unpricedGap, drillGap)).toFixed(2)} UNPRICED GAP — CLICK SHORT NOW`,
        timestamp: now,
      };
    }

    // -------------------------------------------------------------------------
    // GOLD 120s ACTIVE TRADE EXIT COACH (Book-Flip Exit, Profit Trail, Whale Flip)
    // -------------------------------------------------------------------------
    let liveCoach: ActiveTradeCoach | null = null;
    if (goldMicro && this.activeTrade) {
      const ageMs = Math.max(0, now - this.activeTrade.entryTimeMs);
      if (ageMs >= 120_000) {
        this.activeTrade = null;
      } else {
        const dir = this.activeTrade.direction === 'LONG' ? 1 : -1;
        if (dir === 1) {
          this.activeTrade.peakPrice = Math.max(this.activeTrade.peakPrice, currentPrice);
        } else {
          this.activeTrade.peakPrice = Math.min(this.activeTrade.peakPrice, currentPrice);
        }
        const pnlUsd = Math.round((currentPrice - this.activeTrade.entryPrice) * dir * 100) / 100;
        const peakGainUsd = (this.activeTrade.peakPrice - this.activeTrade.entryPrice) * dir;
        const pullbackUsd = (this.activeTrade.peakPrice - currentPrice) * dir;
        const ageSec = Math.round((ageMs / 1000) * 10) / 10;

        const mbNorm = (goldMicro.multiBookScore ?? 0) / 100;
        const ofiNorm = (goldMicro.ofiCks3s ?? goldMicro.ofiScore ?? 0) / 100;
        const whale5s = goldMicro.whaleCvd5s ?? stats.whaleCvd5s ?? 0;

        let exitRegime: AlphaRegime | null = null;
        let exitReason: string | undefined;

        // Exit 1: Book-Flip Exit (MB*dir <= -0.20 & OFI5_3s*dir <= -0.15 after 1.5s)
        if (
          ageMs >= 1500 &&
          goldMicro.multiBookScore !== undefined &&
          mbNorm * dir <= -0.2 + 1e-6 &&
          ofiNorm * dir <= -0.15 + 1e-6
        ) {
          exitRegime = 'BOOK_FLIP_EXIT';
          exitReason = `BOOK FLIP (MB ${goldMicro.multiBookScore}, OFI ${Math.round(ofiNorm * 100)})`;
        }
        // Exit 2: Profit Trail Stop (Scalp +$0.25/-$0.12 | Swing +$0.45/-$0.22)
        else if (
          (this.activeTrade.isScalp &&
            peakGainUsd >= 0.25 - 1e-6 &&
            pullbackUsd >= 0.12 - 1e-6) ||
          (!this.activeTrade.isScalp &&
            peakGainUsd >= 0.45 - 1e-6 &&
            pullbackUsd >= 0.22 - 1e-6)
        ) {
          exitRegime = 'TRAIL_EXIT';
          exitReason = `TRAIL LOCK (PEAK +$${peakGainUsd.toFixed(2)}, PULL -$${pullbackUsd.toFixed(2)})`;
        }
        // Exit 3: Whale CVD 5s Flip >= $55k against position
        else if (ageMs >= 1500 && whale5s * dir <= -55000) {
          exitRegime = 'TRAIL_EXIT';
          exitReason = `WHALE 5S FLIP ($${Math.round(Math.abs(whale5s) / 1000)}k AGAINST)`;
        }

        if (exitRegime && exitReason) {
          const exitCoach: ActiveTradeCoach = {
            direction: this.activeTrade.direction,
            regime: exitRegime,
            entryPrice: this.activeTrade.entryPrice,
            peakPrice: this.activeTrade.peakPrice,
            pnlUsd,
            shouldExit: true,
            exitReason,
            ageSec,
          };
          this.activeTrade = null;
          this.activeImpulse = null;
          this.drillSignal = {
            type: 'TAKE_PROFIT',
            until: now + 1800,
            gap: unpricedGap,
            regime: exitRegime,
            exitReason,
            activeTradeCoach: exitCoach,
          };
          return {
            type: 'TAKE_PROFIT',
            unpricedGap,
            currentPrice,
            delayedPrice,
            net3sDelta: stats.net3sDelta,
            spot3sDelta,
            futures3sDelta,
            buyAggressionPct: stats.buyAggressionPct,
            sellAggressionPct: stats.sellAggressionPct,
            isFakeoutRisk: false,
            efficiencyRatio: goldMicro.efficiencyRatio,
            ofiScore: goldMicro.ofiCks3s ?? goldMicro.ofiScore,
            tradeRoyaleGhostPrice: goldMicro.tradeRoyaleGhostPrice,
            regime: exitRegime,
            exitReason,
            activeTradeCoach: exitCoach,
            message: `${exitRegime === 'BOOK_FLIP_EXIT' ? 'BOOK FLIP EXIT' : 'TRAIL EXIT'} — ${exitReason}`,
            timestamp: now,
          };
        }

        liveCoach = {
          direction: this.activeTrade.direction,
          regime: this.activeTrade.regime,
          entryPrice: this.activeTrade.entryPrice,
          peakPrice: this.activeTrade.peakPrice,
          pnlUsd,
          shouldExit: false,
          ageSec,
        };
      }
    }

    // -------------------------------------------------------------------------
    // GOLD MULTI-REGIME ALPHA ENGINE (Upstream Lead + 3 Empirical Alpha Regimes)
    // -------------------------------------------------------------------------
    if (goldMicro) {
      const spreadBlowout = useGoldShield && goldMicro.spreadRatio > 5.0 && goldMicro.spreadUsd >= 0.15;

      const emitAlpha = (
        direction: 'LONG' | 'SHORT',
        regime: AlphaRegime,
        convictionScore: number,
        message: string,
        isScalp: boolean
      ): SignalState => {
        if (!this.activeTrade || this.activeTrade.direction !== direction) {
          this.activeTrade = {
            direction,
            regime,
            entryPrice: currentPrice,
            peakPrice: currentPrice,
            entryTimeMs: now,
            isScalp,
          };
        }
        const coach = this.getActiveTradeCoach(now, currentPrice);
        return {
          type: direction,
          unpricedGap,
          currentPrice,
          delayedPrice,
          net3sDelta: stats.net3sDelta,
          spot3sDelta,
          futures3sDelta,
          buyAggressionPct: stats.buyAggressionPct,
          sellAggressionPct: stats.sellAggressionPct,
          isFakeoutRisk: false,
          fakeoutReason: null,
          convictionScore: Math.max(10, Math.min(99, Math.round(convictionScore))),
          confirmingVenues:
            direction === 'LONG'
              ? goldMicro.consensus.confirmingLongCount
              : goldMicro.consensus.confirmingShortCount,
          activePeerVenues: goldMicro.consensus.activePeerCount,
          efficiencyRatio: goldMicro.efficiencyRatio,
          ofiScore: goldMicro.ofiCks3s ?? goldMicro.ofiScore,
          tradeRoyaleGhostPrice: goldMicro.tradeRoyaleGhostPrice,
          regime,
          activeTradeCoach: coach,
          message,
          timestamp: now,
        };
      };

      if (!spreadBlowout) {
        // Priority 0: UPSTREAM_LEAD (Swissquote FX / Extended XAU-USD / Lighter XAU burst lead)
        const ul = goldMicro.upstreamLead;
        if (ul && ul.direction !== 'NEUTRAL') {
          const dir = ul.direction === 'LONG' ? 1 : -1;
          const mbNorm = (goldMicro.multiBookScore ?? 0) / 100;
          const standalonePrimary =
            (ul.venue === 'swissquote' || ul.venue === 'extended') && Math.abs(ul.divUsd) >= 0.1;
          const confirmedByBook = goldMicro.spreadUsd <= 0.06 && mbNorm * dir >= -0.15;
          if (standalonePrimary || confirmedByBook) {
            const label = ul.venue ? ul.venue.toUpperCase() : 'UPSTREAM';
            return emitAlpha(
              ul.direction,
              'UPSTREAM_LEAD',
              Math.max(70, Math.min(99, ul.confidence)),
              `UPSTREAM LEAD (${label} ${ul.divUsd >= 0 ? '+' : '-'}$${Math.abs(ul.divUsd).toFixed(2)}) — CLICK ${ul.direction} NOW`,
              true
            );
          }
        }

        // Priority 1 (Regime 3a): SWEEP_REVERSAL (Real-time 5m High/Low Sweep + >=$0.15 Rejection)
        const sw = goldMicro.activeSweep5m;
        if (sw) {
          const basisZ = goldMicro.basisZ30m ?? 0;
          const basisAligned =
            (sw.direction === 'SHORT' && basisZ >= 1.2) || (sw.direction === 'LONG' && basisZ <= -1.2);
          const conv = 74 + Math.min(19, Math.round(sw.rejectionUsd * 40)) + (basisAligned ? 6 : 0);
          return emitAlpha(
            sw.direction,
            'SWEEP_REVERSAL',
            conv,
            `5M SWEEP REVERSAL ($${sw.sweptLevel.toFixed(2)} REJ $${sw.rejectionUsd.toFixed(2)}) — CLICK ${sw.direction} NOW`,
            false
          );
        }

        // Priority 2 (Regime 3b): BLOWOFF_FADE (60s stretched >= max($1.80, 2.0*atr1m), boosted by BasisZ >= 1.2)
        const dp60 = goldMicro.priceMove60s;
        const atrRef = goldMicro.atr1m > 0 ? goldMicro.atr1m : 0.9;
        const blowoffThreshold = Math.max(1.8, atrRef * 2.0);
        if (typeof dp60 === 'number' && Number.isFinite(dp60) && Math.abs(dp60) >= blowoffThreshold) {
          const fadeDir: 'LONG' | 'SHORT' = dp60 > 0 ? 'SHORT' : 'LONG';
          const basisZ = goldMicro.basisZ30m ?? 0;
          const basisAligned = (dp60 > 0 && basisZ >= 1.2) || (dp60 < 0 && basisZ <= -1.2);
          const stretchBonus = Math.min(18, Math.round((Math.abs(dp60) / blowoffThreshold - 1) * 30));
          const conv = 68 + stretchBonus + (basisAligned ? 14 : 0);
          return emitAlpha(
            fadeDir,
            'BLOWOFF_FADE',
            conv,
            `BLOWOFF FADE (${dp60 >= 0 ? '+' : '-'}$${Math.abs(dp60).toFixed(2)}/60s${basisAligned ? ` · Z=${basisZ.toFixed(1)}` : ''}) — CLICK ${fadeDir} NOW`,
            false
          );
        }

        // Priority 3 (Regime 1): BOOK_PRESSURE (|MultiBook| >= 0.48 & |OFI_CKS_3s| >= 40 & spread <= $0.04)
        if (goldMicro.multiBookScore !== undefined && goldMicro.ofiCks3s !== undefined) {
          const mb = goldMicro.multiBookScore / 100;
          const ofi3s = goldMicro.ofiCks3s;
          if (
            Math.abs(mb) >= 0.48 &&
            Math.abs(ofi3s) >= 40 &&
            Math.sign(mb) === Math.sign(ofi3s) &&
            goldMicro.spreadUsd <= 0.04
          ) {
            const dir: 'LONG' | 'SHORT' = mb > 0 ? 'LONG' : 'SHORT';
            const conv = 45 + Math.abs(mb) * 30 + Math.abs(ofi3s) * 0.25;
            return emitAlpha(
              dir,
              'BOOK_PRESSURE',
              conv,
              `BOOK PRESSURE (MB ${goldMicro.multiBookScore > 0 ? '+' : ''}${goldMicro.multiBookScore} · OFI ${ofi3s > 0 ? '+' : ''}${ofi3s}) — CLICK ${dir} NOW`,
              true
            );
          }
        }

        // Priority 4 (Regime 2): WHALE_BREAKOUT (|whaleCvd10s| >= $75k) or WALL_EATER
        const whale10s = goldMicro.whaleCvd10s ?? stats.whaleCvd10s ?? 0;
        const wallDir = goldMicro.wallEaterDirection ?? stats.wallEaterDirection ?? 'NEUTRAL';
        const notChop =
          goldMicro.efficiencyRatio >= 0.38 &&
          !(goldMicro.efficiencyRatio < 0.42 && goldMicro.reversals2s >= 3);

        if (Math.abs(whale10s) >= 75000 && notChop) {
          const dir: 'LONG' | 'SHORT' = whale10s > 0 ? 'LONG' : 'SHORT';
          const conv =
            62 +
            Math.min(25, ((Math.abs(whale10s) - 75000) / 100000) * 25) +
            goldMicro.efficiencyRatio * 12;
          return emitAlpha(
            dir,
            'WHALE_BREAKOUT',
            conv,
            `WHALE BREAKOUT (${whale10s >= 0 ? '+' : '-'}$${Math.round(Math.abs(whale10s) / 1000)}k/10s) — CLICK ${dir} NOW`,
            false
          );
        }

        if (wallDir !== 'NEUTRAL') {
          const mbDir = (goldMicro.multiBookScore ?? 0) * (wallDir === 'LONG' ? 1 : -1);
          const conv = 76 + (mbDir >= 20 ? 8 : 0);
          return emitAlpha(
            wallDir,
            'WALL_EATER',
            conv,
            `WALL EATER ABSORPTION — CLICK ${wallDir} NOW`,
            false
          );
        }
      }
    }

    // -------------------------------------------------------------------------
    // LEGACY / BTCUSDT 4s IMPULSE RETRACE EXIT TRACKER
    // -------------------------------------------------------------------------
    const minImpulseForRetrace = Math.max(0.8, gapThreshold * 0.6);
    const minPullbackForAbsorb = Math.max(0.25, gapThreshold * 0.2);

    if (!goldMicro && this.activeImpulse && now - this.activeImpulse.triggerTime < 4000) {
      if (this.activeImpulse.type === 'LONG') {
        this.activeImpulse.extremePrice = Math.max(this.activeImpulse.extremePrice, currentPrice);
        const impulseGain = this.activeImpulse.extremePrice - this.activeImpulse.triggerPrice;
        const pullback = this.activeImpulse.extremePrice - currentPrice;

        const retraced30Pct = impulseGain > minImpulseForRetrace && pullback >= impulseGain * 0.3;
        const deltaAbsorbed = stats.net1sDelta < -35000 && pullback > minPullbackForAbsorb;

        if (retraced30Pct || deltaAbsorbed) {
          this.activeImpulse = null;
          this.drillSignal = { type: 'TAKE_PROFIT', until: now + 1800, gap: unpricedGap };
          return {
            type: 'TAKE_PROFIT',
            unpricedGap,
            currentPrice,
            delayedPrice,
            net3sDelta: stats.net3sDelta,
            spot3sDelta,
            futures3sDelta,
            buyAggressionPct: stats.buyAggressionPct,
            sellAggressionPct: stats.sellAggressionPct,
            isFakeoutRisk: false,
            message: 'MOMENTUM DYING — TAKE PROFIT / EXIT NOW',
            timestamp: now,
          };
        }
      } else if (this.activeImpulse.type === 'SHORT') {
        this.activeImpulse.extremePrice = Math.min(this.activeImpulse.extremePrice, currentPrice);
        const impulseDrop = this.activeImpulse.triggerPrice - this.activeImpulse.extremePrice;
        const pullback = currentPrice - this.activeImpulse.extremePrice;

        const retraced30Pct = impulseDrop > minImpulseForRetrace && pullback >= impulseDrop * 0.3;
        const deltaAbsorbed = stats.net1sDelta > 35000 && pullback > minPullbackForAbsorb;

        if (retraced30Pct || deltaAbsorbed) {
          this.activeImpulse = null;
          this.drillSignal = { type: 'TAKE_PROFIT', until: now + 1800, gap: unpricedGap };
          return {
            type: 'TAKE_PROFIT',
            unpricedGap,
            currentPrice,
            delayedPrice,
            net3sDelta: stats.net3sDelta,
            spot3sDelta,
            futures3sDelta,
            buyAggressionPct: stats.buyAggressionPct,
            sellAggressionPct: stats.sellAggressionPct,
            isFakeoutRisk: false,
            message: 'MOMENTUM DYING — TAKE PROFIT / EXIT NOW',
            timestamp: now,
          };
        }
      }
    } else if (!goldMicro) {
      this.activeImpulse = null;
    }

    if (
      unpricedGap >= effectiveGapThreshold &&
      (stats.net3sDelta > 0 || (useGoldShield && goldMicro && goldMicro.ofiScore >= 20))
    ) {
      let fakeoutReason: FakeoutReason | null = null;
      let convictionScore = 75;

      if (useGoldShield && goldMicro) {
        const cons = goldMicro.consensus;
        const confirmingCount = cons.confirmingLongCount;
        const activePeers = cons.activePeerCount;

        if (goldMicro.spreadRatio > 5.0 && goldMicro.spreadUsd >= 0.15) {
          fakeoutReason = 'SPREAD_BLOWOUT';
        } else if (cons.isSingleVenueDivergence) {
          fakeoutReason = 'SINGLE_VENUE';
        } else if (goldMicro.efficiencyRatio < 0.42 && goldMicro.reversals2s >= 3) {
          fakeoutReason = 'WHIPSAW_CHOP';
        } else if (stats.net3sDelta < 0 && goldMicro.ofiScore < -25) {
          fakeoutReason = 'ABSORPTION_TRAP';
        } else if (
          stats.total3sVolume < min3sVolume * 0.45 &&
          confirmingCount < 2 &&
          Math.abs(goldMicro.ofiScore) < 35
        ) {
          fakeoutReason = 'LOW_VOLUME';
        }

        const edgePart = Math.min(
          25,
          Math.round((Math.abs(unpricedGap) / Math.max(0.5, effectiveGapThreshold * 1.5)) * 25)
        );
        const consPart = activePeers > 0 ? Math.round((confirmingCount / activePeers) * 30) : 15;
        const erPart = Math.round(goldMicro.efficiencyRatio * 20);
        const flowPart = Math.round(
          ((stats.net3sDelta > 0 ? 0.5 : 0) + (goldMicro.ofiScore > 0 ? 0.5 : 0)) * 25
        );
        convictionScore = Math.max(10, Math.min(99, edgePart + consPart + erPart + flowPart));

        if (fakeoutReason) {
          const reasonLabel =
            fakeoutReason === 'SINGLE_VENUE'
              ? 'SINGLE-VENUE SPIKE'
              : fakeoutReason === 'WHIPSAW_CHOP'
              ? `WHIPSAW CHOP (ER ${Math.round(goldMicro.efficiencyRatio * 100)}%)`
              : fakeoutReason === 'ABSORPTION_TRAP'
              ? 'ABSORPTION TRAP'
              : fakeoutReason === 'SPREAD_BLOWOUT'
              ? 'SPREAD BLOWOUT'
              : 'LOW VOLUME';
          return {
            type: 'FAKEOUT',
            unpricedGap,
            currentPrice,
            delayedPrice,
            net3sDelta: stats.net3sDelta,
            spot3sDelta,
            futures3sDelta,
            buyAggressionPct: stats.buyAggressionPct,
            sellAggressionPct: stats.sellAggressionPct,
            isFakeoutRisk: true,
            fakeoutReason,
            convictionScore,
            confirmingVenues: confirmingCount,
            activePeerVenues: activePeers,
            efficiencyRatio: goldMicro.efficiencyRatio,
            ofiScore: goldMicro.ofiScore,
            tradeRoyaleGhostPrice: goldMicro.tradeRoyaleGhostPrice,
            activeTradeCoach: liveCoach,
            message: `FAKEOUT · ${reasonLabel}`,
            timestamp: now,
          };
        }
      }

      const isLongSignal = useGoldShield || !isFakeoutRisk;
      if (goldMicro && isLongSignal) {
        if (!this.activeTrade || this.activeTrade.direction !== 'LONG') {
          this.activeTrade = {
            direction: 'LONG',
            regime: 'NEUTRAL',
            entryPrice: currentPrice,
            peakPrice: currentPrice,
            entryTimeMs: now,
            isScalp: false,
          };
          liveCoach = this.getActiveTradeCoach(now, currentPrice);
        }
      } else if (!goldMicro && (!this.activeImpulse || this.activeImpulse.type !== 'LONG')) {
        this.activeImpulse = {
          type: 'LONG',
          triggerPrice: currentPrice,
          extremePrice: currentPrice,
          triggerTime: now,
        };
      }
      return {
        type: !useGoldShield && isFakeoutRisk ? 'FAKEOUT' : 'LONG',
        unpricedGap,
        currentPrice,
        delayedPrice,
        net3sDelta: stats.net3sDelta,
        spot3sDelta,
        futures3sDelta,
        buyAggressionPct: stats.buyAggressionPct,
        sellAggressionPct: stats.sellAggressionPct,
        isFakeoutRisk: !useGoldShield && isFakeoutRisk,
        fakeoutReason: !useGoldShield && isFakeoutRisk ? 'LOW_VOLUME' : null,
        convictionScore,
        confirmingVenues: goldMicro?.consensus.confirmingLongCount,
        activePeerVenues: goldMicro?.consensus.activePeerCount,
        efficiencyRatio: goldMicro?.efficiencyRatio,
        ofiScore: goldMicro?.ofiScore,
        tradeRoyaleGhostPrice: goldMicro?.tradeRoyaleGhostPrice,
        activeTradeCoach: liveCoach,
        message:
          !useGoldShield && isFakeoutRisk
            ? `+$${unpricedGap.toFixed(2)} GAP (FAKEOUT RISK / LOW VOL)`
            : `+$${unpricedGap.toFixed(2)} UNPRICED GAP — CLICK LONG NOW`,
        timestamp: now,
      };
    }

    if (
      unpricedGap <= -effectiveGapThreshold &&
      (stats.net3sDelta < 0 || (useGoldShield && goldMicro && goldMicro.ofiScore <= -20))
    ) {
      let fakeoutReason: FakeoutReason | null = null;
      let convictionScore = 75;

      if (useGoldShield && goldMicro) {
        const cons = goldMicro.consensus;
        const confirmingCount = cons.confirmingShortCount;
        const activePeers = cons.activePeerCount;

        if (goldMicro.spreadRatio > 5.0 && goldMicro.spreadUsd >= 0.15) {
          fakeoutReason = 'SPREAD_BLOWOUT';
        } else if (cons.isSingleVenueDivergence) {
          fakeoutReason = 'SINGLE_VENUE';
        } else if (goldMicro.efficiencyRatio < 0.42 && goldMicro.reversals2s >= 3) {
          fakeoutReason = 'WHIPSAW_CHOP';
        } else if (stats.net3sDelta > 0 && goldMicro.ofiScore > 25) {
          fakeoutReason = 'ABSORPTION_TRAP';
        } else if (
          stats.total3sVolume < min3sVolume * 0.45 &&
          confirmingCount < 2 &&
          Math.abs(goldMicro.ofiScore) < 35
        ) {
          fakeoutReason = 'LOW_VOLUME';
        }

        const edgePart = Math.min(
          25,
          Math.round((Math.abs(unpricedGap) / Math.max(0.5, effectiveGapThreshold * 1.5)) * 25)
        );
        const consPart = activePeers > 0 ? Math.round((confirmingCount / activePeers) * 30) : 15;
        const erPart = Math.round(goldMicro.efficiencyRatio * 20);
        const flowPart = Math.round(
          ((stats.net3sDelta < 0 ? 0.5 : 0) + (goldMicro.ofiScore < 0 ? 0.5 : 0)) * 25
        );
        convictionScore = Math.max(10, Math.min(99, edgePart + consPart + erPart + flowPart));

        if (fakeoutReason) {
          const reasonLabel =
            fakeoutReason === 'SINGLE_VENUE'
              ? 'SINGLE-VENUE SPIKE'
              : fakeoutReason === 'WHIPSAW_CHOP'
              ? `WHIPSAW CHOP (ER ${Math.round(goldMicro.efficiencyRatio * 100)}%)`
              : fakeoutReason === 'ABSORPTION_TRAP'
              ? 'ABSORPTION TRAP'
              : fakeoutReason === 'SPREAD_BLOWOUT'
              ? 'SPREAD BLOWOUT'
              : 'LOW VOLUME';
          return {
            type: 'FAKEOUT',
            unpricedGap,
            currentPrice,
            delayedPrice,
            net3sDelta: stats.net3sDelta,
            spot3sDelta,
            futures3sDelta,
            buyAggressionPct: stats.buyAggressionPct,
            sellAggressionPct: stats.sellAggressionPct,
            isFakeoutRisk: true,
            fakeoutReason,
            convictionScore,
            confirmingVenues: confirmingCount,
            activePeerVenues: activePeers,
            efficiencyRatio: goldMicro.efficiencyRatio,
            ofiScore: goldMicro.ofiScore,
            tradeRoyaleGhostPrice: goldMicro.tradeRoyaleGhostPrice,
            activeTradeCoach: liveCoach,
            message: `FAKEOUT · ${reasonLabel}`,
            timestamp: now,
          };
        }
      }

      const isShortSignal = useGoldShield || !isFakeoutRisk;
      if (goldMicro && isShortSignal) {
        if (!this.activeTrade || this.activeTrade.direction !== 'SHORT') {
          this.activeTrade = {
            direction: 'SHORT',
            regime: 'NEUTRAL',
            entryPrice: currentPrice,
            peakPrice: currentPrice,
            entryTimeMs: now,
            isScalp: false,
          };
          liveCoach = this.getActiveTradeCoach(now, currentPrice);
        }
      } else if (!goldMicro && (!this.activeImpulse || this.activeImpulse.type !== 'SHORT')) {
        this.activeImpulse = {
          type: 'SHORT',
          triggerPrice: currentPrice,
          extremePrice: currentPrice,
          triggerTime: now,
        };
      }
      return {
        type: !useGoldShield && isFakeoutRisk ? 'FAKEOUT' : 'SHORT',
        unpricedGap,
        currentPrice,
        delayedPrice,
        net3sDelta: stats.net3sDelta,
        spot3sDelta,
        futures3sDelta,
        buyAggressionPct: stats.buyAggressionPct,
        sellAggressionPct: stats.sellAggressionPct,
        isFakeoutRisk: !useGoldShield && isFakeoutRisk,
        fakeoutReason: !useGoldShield && isFakeoutRisk ? 'LOW_VOLUME' : null,
        convictionScore,
        confirmingVenues: goldMicro?.consensus.confirmingShortCount,
        activePeerVenues: goldMicro?.consensus.activePeerCount,
        efficiencyRatio: goldMicro?.efficiencyRatio,
        ofiScore: goldMicro?.ofiScore,
        tradeRoyaleGhostPrice: goldMicro?.tradeRoyaleGhostPrice,
        activeTradeCoach: liveCoach,
        message:
          !useGoldShield && isFakeoutRisk
            ? `-$${Math.abs(unpricedGap).toFixed(2)} GAP (FAKEOUT RISK / LOW VOL)`
            : `-$${Math.abs(unpricedGap).toFixed(2)} UNPRICED GAP — CLICK SHORT NOW`,
        timestamp: now,
      };
    }

    return {
      type: 'NEUTRAL',
      unpricedGap,
      currentPrice,
      delayedPrice,
      net3sDelta: stats.net3sDelta,
      spot3sDelta,
      futures3sDelta,
      buyAggressionPct: stats.buyAggressionPct,
      sellAggressionPct: stats.sellAggressionPct,
      isFakeoutRisk,
      fakeoutReason: null,
      efficiencyRatio: goldMicro?.efficiencyRatio,
      ofiScore: goldMicro?.ofiScore,
      tradeRoyaleGhostPrice: goldMicro?.tradeRoyaleGhostPrice,
      regime: 'NEUTRAL',
      activeTradeCoach: liveCoach,
      message: 'NEUTRAL / SCANNING ORDER FLOW',
      timestamp: now,
    };
  }
}

/**
 * Institutional Multi-Timeframe (1D, 1H, 15M, 5M) Smart Money Concepts (SMC) Liquidity Pool & Sweep Tracker.
 * - Eliminates 1-minute micro-noise by anchoring yellow liquidity lines on Higher Timeframes:
 *   - [1D] Daily Liquidity: Previous Day High (PDH), Previous Day Low (PDL), & Daily Swings (Strength 4)
 *   - [1H] 1-Hour Liquidity: Hourly Swing Highs/Lows & Equal Highs/Lows (Strength 3)
 *   - [15M] 15-Minute Liquidity: 15M Structural Swing Highs/Lows & EQH/EQL (Strength 2)
 *   - [5M] 5-Minute Liquidity: 5M Execution Swing Highs/Lows & EQH/EQL (Strength 1)
 * - Protects traders from 1m fakeouts: a Sniper Reversal Entry (LONG or SHORT) only triggers when
 *   price sweeps an unswept 5M, 15M, 1H, or 1D liquidity pool and rejects back inside the range.
 * - Whenever a liquidity pool is swept, automatically retires the consumed level and advances
 *   to the next Higher-Timeframe liquidity pool.
 */
export function formatCompactUsd(notional: number): string {
  if (!Number.isFinite(notional) || notional <= 0) return '$0';
  const abs = Math.abs(notional);
  if (abs >= 1_000_000) return `$${(notional / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${Math.round(notional / 1_000)}k`;
  return `$${Math.round(notional)}`;
}

/**
 * Pure XAUUSD Volume-Weighted Trapped-Participant Intensity Analyzer:
 * Measures aggregated volume & rejection-wick absorption around each resting BSL/SSL pool
 * to expose price pockets where large Gold participants are trapped (trapped longs at BSL highs,
 * trapped shorts at SSL lows).
 */
export function applyXauusdVolumeWeighting(
  pools: LiquidityPool[],
  candles: Candle[],
  atr1m: number,
  avgVol: number
): LiquidityPool[] {
  if (pools.length === 0 || candles.length === 0) return pools;

  const safeAtr = Math.max(0.4, atr1m || 1.0);
  const safeAvgVol = Math.max(1, avgVol || 80);
  const zoneRadius = Math.max(0.35, Math.min(1.05, safeAtr * 0.42));
  const scanStart = Math.max(0, candles.length - 180); // Last 3 hours of active 1m Gold order flow

  const rawStats = pools.map((pool) => {
    const loBound = pool.price - zoneRadius;
    const hiBound = pool.price + zoneRadius;
    let zoneVol = 0;
    let trappedVol = 0;
    let touchBars = 0;

    for (let i = scanStart; i < candles.length; i++) {
      const c = candles[i];
      if (c.high < loBound || c.low > hiBound) continue;

      const vol = Math.max(0, c.volume || 0);
      if (vol <= 0) continue;

      touchBars++;

      // Proximity weight: volume trading directly on the pool line weighs heavier than edge touches
      const closestDist =
        pool.price >= c.low && pool.price <= c.high
          ? 0
          : Math.min(Math.abs(pool.price - c.high), Math.abs(pool.price - c.low));
      const proxWeight = Math.max(0.35, 1 - (closestDist / zoneRadius) * 0.65);

      const barRange = Math.max(0.05, c.high - c.low);
      const bodyTop = Math.max(c.open, c.close);
      const bodyBot = Math.min(c.open, c.close);

      // Rejection / trapped absorption fraction:
      // At BSL highs: heavy upper wick rejection + bearish close + close below BSL => TRAPPED LONGS
      // At SSL lows: heavy lower wick rejection + bullish close + close above SSL => TRAPPED SHORTS
      let trapFrac = 0.25;
      if (pool.side === 'BSL') {
        const upperWickFrac = (c.high - bodyTop) / barRange;
        const bearishCloseBonus = c.close < c.open ? 0.3 : 0.05;
        const belowLevelBonus = c.close < pool.price ? 0.22 : 0;
        trapFrac = Math.min(1, 0.2 + upperWickFrac * 0.58 + bearishCloseBonus + belowLevelBonus);
      } else {
        const lowerWickFrac = (bodyBot - c.low) / barRange;
        const bullishCloseBonus = c.close > c.open ? 0.3 : 0.05;
        const aboveLevelBonus = c.close > pool.price ? 0.22 : 0;
        trapFrac = Math.min(1, 0.2 + lowerWickFrac * 0.58 + bullishCloseBonus + aboveLevelBonus);
      }

      const weightedBarVol = vol * proxWeight;
      zoneVol += weightedBarVol;
      trappedVol += weightedBarVol * trapFrac;
    }

    // Fallback baseline if pool comes from off-window HTF/PDH/PDL candle beyond 3h 1m buffer
    if (zoneVol <= 0) {
      const syntheticMult = Math.max(1.2, (pool.volumeRatio || 1.5) * (1 + (pool.touches - 1) * 0.35));
      zoneVol = safeAvgVol * syntheticMult;
      trappedVol = zoneVol * (pool.kind === 'EQUAL' ? 0.64 : 0.52);
      touchBars = Math.max(1, pool.touches);
    }

    // Effective institutional intensity multiple normalized by sqrt(touchBars) so persistent
    // high-volume absorption spikes stand out (e.g. 4.5x - 12x) without inflating quiet zones to 100x+
    const normalizedMult = zoneVol / (safeAvgVol * Math.max(1, Math.sqrt(touchBars)));

    return {
      zoneVol,
      trappedVol,
      volumeMultiple: Math.min(25, Math.max(0.5, normalizedMult)),
      trappedRatio: Math.min(0.98, Math.max(0.2, trappedVol / Math.max(0.01, zoneVol))),
    };
  });

  const maxZoneVol = rawStats.reduce((m, s) => Math.max(m, s.zoneVol), 1);

  return pools.map((pool, idx) => {
    const st = rawStats[idx];
    const relWeight = Math.min(1, Math.max(0.14, st.zoneVol / maxZoneVol));
    const absVolScore = Math.min(1, Math.log1p(st.volumeMultiple) / Math.log1p(10));
    const rawIntensity = Math.round(
      relWeight * 48 + absVolScore * 32 + st.trappedRatio * 20
    );
    const trappedIntensity = Math.min(99, Math.max(18, rawIntensity));
    const volumeMultiple = Number(st.volumeMultiple.toFixed(1));
    const trappedNotionalUsd = Math.round(st.trappedVol * pool.price);
    // Selective whale-trap gate: only genuinely dominant absorption pockets relative to peer pools
    const whaleTrapped =
      relWeight >= 0.56 && trappedIntensity >= 72 && st.trappedRatio >= 0.48;

    return {
      ...pool,
      zoneVolume: Number(st.zoneVol.toFixed(1)),
      trappedVolume: Number(st.trappedVol.toFixed(1)),
      volumeMultiple,
      volumeWeight: Number(relWeight.toFixed(2)),
      trappedIntensity,
      trappedRatio: Number(st.trappedRatio.toFixed(2)),
      trappedSide: pool.side === 'BSL' ? 'LONGS' : 'SHORTS',
      trappedNotionalUsd,
      whaleTrapped,
    };
  });
}

export class LiquidityTracker {
  private sweptPoolIds: Set<string> = new Set();
  private lastActiveSweep: LiquiditySweepSetup | null = null;
  private manualSweepDrill: {
    setup: LiquiditySweepSetup;
    until: number;
  } | null = null;
  private mtfCandles: {
    tf5m: Candle[];
    tf15m: Candle[];
    tf1h: Candle[];
    tf1d: Candle[];
  } = {
    tf5m: [],
    tf15m: [],
    tf1h: [],
    tf1d: [],
  };
  private mtfVersion: number = 0;
  private cachedStateKey: string = '';
  private cachedStateResult: LiquidityState | null = null;

  public reset(): void {
    this.sweptPoolIds.clear();
    this.lastActiveSweep = null;
    this.manualSweepDrill = null;
    this.cachedStateKey = '';
    this.cachedStateResult = null;
  }

  public getSweptPoolIds(): string[] {
    return Array.from(this.sweptPoolIds);
  }

  public setSweptPoolIds(ids: string[]): void {
    this.sweptPoolIds = new Set(ids);
    this.cachedStateKey = '';
    this.cachedStateResult = null;
  }

  public getMultiTimeframeCandles() {
    return this.mtfCandles;
  }

  public setMultiTimeframeCandles(mtf: {
    tf5m: Candle[];
    tf15m: Candle[];
    tf1h: Candle[];
    tf1d: Candle[];
  }): void {
    this.mtfCandles = {
      tf5m: mtf.tf5m.map((c) => ({ ...c })),
      tf15m: mtf.tf15m.map((c) => ({ ...c })),
      tf1h: mtf.tf1h.map((c) => ({ ...c })),
      tf1d: mtf.tf1d.map((c) => ({ ...c })),
    };
    this.mtfVersion++;
    this.cachedStateKey = '';
    this.cachedStateResult = null;
  }

  public updateHtfWithLiveTick(timeMs: number, price: number, qty: number = 0): void {
    if (price <= 0) return;
    let structureChanged = false;
    const updateSeries = (list: Candle[], stepSec: number) => {
      if (list.length === 0) return;
      const bucketSec = Math.floor(timeMs / (stepSec * 1000)) * stepSec;
      const last = list[list.length - 1];
      if (bucketSec > last.time) {
        list.push({
          time: bucketSec,
          open: last.close,
          high: Math.max(last.close, price),
          low: Math.min(last.close, price),
          close: price,
          volume: qty,
        });
        if (list.length > 60) list.shift();
        structureChanged = true;
      } else {
        last.close = price;
        if (price > last.high) {
          last.high = price;
          structureChanged = true;
        }
        if (price < last.low) {
          last.low = price;
          structureChanged = true;
        }
        last.volume += qty;
      }
    };
    updateSeries(this.mtfCandles.tf5m, 300);
    updateSeries(this.mtfCandles.tf15m, 900);
    updateSeries(this.mtfCandles.tf1h, 3600);
    updateSeries(this.mtfCandles.tf1d, 86400);
    if (structureChanged) {
      this.mtfVersion++;
    }
  }

  public triggerSweepDrill(
    symbol: MarketSymbol,
    candles: Candle[],
    currentPrice: number,
    now: number
  ): LiquidityState {
    const baseState = this.evaluate(symbol, candles, currentPrice, now);
    const isGold = isGoldSymbol(symbol);
    const atr = baseState.atr1m || (isGold ? 0.9 : 35);
    const slBuffer = isGold
      ? Number(Math.max(0.4, Math.min(1.25, atr * 0.55)).toFixed(2))
      : 18.0;
    const wickOverrun = isGold
      ? Number(Math.max(0.32, Math.min(0.95, atr * 0.42)).toFixed(2))
      : 14.0;

    const targetSsl = baseState.nearestSsl;
    const targetBsl = baseState.nearestBsl;

    const useSslSweep =
      !this.lastActiveSweep || this.lastActiveSweep.direction === 'SHORT';

    if (useSslSweep && targetSsl) {
      this.sweptPoolIds.add(targetSsl.id);
      const sweptPrice = targetSsl.price;
      const sweepExtreme = Number((sweptPrice - wickOverrun).toFixed(2));
      const entryPrice = Number((sweptPrice + (isGold ? 0.14 : 6.0)).toFixed(2));
      const stopLoss = Number((sweepExtreme - slBuffer).toFixed(2));
      const refreshed = this.evaluate(symbol, candles, entryPrice, now);
      const tp2Price =
        refreshed.nearestBsl?.price ??
        Number((entryPrice + (isGold ? Math.max(3.6, atr * 3.8) : 85.0)).toFixed(2));
      const risk = Math.max(0.05, Math.abs(entryPrice - stopLoss));
      const reward = Math.max(0.1, Math.abs(tp2Price - entryPrice));
      const tp1Price = Number(
        Math.min(
          tp2Price - (isGold ? 0.3 : 10),
          entryPrice + Math.max(risk * 1.5, reward * 0.5)
        ).toFixed(2)
      );
      const entryZoneLow = Number(Math.min(sweptPrice, entryPrice).toFixed(2));
      const entryZoneHigh = Number((entryPrice + (isGold ? 0.25 : 8.0)).toFixed(2));
      const rr = Number((reward / risk).toFixed(1));

      const setup: LiquiditySweepSetup = {
        direction: 'LONG',
        sweptSide: 'SSL',
        timeframe: targetSsl.timeframe,
        sweptPrice,
        sweptLabel: targetSsl.label,
        sweepExtreme,
        entryPrice,
        entryZoneLow,
        entryZoneHigh,
        stopLoss,
        takeProfit: tp2Price,
        takeProfit1: tp1Price > entryPrice ? tp1Price : tp2Price,
        takeProfit2: tp2Price,
        riskReward: rr,
        confirmedRejection: true,
        orderFlowAligned: true,
        confidence: Math.min(96, Math.max(82, Math.round(targetSsl.heatScore * 0.65 + 32))),
        grade: rr >= 2.0 && targetSsl.heatScore >= 72 ? 'A+' : 'A',
        reasons: [
          `${targetSsl.timeframe} SSL Sweep`,
          'Wick Reclaim',
          targetSsl.kind === 'EQUAL' ? 'EQ Lows Cluster' : 'HTF Pool',
          'CVD Aligned',
        ],
        timestamp: now,
      };
      this.manualSweepDrill = { setup, until: now + 9000 };
      this.lastActiveSweep = setup;
      return {
        ...refreshed,
        activeSweep: setup,
        approachingPool: null,
        bias: 'BULLISH',
        sweptCount: this.sweptPoolIds.size,
      };
    } else if (targetBsl) {
      this.sweptPoolIds.add(targetBsl.id);
      const sweptPrice = targetBsl.price;
      const sweepExtreme = Number((sweptPrice + wickOverrun).toFixed(2));
      const entryPrice = Number((sweptPrice - (isGold ? 0.14 : 6.0)).toFixed(2));
      const stopLoss = Number((sweepExtreme + slBuffer).toFixed(2));
      const refreshed = this.evaluate(symbol, candles, entryPrice, now);
      const tp2Price =
        refreshed.nearestSsl?.price ??
        Number((entryPrice - (isGold ? Math.max(3.6, atr * 3.8) : 85.0)).toFixed(2));
      const risk = Math.max(0.05, Math.abs(stopLoss - entryPrice));
      const reward = Math.max(0.1, Math.abs(entryPrice - tp2Price));
      const tp1Price = Number(
        Math.max(
          tp2Price + (isGold ? 0.3 : 10),
          entryPrice - Math.max(risk * 1.5, reward * 0.5)
        ).toFixed(2)
      );
      const entryZoneLow = Number((entryPrice - (isGold ? 0.25 : 8.0)).toFixed(2));
      const entryZoneHigh = Number(Math.max(sweptPrice, entryPrice).toFixed(2));
      const rr = Number((reward / risk).toFixed(1));

      const setup: LiquiditySweepSetup = {
        direction: 'SHORT',
        sweptSide: 'BSL',
        timeframe: targetBsl.timeframe,
        sweptPrice,
        sweptLabel: targetBsl.label,
        sweepExtreme,
        entryPrice,
        entryZoneLow,
        entryZoneHigh,
        stopLoss,
        takeProfit: tp2Price,
        takeProfit1: tp1Price < entryPrice ? tp1Price : tp2Price,
        takeProfit2: tp2Price,
        riskReward: rr,
        confirmedRejection: true,
        orderFlowAligned: true,
        confidence: Math.min(96, Math.max(82, Math.round(targetBsl.heatScore * 0.65 + 32))),
        grade: rr >= 2.0 && targetBsl.heatScore >= 72 ? 'A+' : 'A',
        reasons: [
          `${targetBsl.timeframe} BSL Sweep`,
          'Wick Reclaim',
          targetBsl.kind === 'EQUAL' ? 'EQ Highs Cluster' : 'HTF Pool',
          'CVD Aligned',
        ],
        timestamp: now,
      };
      this.manualSweepDrill = { setup, until: now + 9000 };
      this.lastActiveSweep = setup;
      return {
        ...refreshed,
        activeSweep: setup,
        approachingPool: null,
        bias: 'BEARISH',
        sweptCount: this.sweptPoolIds.size,
      };
    }

    return baseState;
  }

  /**
   * Resamples 1m candles into a target timeframe (e.g. 300s = 5M, 900s = 15M) when explicit HTF candles
   * are not yet populated.
   */
  private resampleFrom1m(candles1m: Candle[], periodSec: number): Candle[] {
    if (candles1m.length === 0) return [];
    const buckets = new Map<number, Candle>();
    for (const c of candles1m) {
      const bTime = Math.floor(c.time / periodSec) * periodSec;
      const existing = buckets.get(bTime);
      if (!existing) {
        buckets.set(bTime, {
          time: bTime,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        });
      } else {
        if (c.high > existing.high) existing.high = c.high;
        if (c.low < existing.low) existing.low = c.low;
        existing.close = c.close;
        existing.volume += c.volume;
      }
    }
    return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
  }

  public evaluate(
    symbol: MarketSymbol,
    candles: Candle[],
    livePrice: number,
    now: number = Date.now(),
    net3sDelta: number = 0
  ): LiquidityState {
    if (candles.length === 0) {
      return {
        pools: [],
        nearestBsl: null,
        nearestSsl: null,
        activeSweep: null,
        approachingPool: null,
        atr1m: isGoldSymbol(symbol) ? 0.9 : 35,
        bias: 'NEUTRAL',
        sweptCount: this.sweptPoolIds.size,
      };
    }

    const isGold = isGoldSymbol(symbol);
    const currentCandle = candles[candles.length - 1];
    const currentPrice = livePrice > 0 ? livePrice : currentCandle.close;
    const earliest1mTime = candles[0].time;
    const historyEnd = candles.length - 1; // index of live forming 1m candle
    const prevCandleForCache = historyEnd >= 1 ? candles[historyEnd - 1] : currentCandle;

    // O(1) Fast-Path: if candle structure, live extremes, and active sweep state haven't changed, reuse cached result
    const hasActiveSweepOrDrill =
      (this.manualSweepDrill !== null && now < this.manualSweepDrill.until) ||
      (this.lastActiveSweep !== null && now - this.lastActiveSweep.timestamp < 35000);
    const priceQuantized = isGold ? Math.round(currentPrice * 10) : Math.round(currentPrice);
    const fastKey = `${symbol}:${candles.length}:${earliest1mTime}:${currentCandle.time}:${currentCandle.high}:${currentCandle.low}:${prevCandleForCache.high}:${prevCandleForCache.low}:${this.sweptPoolIds.size}:${this.mtfVersion}:${priceQuantized}`;

    if (
      !hasActiveSweepOrDrill &&
      this.cachedStateResult !== null &&
      this.cachedStateKey === fastKey
    ) {
      const nb = this.cachedStateResult.nearestBsl;
      const ns = this.cachedStateResult.nearestSsl;
      const minGap = isGold ? 0.22 : 8.5;
      const bslSafe = !nb || nb.price >= currentPrice + minGap;
      const sslSafe = !ns || ns.price <= currentPrice - minGap;
      if (bslSafe && sslSafe) {
        return this.cachedStateResult;
      }
    }

    // Compute True-Range 1m ATR + average volume for Volatility-Adaptive Gold Heatmap & Entry Scoring
    let sumTrueRange = 0;
    let sumVol = 0;
    let visibleHigh = -Infinity;
    let visibleLow = Infinity;
    const recentWindowStart = Math.max(0, candles.length - 120);
    const atrStart = Math.max(0, candles.length - 25);
    let atrSamples = 0;

    for (let i = recentWindowStart; i < candles.length; i++) {
      const c = candles[i];
      if (c.high > visibleHigh) visibleHigh = c.high;
      if (c.low < visibleLow) visibleLow = c.low;
      if (i >= atrStart) {
        const prevClose = i > 0 ? candles[i - 1].close : c.open;
        const tr = Math.max(
          c.high - c.low,
          Math.abs(c.high - prevClose),
          Math.abs(c.low - prevClose)
        );
        sumTrueRange += Math.max(isGold ? 0.35 : 15, tr);
        sumVol += Math.max(0.1, c.volume || 1);
        atrSamples++;
      }
    }

    const atr1m = Number(
      (atrSamples > 0 ? sumTrueRange / atrSamples : isGold ? 0.9 : 35).toFixed(2)
    );
    const avgVol = atrSamples > 0 ? sumVol / atrSamples : isGold ? 80 : 12;
    const visibleSpan = Math.max(isGold ? 4.0 : 120, visibleHigh - visibleLow);

    // Volatility-Adaptive Pro-Trader ICT / SMC & Gold Liquidation Heatmap Parameters
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    const eqTolerance = isGold ? clamp(atr1m * 0.42, 0.30, 0.95) : clamp(atr1m * 0.40, 12.0, 32.0);
    const eqWickCap = isGold ? clamp(atr1m * 0.16, 0.14, 0.38) : clamp(atr1m * 0.16, 5.0, 14.0);
    // Catch realistic institutional Gold stop-hunt wicks ($1.20-$3.80) without discarding high-vol sweeps
    const maxSweepOverrun = isGold ? clamp(atr1m * 2.35, 1.35, 3.85) : clamp(atr1m * 2.35, 48.0, 140.0);
    const slBuffer = isGold ? clamp(atr1m * 0.55, 0.40, 1.35) : clamp(atr1m * 0.55, 16.0, 48.0);
    const minPoolDistance = isGold ? clamp(atr1m * 0.22, 0.20, 0.55) : 8.0;
    const minLevelSpacing = isGold ? clamp(atr1m * 0.62, 0.90, 1.75) : clamp(atr1m * 0.62, 30.0, 75.0);
    const maxActionableDist = Math.max(visibleSpan * 1.45, isGold ? 14.0 : 380);

    // Helper: detect Gold institutional psychological round numbers ($100, $50, $25, $10)
    const getGoldRoundBonus = (price: number): { isRound: boolean; bonus: number } => {
      if (!isGold) return { isRound: false, bonus: 0 };
      const dist100 = Math.abs(price - Math.round(price / 100) * 100);
      if (dist100 <= 0.45) return { isRound: true, bonus: 8 };
      const dist50 = Math.abs(price - Math.round(price / 50) * 50);
      if (dist50 <= 0.42) return { isRound: true, bonus: 7 };
      const dist25 = Math.abs(price - Math.round(price / 25) * 25);
      if (dist25 <= 0.38) return { isRound: true, bonus: 5 };
      const dist10 = Math.abs(price - Math.round(price / 10) * 10);
      if (dist10 <= 0.30) return { isRound: true, bonus: 4 };
      return { isRound: false, bonus: 0 };
    };

    type TF = '5M' | '15M' | '1H' | '1D';
    const tfRank: Record<TF, number> = { '5M': 1, '15M': 2, '1H': 3, '1D': 4 };

    interface RawHtfCandidate {
      side: 'BSL' | 'SSL';
      timeframe: TF;
      price: number;
      time: number;
      secondTime?: number;
      touches: number;
      isMajorExtreme: boolean;
      customTag?: string;
      sessionTag?: 'ASIA' | 'LONDON' | 'NY';
      volumeRatio: number;
    }

    const rawCandidates: RawHtfCandidate[] = [];

    // O(log N) binary search helper to find the EXACT 1-minute candle wick timestamp for an HTF pivot
    const findFirstIndexAtOrAfter = (targetTimeSec: number): number => {
      let lo = 0;
      let hi = historyEnd;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (candles[mid].time < targetTimeSec) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return lo;
    };

    const resolveExact1mWickTime = (
      side: 'BSL' | 'SSL',
      targetPrice: number,
      htfStartTime: number,
      periodSec: number
    ): number => {
      if (htfStartTime + periodSec < earliest1mTime) {
        return htfStartTime;
      }
      let bestTime = htfStartTime;
      let bestDiff = Infinity;
      const windowEnd = htfStartTime + periodSec + 60;
      const startIdx = findFirstIndexAtOrAfter(htfStartTime - 60);
      for (let i = startIdx; i < historyEnd; i++) {
        const c = candles[i];
        if (c.time > windowEnd) break;
        const wick = side === 'BSL' ? c.high : c.low;
        const diff = Math.abs(wick - targetPrice);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestTime = c.time;
        }
      }
      if (bestDiff <= eqTolerance * 1.5 && bestTime >= earliest1mTime) {
        return bestTime;
      }
      return htfStartTime;
    };

    // STEP 1: Structural Swing, Equal High/Low (EQH/EQL), & Volume-Wick Heatmap Scan on Recent 1-Minute Wicks
    const minSwingWing = candles.length < 15 ? 1 : 2;
    const swingScanStart = Math.max(minSwingWing, historyEnd - 180);
    for (let i = swingScanStart; i < historyEnd; i++) {
      const curr = candles[i];
      const bodyTop = Math.max(curr.open, curr.close);
      const bodyBot = Math.min(curr.open, curr.close);
      const upperWickRatio = (curr.high - bodyTop) / Math.max(0.05, atr1m);
      const lowerWickRatio = (bodyBot - curr.low) / Math.max(0.05, atr1m);
      const barVolRatio = (curr.volume || avgVol) / Math.max(0.1, avgVol);

      // Swing High (BSL)
      let leftHighSpan = 0;
      for (let l = i - 1; l >= Math.max(0, swingScanStart - 15); l--) {
        if (candles[l].high <= curr.high + 0.001) leftHighSpan++;
        else break;
      }
      let rightHighSpan = 0;
      for (let r = i + 1; r < historyEnd; r++) {
        if (candles[r].high <= curr.high + eqWickCap) rightHighSpan++;
        else break;
      }

      if (leftHighSpan >= minSwingWing && rightHighSpan >= 1) {
        let swept = false;
        let touches = 1;
        let bestH = curr.high;
        let secondTouchTime: number | undefined;
        let clusterVolRatio = barVolRatio + upperWickRatio * 0.85;

        for (let j = i + 1; j < historyEnd - 1; j++) {
          if (candles[j].high > bestH + eqWickCap || candles[j].close > bestH) {
            swept = true;
            break;
          }
          if (
            j - i >= 2 &&
            Math.abs(candles[j].high - bestH) <= eqTolerance &&
            candles[j].high >= candles[j - 1].high
          ) {
            touches++;
            clusterVolRatio += ((candles[j].volume || avgVol) / Math.max(0.1, avgVol)) * 0.65;
            if (!secondTouchTime) secondTouchTime = candles[j].time;
            if (candles[j].high > bestH) bestH = candles[j].high;
          }
        }

        if (!swept) {
          const totalSpan = leftHighSpan + rightHighSpan;
          const tf: TF =
            touches >= 2 && totalSpan >= 10
              ? '15M'
              : totalSpan >= 12 || (leftHighSpan >= 5 && rightHighSpan >= 3)
              ? '15M'
              : touches >= 2
              ? '15M'
              : '5M';
          rawCandidates.push({
            side: 'BSL',
            timeframe: tf,
            price: Number(bestH.toFixed(2)),
            time: curr.time,
            secondTime: secondTouchTime,
            touches,
            isMajorExtreme: false,
            volumeRatio: Number(clusterVolRatio.toFixed(2)),
          });
        }
      }

      // Swing Low (SSL)
      let leftLowSpan = 0;
      for (let l = i - 1; l >= Math.max(0, swingScanStart - 15); l--) {
        if (candles[l].low >= curr.low - 0.001) leftLowSpan++;
        else break;
      }
      let rightLowSpan = 0;
      for (let r = i + 1; r < historyEnd; r++) {
        if (candles[r].low >= curr.low - eqWickCap) rightLowSpan++;
        else break;
      }

      if (leftLowSpan >= minSwingWing && rightLowSpan >= 1) {
        let swept = false;
        let touches = 1;
        let bestL = curr.low;
        let secondTouchTime: number | undefined;
        let clusterVolRatio = barVolRatio + lowerWickRatio * 0.85;

        for (let j = i + 1; j < historyEnd - 1; j++) {
          if (candles[j].low < bestL - eqWickCap || candles[j].close < bestL) {
            swept = true;
            break;
          }
          if (
            j - i >= 2 &&
            Math.abs(candles[j].low - bestL) <= eqTolerance &&
            candles[j].low <= candles[j - 1].low
          ) {
            touches++;
            clusterVolRatio += ((candles[j].volume || avgVol) / Math.max(0.1, avgVol)) * 0.65;
            if (!secondTouchTime) secondTouchTime = candles[j].time;
            if (candles[j].low < bestL) bestL = candles[j].low;
          }
        }

        if (!swept) {
          const totalSpan = leftLowSpan + rightLowSpan;
          const tf: TF =
            touches >= 2 && totalSpan >= 10
              ? '15M'
              : totalSpan >= 12 || (leftLowSpan >= 5 && rightLowSpan >= 3)
              ? '15M'
              : touches >= 2
              ? '15M'
              : '5M';
          rawCandidates.push({
            side: 'SSL',
            timeframe: tf,
            price: Number(bestL.toFixed(2)),
            time: curr.time,
            secondTime: secondTouchTime,
            touches,
            isMajorExtreme: false,
            volumeRatio: Number(clusterVolRatio.toFixed(2)),
          });
        }
      }
    }

    // STEP 2: 1-Hour Session High/Low, 24H High/Low, & Gold Institutional Killzone Sessions (ASIA / LONDON / NY)
    let sessionHigh = -Infinity;
    let sessionHighTime = candles[0].time;
    let sessionLow = Infinity;
    let sessionLowTime = candles[0].time;
    const oneHourStart = Math.max(0, historyEnd - 60);

    for (let i = oneHourStart; i < historyEnd; i++) {
      const c = candles[i];
      if (c.high > sessionHigh) {
        sessionHigh = c.high;
        sessionHighTime = c.time;
      }
      if (c.low < sessionLow) {
        sessionLow = c.low;
        sessionLowTime = c.time;
      }
    }

    if (Number.isFinite(sessionHigh)) {
      rawCandidates.push({
        side: 'BSL',
        timeframe: '1H',
        price: Number(sessionHigh.toFixed(2)),
        time: sessionHighTime,
        touches: 2,
        isMajorExtreme: true,
        customTag: '1H HIGH',
        volumeRatio: 2.4,
      });
    }
    if (Number.isFinite(sessionLow)) {
      rawCandidates.push({
        side: 'SSL',
        timeframe: '1H',
        price: Number(sessionLow.toFixed(2)),
        time: sessionLowTime,
        touches: 2,
        isMajorExtreme: true,
        customTag: '1H LOW',
        volumeRatio: 2.4,
      });
    }

    // Gold Killzones & 24H Day High/Low (when >= 30 bars of intraday history are loaded)
    if (historyEnd >= 30) {
      let dayHigh = -Infinity;
      let dayHighTime = candles[0].time;
      let dayLow = Infinity;
      let dayLowTime = candles[0].time;

      type KillzoneKey = 'ASIA' | 'LONDON' | 'NY';
      const kzStats: Record<
        KillzoneKey,
        { high: number; highTime: number; low: number; lowTime: number; count: number; lastTime: number }
      > = {
        ASIA: { high: -Infinity, highTime: 0, low: Infinity, lowTime: 0, count: 0, lastTime: 0 },
        LONDON: { high: -Infinity, highTime: 0, low: Infinity, lowTime: 0, count: 0, lastTime: 0 },
        NY: { high: -Infinity, highTime: 0, low: Infinity, lowTime: 0, count: 0, lastTime: 0 },
      };

      const latestTimeSec = candles[historyEnd].time;
      const kzCutoffSec = latestTimeSec - 18 * 3600; // Most recent 18 hours of session killzones

      for (let i = 0; i < historyEnd; i++) {
        const c = candles[i];
        if (c.high > dayHigh) {
          dayHigh = c.high;
          dayHighTime = c.time;
        }
        if (c.low < dayLow) {
          dayLow = c.low;
          dayLowTime = c.time;
        }

        if (isGold && c.time >= kzCutoffSec) {
          const utcHour = Math.floor((c.time % 86400) / 3600);
          const kz: KillzoneKey | null =
            utcHour >= 0 && utcHour < 7
              ? 'ASIA'
              : utcHour >= 7 && utcHour < 13
              ? 'LONDON'
              : utcHour >= 13 && utcHour < 20
              ? 'NY'
              : null;
          if (kz) {
            const st = kzStats[kz];
            // Reset bucket if this is a newer day's occurrence of the same session (>6h gap)
            if (st.lastTime > 0 && c.time - st.lastTime > 6 * 3600) {
              st.high = -Infinity;
              st.low = Infinity;
              st.count = 0;
            }
            st.count++;
            st.lastTime = c.time;
            if (c.high > st.high) {
              st.high = c.high;
              st.highTime = c.time;
            }
            if (c.low < st.low) {
              st.low = c.low;
              st.lowTime = c.time;
            }
          }
        }
      }

      if (isGold) {
        const kzLabels: Record<KillzoneKey, { hi: string; lo: string }> = {
          ASIA: { hi: 'ASIA HIGH', lo: 'ASIA LOW' },
          LONDON: { hi: 'LON HIGH', lo: 'LON LOW' },
          NY: { hi: 'NY HIGH', lo: 'NY LOW' },
        };
        for (const kz of ['ASIA', 'LONDON', 'NY'] as const) {
          const st = kzStats[kz];
          if (st.count >= 12) {
            if (Number.isFinite(st.high) && Math.abs(st.high - currentPrice) <= maxActionableDist * 1.8) {
              rawCandidates.push({
                side: 'BSL',
                timeframe: '1H',
                price: Number(st.high.toFixed(2)),
                time: st.highTime,
                touches: 2,
                isMajorExtreme: true,
                customTag: kzLabels[kz].hi,
                sessionTag: kz,
                volumeRatio: 2.9,
              });
            }
            if (Number.isFinite(st.low) && Math.abs(st.low - currentPrice) <= maxActionableDist * 1.8) {
              rawCandidates.push({
                side: 'SSL',
                timeframe: '1H',
                price: Number(st.low.toFixed(2)),
                time: st.lowTime,
                touches: 2,
                isMajorExtreme: true,
                customTag: kzLabels[kz].lo,
                sessionTag: kz,
                volumeRatio: 2.9,
              });
            }
          }
        }
      }

      if (Number.isFinite(dayHigh) && Math.abs(dayHigh - currentPrice) <= maxActionableDist * 2.2) {
        rawCandidates.push({
          side: 'BSL',
          timeframe: '1D',
          price: Number(dayHigh.toFixed(2)),
          time: dayHighTime,
          touches: 3,
          isMajorExtreme: true,
          customTag: '24H HIGH',
          volumeRatio: 3.3,
        });
      }
      if (Number.isFinite(dayLow) && Math.abs(dayLow - currentPrice) <= maxActionableDist * 2.2) {
        rawCandidates.push({
          side: 'SSL',
          timeframe: '1D',
          price: Number(dayLow.toFixed(2)),
          time: dayLowTime,
          touches: 3,
          isMajorExtreme: true,
          customTag: '24H LOW',
          volumeRatio: 3.3,
        });
      }
    }

    // STEP 3: Extract Multi-Timeframe (5M, 15M, 1H, 1D) External Liquidity Pools
    const extractFromTimeframe = (tfCandles: Candle[], tf: TF, periodSec: number) => {
      if (tfCandles.length < 2) return;
      const tfEnd = tfCandles.length - 1;
      const tfAvgVol =
        tfCandles.reduce((acc, c) => acc + Math.max(0.1, c.volume || 1), 0) / tfCandles.length;

      for (let i = 1; i < tfEnd; i++) {
        const prev = tfCandles[i - 1];
        const curr = tfCandles[i];
        const next = tfCandles[i + 1];
        if (!prev || !curr || !next) continue;
        const tfVolRatio = (curr.volume || tfAvgVol) / Math.max(0.1, tfAvgVol);

        if (curr.high >= prev.high && curr.high >= next.high) {
          let swept = false;
          let touches = 1;
          let bestHigh = curr.high;
          let secondTime: number | undefined;
          for (let j = i + 1; j < tfEnd; j++) {
            if (tfCandles[j].high > bestHigh + eqWickCap || tfCandles[j].close > bestHigh) {
              swept = true;
              break;
            }
            if (Math.abs(tfCandles[j].high - bestHigh) <= eqTolerance) {
              touches++;
              if (!secondTime) {
                secondTime = resolveExact1mWickTime('BSL', tfCandles[j].high, tfCandles[j].time, periodSec);
              }
              if (tfCandles[j].high > bestHigh) bestHigh = tfCandles[j].high;
            }
          }
          if (!swept && Math.abs(bestHigh - currentPrice) <= maxActionableDist * (tf === '1D' ? 2.2 : 1.0)) {
            const exactTime = resolveExact1mWickTime('BSL', bestHigh, curr.time, periodSec);
            rawCandidates.push({
              side: 'BSL',
              timeframe: tf,
              price: Number(bestHigh.toFixed(2)),
              time: exactTime,
              secondTime,
              touches,
              isMajorExtreme: false,
              volumeRatio: Number((tfVolRatio + (touches - 1) * 0.6).toFixed(2)),
            });
          }
        }

        if (curr.low <= prev.low && curr.low <= next.low) {
          let swept = false;
          let touches = 1;
          let bestLow = curr.low;
          let secondTime: number | undefined;
          for (let j = i + 1; j < tfEnd; j++) {
            if (tfCandles[j].low < bestLow - eqWickCap || tfCandles[j].close < bestLow) {
              swept = true;
              break;
            }
            if (Math.abs(tfCandles[j].low - bestLow) <= eqTolerance) {
              touches++;
              if (!secondTime) {
                secondTime = resolveExact1mWickTime('SSL', tfCandles[j].low, tfCandles[j].time, periodSec);
              }
              if (tfCandles[j].low < bestLow) bestLow = tfCandles[j].low;
            }
          }
          if (!swept && Math.abs(bestLow - currentPrice) <= maxActionableDist * (tf === '1D' ? 2.2 : 1.0)) {
            const exactTime = resolveExact1mWickTime('SSL', bestLow, curr.time, periodSec);
            rawCandidates.push({
              side: 'SSL',
              timeframe: tf,
              price: Number(bestLow.toFixed(2)),
              time: exactTime,
              secondTime,
              touches,
              isMajorExtreme: false,
              volumeRatio: Number((tfVolRatio + (touches - 1) * 0.6).toFixed(2)),
            });
          }
        }
      }

      // Previous Completed Bar High/Low for 1D (PDH / PDL) and 1H (P1H / P1L)
      if ((tf === '1D' || tf === '1H') && tfEnd >= 1) {
        const prevBar = tfCandles[tfEnd - 1];
        const tagHigh = tf === '1D' ? 'PDH' : 'P1H';
        const tagLow = tf === '1D' ? 'PDL' : 'P1L';
        const distCap = tf === '1D' ? maxActionableDist * 2.5 : maxActionableDist;

        if (Math.abs(prevBar.high - currentPrice) <= distCap) {
          rawCandidates.push({
            side: 'BSL',
            timeframe: tf,
            price: Number(prevBar.high.toFixed(2)),
            time: resolveExact1mWickTime('BSL', prevBar.high, prevBar.time, periodSec),
            touches: 2,
            isMajorExtreme: true,
            customTag: tagHigh,
            volumeRatio: tf === '1D' ? 3.5 : 2.5,
          });
        }
        if (Math.abs(prevBar.low - currentPrice) <= distCap) {
          rawCandidates.push({
            side: 'SSL',
            timeframe: tf,
            price: Number(prevBar.low.toFixed(2)),
            time: resolveExact1mWickTime('SSL', prevBar.low, prevBar.time, periodSec),
            touches: 2,
            isMajorExtreme: true,
            customTag: tagLow,
            volumeRatio: tf === '1D' ? 3.5 : 2.5,
          });
        }
      }
    };

    const recent1mForResample = candles.slice(-360);
    const tf5m =
      this.mtfCandles.tf5m.length >= 3
        ? this.mtfCandles.tf5m
        : this.resampleFrom1m(recent1mForResample, 300);
    const tf15m =
      this.mtfCandles.tf15m.length >= 3
        ? this.mtfCandles.tf15m
        : this.resampleFrom1m(candles, 900);
    const tf1h =
      this.mtfCandles.tf1h.length >= 2
        ? this.mtfCandles.tf1h
        : this.resampleFrom1m(candles, 3600);
    const tf1d = this.mtfCandles.tf1d;

    extractFromTimeframe(tf5m, '5M', 300);
    extractFromTimeframe(tf15m, '15M', 900);
    if (tf1h.length >= 2) extractFromTimeframe(tf1h, '1H', 3600);
    if (tf1d.length >= 2) extractFromTimeframe(tf1d, '1D', 86400);

    // STEP 4: Merge confluent levels & filter out any level already swept by completed 1m bars
    interface MergedPool {
      id: string;
      side: 'BSL' | 'SSL';
      timeframe: TF;
      price: number;
      time: number;
      secondTime?: number;
      touches: number;
      isMajorExtreme: boolean;
      customTag?: string;
      sessionTag?: 'ASIA' | 'LONDON' | 'NY';
      volumeRatio: number;
    }

    const mergedBsl: MergedPool[] = [];
    const mergedSsl: MergedPool[] = [];

    for (const cand of rawCandidates) {
      let sweptIn1m = false;
      const checkStartIdx = findFirstIndexAtOrAfter(cand.time + 60);
      for (let j = checkStartIdx; j < historyEnd - 1; j++) {
        const bar = candles[j];
        if (
          cand.side === 'BSL' &&
          (bar.high > cand.price + eqWickCap || bar.close > cand.price)
        ) {
          sweptIn1m = true;
          break;
        }
        if (
          cand.side === 'SSL' &&
          (bar.low < cand.price - eqWickCap || bar.close < cand.price)
        ) {
          sweptIn1m = true;
          break;
        }
      }
      if (sweptIn1m) continue;

      const targetList = cand.side === 'BSL' ? mergedBsl : mergedSsl;
      const existing = targetList.find((m) => Math.abs(m.price - cand.price) <= eqTolerance);
      if (existing) {
        // Prioritize Higher Timeframes while preserving Gold Killzone session confluence (e.g. ASIA HIGH · 24H)
        if (tfRank[cand.timeframe] > tfRank[existing.timeframe]) {
          const prevSessionTag = existing.sessionTag;
          const prevCustomTag = existing.customTag;
          existing.timeframe = cand.timeframe;
          if (cand.sessionTag) {
            existing.sessionTag = cand.sessionTag;
            existing.customTag = cand.customTag;
          } else if (prevSessionTag && prevCustomTag && cand.customTag) {
            existing.sessionTag = prevSessionTag;
            existing.customTag = `${prevCustomTag} · ${cand.customTag.replace(' HIGH', '').replace(' LOW', '')}`;
          } else if (cand.customTag) {
            existing.customTag = cand.customTag;
          }
        } else if (cand.sessionTag && !existing.sessionTag) {
          existing.sessionTag = cand.sessionTag;
          if (existing.timeframe === '1D' && existing.customTag && cand.customTag) {
            existing.customTag = `${cand.customTag} · ${existing.customTag.replace(' HIGH', '').replace(' LOW', '')}`;
          } else if (cand.customTag) {
            existing.customTag = cand.customTag;
          }
        }
        // Prefer exact in-window 1m candle wick timestamps over off-window timestamps
        if (cand.time >= earliest1mTime && existing.time < earliest1mTime) {
          existing.time = cand.time;
        } else if (cand.time >= earliest1mTime && existing.time >= earliest1mTime) {
          if (cand.time < existing.time) {
            existing.secondTime = existing.time;
            existing.time = cand.time;
          } else if (cand.time > existing.time && !existing.secondTime) {
            existing.secondTime = cand.time;
          }
        }
        if (cand.secondTime && !existing.secondTime) {
          existing.secondTime = cand.secondTime;
        }
        existing.price =
          cand.side === 'BSL'
            ? Math.max(existing.price, cand.price)
            : Math.min(existing.price, cand.price);
        existing.touches = Math.max(existing.touches, cand.touches);
        existing.isMajorExtreme = existing.isMajorExtreme || cand.isMajorExtreme;
        existing.volumeRatio = Number(
          Math.max(existing.volumeRatio, cand.volumeRatio + 0.35).toFixed(2)
        );
        existing.id = `${existing.side}-${existing.price.toFixed(2)}`;
      } else {
        targetList.push({
          id: `${cand.side}-${cand.price.toFixed(2)}`,
          side: cand.side,
          timeframe: cand.timeframe,
          price: cand.price,
          time: cand.time,
          secondTime: cand.secondTime,
          touches: cand.touches,
          isMajorExtreme: cand.isMajorExtreme,
          customTag: cand.customTag,
          sessionTag: cand.sessionTag,
          volumeRatio: cand.volumeRatio,
        });
      }
    }

    /**
     * Computes Institutional Gold Liquidity Heatmap Intensity (42 - 99%) from:
     * 1. Higher-Timeframe Leverage Weight (5M, 15M, 1H, 1D)
     * 2. Equal Highs / Equal Lows (EQH/EQL) Stop-Cluster Stacking & Killzone Sessions
     * 3. Volume & Rejection Wick Concentration at the Pivot
     * 4. Psychological Round-Number Magnet Confluence ($10/$25/$50/$100)
     * 5. Proximity to Live Execution Price
     */
    const computePoolHeatScore = (
      m: MergedPool,
      kind: LiquidityPool['kind'],
      roundBonus: number
    ): number => {
      const baseByTf: Record<TF, number> = {
        '5M': 46,
        '15M': 62,
        '1H': 75,
        '1D': 84,
      };
      const base = baseByTf[m.timeframe];
      const touchBonus = Math.min(16, (Math.max(1, m.touches) - 1) * 8) + (kind === 'EQUAL' ? 6 : 0);
      const sessionBonus = m.sessionTag ? 6 : 0;
      const volBonus = Math.min(14, Math.max(0, Math.round((m.volumeRatio - 0.8) * 6.5)));
      const distRatio = Math.abs(m.price - currentPrice) / Math.max(1.0, atr1m * 6);
      const proximityBonus = distRatio <= 1.0 ? 5 : distRatio <= 2.2 ? 2 : 0;
      return Math.min(
        99,
        Math.max(42, base + touchBonus + sessionBonus + volBonus + roundBonus + proximityBonus)
      );
    };

    const buildLiquidityPool = (m: MergedPool): LiquidityPool => {
      const hasDoubleTouch = Boolean(m.secondTime) || (!m.isMajorExtreme && m.touches >= 2);
      const kind: LiquidityPool['kind'] = hasDoubleTouch
        ? 'EQUAL'
        : m.isMajorExtreme
        ? 'SESSION'
        : 'SWING';
      const strength = tfRank[m.timeframe];
      const { isRound, bonus: roundBonus } = getGoldRoundBonus(m.price);
      const heatScore = computePoolHeatScore(m, kind, roundBonus);
      const heatTier: LiquidityPool['heatTier'] =
        heatScore >= 85 ? 'EXTREME' : heatScore >= 70 ? 'HIGH' : 'MODERATE';

      const detail =
        m.sessionTag && m.customTag
          ? m.customTag
          : kind === 'EQUAL'
          ? `${m.side === 'BSL' ? 'EQH' : 'EQL'} x${Math.max(2, Math.min(4, m.touches))}`
          : m.customTag
          ? m.customTag
          : m.side === 'BSL'
          ? 'SWING HIGH'
          : 'SWING LOW';
      const label = `[${m.timeframe}] ${m.side} · ${detail}`;

      return {
        id: m.id,
        side: m.side,
        timeframe: m.timeframe,
        price: m.price,
        time: m.time,
        secondTime: m.secondTime,
        touches: m.touches,
        kind,
        label,
        strength,
        heatScore,
        heatTier,
        volumeRatio: m.volumeRatio,
        distanceUsd: Number((m.price - currentPrice).toFixed(2)),
        isRoundLevel: isRound,
        sessionTag: m.sessionTag,
      };
    };

    const prevCandle = historyEnd >= 1 ? candles[historyEnd - 1] : currentCandle;
    const recentHigh = Math.max(currentCandle.high, prevCandle.high, currentPrice);
    const recentLow = Math.min(currentCandle.low, prevCandle.low, currentPrice);

    let detectedSweepCandidate: {
      side: 'BSL' | 'SSL';
      timeframe: TF;
      sweptPrice: number;
      sweptLabel: string;
      sweepExtreme: number;
      confirmedRejection: boolean;
      pool: LiquidityPool;
    } | null = null;

    const candidateBslPools: LiquidityPool[] = [];
    for (const m of mergedBsl) {
      if (this.sweptPoolIds.has(m.id)) continue;
      const pool = buildLiquidityPool(m);

      // Did the live candle or just-closed candle sweep above this BSL level?
      if (m.time < currentCandle.time && recentHigh > m.price) {
        const overrun = recentHigh - m.price;
        const isRejection =
          currentPrice <= m.price + eqWickCap && overrun <= maxSweepOverrun;
        const isCleanBreakout = currentPrice > m.price + eqWickCap;

        if (isRejection) {
          this.sweptPoolIds.add(m.id);
          if (
            !detectedSweepCandidate ||
            tfRank[m.timeframe] > tfRank[detectedSweepCandidate.timeframe] ||
            (tfRank[m.timeframe] === tfRank[detectedSweepCandidate.timeframe] &&
              pool.heatScore > detectedSweepCandidate.pool.heatScore)
          ) {
            detectedSweepCandidate = {
              side: 'BSL',
              timeframe: m.timeframe,
              sweptPrice: m.price,
              sweptLabel: pool.label,
              sweepExtreme: recentHigh,
              confirmedRejection: currentPrice < m.price,
              pool,
            };
          }
          continue;
        } else if (isCleanBreakout) {
          this.sweptPoolIds.add(m.id);
          continue;
        }
      }

      if (m.price >= currentPrice + minPoolDistance) {
        candidateBslPools.push(pool);
      }
    }

    const candidateSslPools: LiquidityPool[] = [];
    for (const m of mergedSsl) {
      if (this.sweptPoolIds.has(m.id)) continue;
      const pool = buildLiquidityPool(m);

      // Did the live candle or just-closed candle sweep below this SSL level?
      if (m.time < currentCandle.time && recentLow < m.price) {
        const overrun = m.price - recentLow;
        const isRejection =
          currentPrice >= m.price - eqWickCap && overrun <= maxSweepOverrun;
        const isCleanBreakout = currentPrice < m.price - eqWickCap;

        if (isRejection) {
          this.sweptPoolIds.add(m.id);
          if (
            !detectedSweepCandidate ||
            tfRank[m.timeframe] > tfRank[detectedSweepCandidate.timeframe] ||
            (tfRank[m.timeframe] === tfRank[detectedSweepCandidate.timeframe] &&
              pool.heatScore > detectedSweepCandidate.pool.heatScore)
          ) {
            detectedSweepCandidate = {
              side: 'SSL',
              timeframe: m.timeframe,
              sweptPrice: m.price,
              sweptLabel: pool.label,
              sweepExtreme: recentLow,
              confirmedRejection: currentPrice > m.price,
              pool,
            };
          }
          continue;
        } else if (isCleanBreakout) {
          this.sweptPoolIds.add(m.id);
          continue;
        }
      }

      if (m.price <= currentPrice - minPoolDistance) {
        candidateSslPools.push(pool);
      }
    }

    // Sort BSL ascending (nearest above currentPrice first) & SSL descending (nearest below currentPrice first)
    candidateBslPools.sort((a, b) => a.price - b.price);
    candidateSslPools.sort((a, b) => b.price - a.price);

    // De-clutter closely spaced levels: keep highest Heatmap Density / visible wick / Killzone confluence
    const activeBslPools: LiquidityPool[] = [];
    for (const pool of candidateBslPools) {
      if (
        activeBslPools.length === 0 ||
        pool.price - activeBslPools[activeBslPools.length - 1].price >= minLevelSpacing
      ) {
        activeBslPools.push(pool);
      } else {
        const prev = activeBslPools[activeBslPools.length - 1];
        const poolInWindow = pool.time >= earliest1mTime ? 1 : 0;
        const prevInWindow = prev.time >= earliest1mTime ? 1 : 0;
        if (
          pool.sessionTag ||
          pool.kind === 'EQUAL' ||
          poolInWindow > prevInWindow ||
          (poolInWindow === prevInWindow && pool.heatScore > prev.heatScore)
        ) {
          activeBslPools[activeBslPools.length - 1] = pool;
        }
      }
    }

    const activeSslPools: LiquidityPool[] = [];
    for (const pool of candidateSslPools) {
      if (
        activeSslPools.length === 0 ||
        activeSslPools[activeSslPools.length - 1].price - pool.price >= minLevelSpacing
      ) {
        activeSslPools.push(pool);
      } else {
        const prev = activeSslPools[activeSslPools.length - 1];
        const poolInWindow = pool.time >= earliest1mTime ? 1 : 0;
        const prevInWindow = prev.time >= earliest1mTime ? 1 : 0;
        if (
          pool.sessionTag ||
          pool.kind === 'EQUAL' ||
          poolInWindow > prevInWindow ||
          (poolInWindow === prevInWindow && pool.heatScore > prev.heatScore)
        ) {
          activeSslPools[activeSslPools.length - 1] = pool;
        }
      }
    }

    // Ensure at least 1 BSL above and 1 SSL below if price breaks into all-time discovery
    if (activeBslPools.length === 0) {
      const roundStep = isGold ? 5.0 : 100;
      const rawTarget = currentPrice + Math.max(atr1m * 2.5, isGold ? 2.2 : 55);
      const nextRound = Math.ceil(rawTarget / roundStep) * roundStep;
      const projectedBsl = Number(
        (nextRound - currentPrice > atr1m * 5 ? rawTarget : nextRound).toFixed(2)
      );
      activeBslPools.push({
        id: `BSL-HTF-${projectedBsl.toFixed(2)}`,
        side: 'BSL',
        timeframe: '1H',
        price: projectedBsl,
        time: candles[Math.max(0, candles.length - 15)].time,
        touches: 2,
        kind: 'SESSION',
        label: '[1H] BSL · PSYCH LEVEL',
        strength: 3,
        heatScore: 82,
        heatTier: 'HIGH',
        volumeRatio: 2.0,
        distanceUsd: Number((projectedBsl - currentPrice).toFixed(2)),
        isRoundLevel: true,
      });
    }

    if (activeSslPools.length === 0) {
      const roundStep = isGold ? 5.0 : 100;
      const rawTarget = currentPrice - Math.max(atr1m * 2.5, isGold ? 2.2 : 55);
      const nextRound = Math.floor(rawTarget / roundStep) * roundStep;
      const projectedSsl = Number(
        (currentPrice - nextRound > atr1m * 5 ? rawTarget : nextRound).toFixed(2)
      );
      activeSslPools.push({
        id: `SSL-HTF-${projectedSsl.toFixed(2)}`,
        side: 'SSL',
        timeframe: '1H',
        price: projectedSsl,
        time: candles[Math.max(0, candles.length - 15)].time,
        touches: 2,
        kind: 'SESSION',
        label: '[1H] SSL · PSYCH LEVEL',
        strength: 3,
        heatScore: 82,
        heatTier: 'HIGH',
        volumeRatio: 2.0,
        distanceUsd: Number((projectedSsl - currentPrice).toFixed(2)),
        isRoundLevel: true,
      });
    }

    // Select the 3 closest unswept BSL pools above and 3 closest unswept SSL pools below
    const selectTopPools = (list: LiquidityPool[]): LiquidityPool[] => {
      if (list.length <= 3) return list;
      const selected: LiquidityPool[] = list.slice(0, 3);
      for (const tf of ['1H', '1D'] as const) {
        if (!selected.some((p) => p.timeframe === tf)) {
          const match = list.find((p) => p.timeframe === tf);
          if (match) selected.push(match);
        }
      }
      return selected;
    };

    let topBsl = selectTopPools(activeBslPools);
    let topSsl = selectTopPools(activeSslPools);

    // Gold Volume-Weighted Trapped-Participant Intensity Overlay
    if (isGoldSymbol(symbol)) {
      const combinedWeighted = applyXauusdVolumeWeighting(
        [...topBsl, ...topSsl],
        candles,
        atr1m,
        avgVol
      );
      topBsl = combinedWeighted.filter((p) => p.side === 'BSL');
      topSsl = combinedWeighted.filter((p) => p.side === 'SSL');
      if (detectedSweepCandidate) {
        const [weightedSwept] = applyXauusdVolumeWeighting(
          [detectedSweepCandidate.pool],
          candles,
          atr1m,
          avgVol
        );
        if (weightedSwept) {
          detectedSweepCandidate.pool = weightedSwept;
        }
      }
    }

    const nearestBsl = topBsl[0] || null;
    const nearestSsl = topSsl[0] || null;

    // Pick opposing HTF liquidity pool (Draw on Liquidity) for Take Profit 2
    const pickOptimalTakeProfit = (isLong: boolean, entry: number, riskAmt: number): number => {
      const minTargetDist = Math.max(riskAmt * 1.6, isGold ? 1.8 : 45);
      const candidates = isLong ? topBsl : topSsl;
      for (const p of candidates) {
        if (Math.abs(p.price - entry) >= minTargetDist) {
          return p.price;
        }
      }
      if (candidates.length > 0) {
        return candidates[candidates.length - 1].price;
      }
      return isLong
        ? Number((entry + Math.max(minTargetDist, atr1m * 3.5)).toFixed(2))
        : Number((entry - Math.max(minTargetDist, atr1m * 3.5)).toFixed(2));
    };

    const computeTp1 = (isLong: boolean, entry: number, riskAmt: number, tp2: number): number => {
      const fullReward = Math.abs(tp2 - entry);
      const target1Dist = Math.min(fullReward * 0.65, Math.max(riskAmt * 1.5, fullReward * 0.48));
      const rawTp1 = isLong ? entry + target1Dist : entry - target1Dist;
      return Number(rawTp1.toFixed(2));
    };

    const scoreSweepSetup = (
      isLong: boolean,
      pool: LiquidityPool,
      confirmedRejection: boolean,
      rr: number,
      overrun: number
    ): { confidence: number; grade: 'A+' | 'A' | 'B'; orderFlowAligned: boolean; reasons: string[] } => {
      const orderFlowAligned =
        net3sDelta !== 0 ? (isLong ? net3sDelta > 0 : net3sDelta < 0) : false;
      const htfBonus: Record<TF, number> = { '5M': 6, '15M': 11, '1H': 15, '1D': 19 };
      const cleanWickBonus = overrun >= (isGold ? 0.15 : 5) && overrun <= maxSweepOverrun * 0.8 ? 6 : 2;
      const whaleTrapBonus = pool.whaleTrapped ? 6 : (pool.trappedIntensity || 0) >= 58 ? 3 : 0;
      let score =
        Math.round(pool.heatScore * 0.44) +
        htfBonus[pool.timeframe] +
        (confirmedRejection ? 14 : 5) +
        (orderFlowAligned ? 10 : 0) +
        (rr >= 2.0 ? 8 : rr >= 1.5 ? 4 : 0) +
        (pool.kind === 'EQUAL' || pool.sessionTag ? 5 : 0) +
        whaleTrapBonus +
        cleanWickBonus;
      score = clamp(score, 48, 99);
      const grade: 'A+' | 'A' | 'B' = score >= 84 ? 'A+' : score >= 70 ? 'A' : 'B';

      const reasons: string[] = [];
      if (pool.sessionTag) {
        reasons.push(`${pool.sessionTag} Killzone Sweep`);
      } else if (pool.kind === 'EQUAL') {
        reasons.push(`${pool.timeframe} ${pool.side === 'BSL' ? 'EQH' : 'EQL'} Cluster`);
      } else {
        reasons.push(`${pool.timeframe} ${pool.side} Sweep`);
      }
      if (pool.whaleTrapped) reasons.push(`Whale Trap (${pool.volumeMultiple || 4}x Vol)`);
      if (confirmedRejection) reasons.push('Wick Reclaim');
      if (pool.isRoundLevel) reasons.push('Round Level');
      if (orderFlowAligned) reasons.push('CVD Aligned');
      if (rr >= 2.0) reasons.push(`${rr.toFixed(1)}R Draw`);

      return { confidence: score, grade, orderFlowAligned, reasons: reasons.slice(0, 4) };
    };

    // Construct or maintain the active Liquidity Sweep Entry Setup
    let activeSweep: LiquiditySweepSetup | null = null;

    if (this.manualSweepDrill && now < this.manualSweepDrill.until) {
      activeSweep = this.manualSweepDrill.setup;
    } else if (detectedSweepCandidate) {
      const isLong = detectedSweepCandidate.side === 'SSL';
      const entryPrice = Number(currentPrice.toFixed(2));
      const stopLoss = isLong
        ? Number((detectedSweepCandidate.sweepExtreme - slBuffer).toFixed(2))
        : Number((detectedSweepCandidate.sweepExtreme + slBuffer).toFixed(2));
      const risk = Math.max(0.05, Math.abs(entryPrice - stopLoss));
      const takeProfit2 = pickOptimalTakeProfit(isLong, entryPrice, risk);
      const takeProfit1 = computeTp1(isLong, entryPrice, risk, takeProfit2);
      const reward = Math.max(0.1, Math.abs(takeProfit2 - entryPrice));
      const rr = Number((reward / risk).toFixed(1));
      const overrun = Math.abs(detectedSweepCandidate.sweepExtreme - detectedSweepCandidate.sweptPrice);
      const bandPad = isGold ? clamp(atr1m * 0.25, 0.18, 0.55) : 8.0;
      const entryZoneLow = Number(
        (isLong
          ? Math.min(detectedSweepCandidate.sweptPrice, entryPrice)
          : entryPrice - bandPad
        ).toFixed(2)
      );
      const entryZoneHigh = Number(
        (isLong
          ? entryPrice + bandPad
          : Math.max(detectedSweepCandidate.sweptPrice, entryPrice)
        ).toFixed(2)
      );

      const scored = scoreSweepSetup(
        isLong,
        detectedSweepCandidate.pool,
        detectedSweepCandidate.confirmedRejection,
        rr,
        overrun
      );

      activeSweep = {
        direction: isLong ? 'LONG' : 'SHORT',
        sweptSide: detectedSweepCandidate.side,
        timeframe: detectedSweepCandidate.timeframe,
        sweptPrice: detectedSweepCandidate.sweptPrice,
        sweptLabel: detectedSweepCandidate.sweptLabel,
        sweepExtreme: Number(detectedSweepCandidate.sweepExtreme.toFixed(2)),
        entryPrice,
        entryZoneLow,
        entryZoneHigh,
        stopLoss,
        takeProfit: takeProfit2,
        takeProfit1,
        takeProfit2,
        riskReward: rr,
        confirmedRejection: detectedSweepCandidate.confirmedRejection,
        orderFlowAligned: scored.orderFlowAligned,
        confidence: scored.confidence,
        grade: scored.grade,
        reasons: scored.reasons,
        timestamp: now,
      };
      this.lastActiveSweep = activeSweep;
    } else if (this.lastActiveSweep && now - this.lastActiveSweep.timestamp < 35000) {
      const prev = this.lastActiveSweep;
      const invalidated =
        prev.direction === 'LONG'
          ? currentPrice <= prev.stopLoss ||
            currentPrice >= prev.takeProfit ||
            currentPrice < prev.sweptPrice - eqWickCap
          : currentPrice >= prev.stopLoss ||
            currentPrice <= prev.takeProfit ||
            currentPrice > prev.sweptPrice + eqWickCap;
      if (!invalidated) {
        const isLong = prev.direction === 'LONG';
        const risk = Math.max(0.05, Math.abs(currentPrice - prev.stopLoss));
        const updatedTp2 = pickOptimalTakeProfit(isLong, currentPrice, risk);
        const updatedTp1 = computeTp1(isLong, currentPrice, risk, updatedTp2);
        const reward = Math.max(0.1, Math.abs(updatedTp2 - currentPrice));
        const flowAligned =
          net3sDelta !== 0 ? (isLong ? net3sDelta > 0 : net3sDelta < 0) : prev.orderFlowAligned;
        activeSweep = {
          ...prev,
          entryPrice: Number(currentPrice.toFixed(2)),
          takeProfit: updatedTp2,
          takeProfit1: updatedTp1,
          takeProfit2: updatedTp2,
          riskReward: Number((reward / risk).toFixed(1)),
          confirmedRejection: isLong
            ? currentPrice >= prev.sweptPrice
            : currentPrice <= prev.sweptPrice,
          orderFlowAligned: flowAligned,
        };
      } else {
        this.lastActiveSweep = null;
      }
    }

    // Pre-Sweep Magnet Approach Alert (arms trader BEFORE Gold sweeps a high-heat pool!)
    let approachingPool: LiquidityApproachAlert | null = null;
    if (!activeSweep) {
      const approachRadius = Math.max(atr1m * 1.85, isGold ? 1.55 : 42.0);
      const imminentRadius = Math.max(atr1m * 0.65, isGold ? 0.55 : 16.0);
      const bslDist = nearestBsl ? Math.abs(nearestBsl.price - currentPrice) : Infinity;
      const sslDist = nearestSsl ? Math.abs(currentPrice - nearestSsl.price) : Infinity;

      const pickPool =
        bslDist <= sslDist
          ? nearestBsl && bslDist <= approachRadius && nearestBsl.heatScore >= 60
            ? { pool: nearestBsl, dist: bslDist }
            : nearestSsl && sslDist <= approachRadius && nearestSsl.heatScore >= 60
            ? { pool: nearestSsl, dist: sslDist }
            : null
          : nearestSsl && sslDist <= approachRadius && nearestSsl.heatScore >= 60
          ? { pool: nearestSsl, dist: sslDist }
          : nearestBsl && bslDist <= approachRadius && nearestBsl.heatScore >= 60
          ? { pool: nearestBsl, dist: bslDist }
          : null;

      if (pickPool) {
        approachingPool = {
          pool: pickPool.pool,
          distanceUsd: Number(pickPool.dist.toFixed(2)),
          expectedDirection: pickPool.pool.side === 'SSL' ? 'LONG' : 'SHORT',
          urgency: pickPool.dist <= imminentRadius ? 'IMMINENT' : 'APPROACHING',
        };
      }
    }

    // Determine Institutional Draw-on-Liquidity Bias
    let bias: LiquidityState['bias'] = 'NEUTRAL';
    if (activeSweep) {
      bias = activeSweep.direction === 'LONG' ? 'BULLISH' : 'BEARISH';
    } else if (nearestBsl && nearestSsl) {
      const bslPull = nearestBsl.heatScore / Math.max(0.5, Math.abs(nearestBsl.price - currentPrice));
      const sslPull = nearestSsl.heatScore / Math.max(0.5, Math.abs(currentPrice - nearestSsl.price));
      if (bslPull > sslPull * 1.25) bias = 'BULLISH';
      else if (sslPull > bslPull * 1.25) bias = 'BEARISH';
    }

    const finalPools = [...topBsl, ...topSsl];
    let peakTrappedPool: LiquidityPool | null = null;
    if (isGoldSymbol(symbol) && finalPools.length > 0) {
      peakTrappedPool = finalPools.reduce<LiquidityPool | null>((best, p) => {
        if (!best) return p;
        const pScore = p.trappedIntensity ?? 0;
        const bScore = best.trappedIntensity ?? 0;
        if (pScore !== bScore) return pScore > bScore ? p : best;
        return (p.volumeMultiple ?? 0) > (best.volumeMultiple ?? 0) ? p : best;
      }, null);
    }

    const result: LiquidityState = {
      pools: finalPools,
      nearestBsl,
      nearestSsl,
      peakTrappedPool,
      activeSweep,
      approachingPool,
      atr1m,
      bias,
      sweptCount: this.sweptPoolIds.size,
    };

    if (!activeSweep) {
      this.cachedStateKey = fastKey;
      this.cachedStateResult = result;
    } else {
      this.cachedStateKey = '';
      this.cachedStateResult = null;
    }

    return result;
  }
}

