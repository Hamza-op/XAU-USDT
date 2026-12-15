import { Candle, BookTicker, GoldVenueId, MarketSymbol, MultiTimeframeCandles, isGoldSymbol } from '../types/terminal';
import { computeOrderBookLeadPrice, ExtremeTickGlitchGuard, isValidBboSpread } from './engine';

/**
 * Zero-allocation fast integer extractor for high-frequency Binance WebSocket frames.
 * Avoids JSON.parse() object allocation on every frame.
 */
export function fastExtractInt(raw: string, token: string): number {
  const idx = raw.indexOf(token);
  if (idx === -1) return 0;
  let i = idx + token.length;
  const len = raw.length;
  let val = 0;
  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      val = val * 10 + (code - 48);
      i++;
    } else {
      break;
    }
  }
  return val;
}

/**
 * Zero-allocation quoted float extractor (e.g. `"p":"79865.12000000"`).
 * Parses IEEE-754 decimal directly from character codes without allocating substrings via slice().
 */
export function fastExtractQuotedFloat(raw: string, token: string, startIdx: number = 0): number {
  const idx = raw.indexOf(token, startIdx);
  if (idx === -1) return 0;
  let i = idx + token.length;
  const len = raw.length;
  let intPart = 0;
  let fracPart = 0;
  let fracDiv = 1;
  let inFrac = false;

  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      const digit = code - 48;
      if (inFrac) {
        fracPart = fracPart * 10 + digit;
        fracDiv *= 10;
      } else {
        intPart = intPart * 10 + digit;
      }
      i++;
    } else if (code === 46 && !inFrac) {
      inFrac = true;
      i++;
    } else {
      break;
    }
  }
  return intPart + fracPart / fracDiv;
}

/**
 * Zero-allocation signed/unsigned float parser starting at an exact character index.
 */
function parseFloatAt(raw: string, startIdx: number, limit: number): number {
  let i = startIdx;
  let neg = false;
  if (i < limit && raw.charCodeAt(i) === 45) {
    neg = true;
    i++;
  }
  let intPart = 0;
  let fracPart = 0;
  let fracDiv = 1;
  let inFrac = false;

  while (i < limit) {
    const code = raw.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      const digit = code - 48;
      if (inFrac) {
        fracPart = fracPart * 10 + digit;
        fracDiv *= 10;
      } else {
        intPart = intPart * 10 + digit;
      }
      i++;
    } else if (code === 46 && !inFrac) {
      inFrac = true;
      i++;
    } else {
      break;
    }
  }
  const val = intPart + fracPart / fracDiv;
  return neg ? -val : val;
}

const EXP_WEIGHTS_L5: readonly number[] = [
  Math.exp(-0.55 * 0),
  Math.exp(-0.55 * 1),
  Math.exp(-0.55 * 2),
  Math.exp(-0.55 * 3),
  Math.exp(-0.55 * 4),
];

const EXP_WEIGHTS_L20: readonly number[] = Array.from({ length: 20 }, (_, k) =>
  Math.exp(-0.25 * k)
);

/**
 * Fast L5 depth side extractor for Binance `"b":[["p","q"],...]` / `"a":[["p","q"],...]`.
 * Extracts [price, qty] tuples, unweighted sum, and exp(-0.55*k) weighted sum without JSON.parse().
 */
function fastExtractDepthLevels5(
  raw: string,
  sideStartIdx: number
): { levels: [number, number][]; totalQty: number; weightedQty: number } {
  const levels: [number, number][] = [];
  if (sideStartIdx < 0) return { levels, totalQty: 0, weightedQty: 0 };
  const endBracket = raw.indexOf(']]', sideStartIdx);
  const limit = endBracket !== -1 ? endBracket : Math.min(raw.length, sideStartIdx + 320);
  // sideStartIdx points at `"b":[["` or `"a":[["` (+7 is first char of level-0 price)
  let pos = sideStartIdx + 7;
  let totalQty = 0;
  let weightedQty = 0;

  for (let lvl = 0; lvl < 5 && pos < limit; lvl++) {
    const p = parseFloatAt(raw, pos, limit);
    const qtySep = raw.indexOf('","', pos);
    if (qtySep === -1 || qtySep >= limit) break;
    const q = parseFloatAt(raw, qtySep + 3, limit);
    if (p > 0 && q > 0) {
      levels.push([p, q]);
      totalQty += q;
      weightedQty += q * EXP_WEIGHTS_L5[lvl];
    }
    const nextPair = raw.indexOf('],["', qtySep + 3);
    if (nextPair === -1 || nextPair >= limit) break;
    pos = nextPair + 4;
  }
  return { levels, totalQty, weightedQty };
}

/**
 * Zero-allocation exp(-0.25*k) weighted 20-level depth accumulator for `xauusdt@depth20@100ms`.
 */
function fastWeightedDepthSum20(raw: string, sideStartIdx: number): number {
  if (sideStartIdx < 0) return 0;
  const endBracket = raw.indexOf(']]', sideStartIdx);
  const limit = endBracket !== -1 ? endBracket : Math.min(raw.length, sideStartIdx + 1400);
  let pos = sideStartIdx + 7;
  let weightedQty = 0;

  for (let lvl = 0; lvl < 20 && pos < limit; lvl++) {
    const qtySep = raw.indexOf('","', pos);
    if (qtySep === -1 || qtySep >= limit) break;
    const q = parseFloatAt(raw, qtySep + 3, limit);
    if (q > 0) {
      weightedQty += q * EXP_WEIGHTS_L20[lvl];
    }
    const nextPair = raw.indexOf('],["', qtySep + 3);
    if (nextPair === -1 || nextPair >= limit) break;
    pos = nextPair + 4;
  }
  return weightedQty;
}

/**
 * Zero-allocation parser for Binance `xauusdt@depth20@100ms` frames.
 * Computes exp(-0.25*k) weighted 20-level order-book imbalance without JSON.parse() or array allocations.
 */
export function parseFastDepth20Frame(raw: string): {
  l20Imb: number;
  bidWeight20: number;
  askWeight20: number;
  timeMs: number;
} | null {
  const bIdx = raw.indexOf('"b":[["');
  if (bIdx === -1) return null;
  const aIdx = raw.indexOf('"a":[["');
  if (aIdx === -1) return null;
  const bidWeight20 = fastWeightedDepthSum20(raw, bIdx);
  const askWeight20 = fastWeightedDepthSum20(raw, aIdx);
  const denom = bidWeight20 + askWeight20;
  if (denom <= 0) return null;
  const timeMs = fastExtractInt(raw, '"T":') || fastExtractInt(raw, '"E":') || clockCalibrator.getServerNow();
  return {
    l20Imb: (bidWeight20 - askWeight20) / denom,
    bidWeight20,
    askWeight20,
    timeMs,
  };
}

/**
 * Zero-allocation parser for Binance `/market/ws/xauusdt@markPrice@1s` frames.
 */
export function parseFastMarkPriceFrame(raw: string): {
  markPrice: number;
  indexPrice: number;
  fundingRate: number;
  timeMs: number;
} | null {
  const markPrice = fastExtractQuotedFloat(raw, '"p":"');
  const indexPrice = fastExtractQuotedFloat(raw, '"i":"');
  if (markPrice <= 0 || indexPrice <= 0) return null;
  const rIdx = raw.indexOf('"r":"');
  const fundingRate = rIdx !== -1 ? parseFloatAt(raw, rIdx + 5, raw.length) : 0;
  const timeMs = fastExtractInt(raw, '"E":') || clockCalibrator.getServerNow();
  return { markPrice, indexPrice, fundingRate, timeMs };
}

function roundCents(val: number): number {
  return Math.round(val * 100) / 100;
}

function roundMilli(val: number): number {
  return Math.round(val * 1000) / 1000;
}

/**
 * High-precision Exchange Clock Synchronizer that races direct Tokyo `wss://ws-fapi.binance.com/ws-fapi/v1`
 * JSON-RPC `time` (~156-165ms RTT) alongside REST endpoints and reports honest one-way wire latency.
 */
export class ClockCalibrator {
  private clockSkewMs: number = 0;
  private minObservedDeltaMs: number = Infinity;
  private lastRelaxLocalMs: number = 0;
  private lastTickCalibratedMs: number = 0;
  private lastPingRttMs: number = 75;
  private isCalibrated: boolean = false;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private wsFapi: WebSocket | null = null;
  private wsFapiOpening: Promise<WebSocket> | null = null;
  private wsFapiReqCounter: number = 0;
  private wsFapiPending = new Map<
    string,
    {
      resolve: (val: { result: Record<string, unknown>; rtt: number }) => void;
      reject: (err: Error) => void;
      t0: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private closeWsFapi(): void {
    const ws = this.wsFapi;
    this.wsFapi = null;
    this.wsFapiOpening = null;
    for (const [, pending] of this.wsFapiPending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('ws-fapi closed'));
    }
    this.wsFapiPending.clear();
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000);
        }
      } catch {}
    }
  }

  private getOrOpenWsFapi(timeoutMs: number = 2800): Promise<WebSocket> {
    if (typeof WebSocket === 'undefined') {
      return Promise.reject(new Error('WebSocket unavailable'));
    }
    if (this.wsFapi && this.wsFapi.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.wsFapi);
    }
    if (this.wsFapiOpening) {
      return this.wsFapiOpening;
    }

    this.wsFapiOpening = new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket('wss://ws-fapi.binance.com/ws-fapi/v1');
      } catch (err) {
        this.wsFapiOpening = null;
        reject(err instanceof Error ? err : new Error('ws-fapi init failed'));
        return;
      }

      const openTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.wsFapiOpening = null;
        if (this.wsFapi === ws) this.wsFapi = null;
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close(1000);
        } catch {}
        reject(new Error('ws-fapi open timeout'));
      }, timeoutMs);

      this.wsFapi = ws;

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(openTimer);
        this.wsFapiOpening = null;
        resolve(ws);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data);
          const id = typeof msg?.id === 'string' ? msg.id : '';
          const entry = this.wsFapiPending.get(id);
          if (!entry) return;
          this.wsFapiPending.delete(id);
          clearTimeout(entry.timer);
          if (msg.status === 200 && msg.result && typeof msg.result === 'object') {
            entry.resolve({
              result: msg.result as Record<string, unknown>,
              rtt: performance.now() - entry.t0,
            });
          } else {
            entry.reject(new Error('ws-fapi non-200'));
          }
        } catch {}
      };

      const handleDrop = () => {
        clearTimeout(openTimer);
        if (this.wsFapi === ws) this.wsFapi = null;
        this.wsFapiOpening = null;
        for (const [, pending] of this.wsFapiPending) {
          clearTimeout(pending.timer);
          pending.reject(new Error('ws-fapi disconnected'));
        }
        this.wsFapiPending.clear();
        if (!settled) {
          settled = true;
          reject(new Error('ws-fapi error'));
        }
      };

      ws.onerror = handleDrop;
      ws.onclose = handleDrop;
    });

    return this.wsFapiOpening;
  }

  /**
   * Sends a direct Tokyo JSON-RPC request over `wss://ws-fapi.binance.com/ws-fapi/v1`
   * measuring pure post-handshake 1-RTT (`t1 - t0`). Auto-closes when ClockCalibrator is not running persistently.
   */
  public async requestWsFapi(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs: number = 2200
  ): Promise<{ result: Record<string, unknown>; rtt: number }> {
    const ws = await this.getOrOpenWsFapi(timeoutMs);
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error('ws-fapi not open');
    }
    const id = `f${++this.wsFapiReqCounter}`;
    try {
      return await new Promise<{ result: Record<string, unknown>; rtt: number }>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.wsFapiPending.delete(id);
          reject(new Error('ws-fapi rpc timeout'));
        }, timeoutMs);
        const t0 = performance.now();
        this.wsFapiPending.set(id, { resolve, reject, t0, timer });
        try {
          ws.send(JSON.stringify(params ? { id, method, params } : { id, method }));
        } catch (err) {
          clearTimeout(timer);
          this.wsFapiPending.delete(id);
          reject(err instanceof Error ? err : new Error('ws-fapi send failed'));
        }
      });
    } finally {
      if (this.intervalId === null && this.wsFapiPending.size === 0) {
        this.closeWsFapi();
      }
    }
  }

  private applySyncProbe(serverTime: number, rtt: number, preferDirectWs: boolean): void {
    const wsTransportFloor = Math.max(5, Math.min(250, Math.round(rtt * 0.5)));
    if (
      preferDirectWs ||
      !this.isCalibrated ||
      wsTransportFloor < this.lastPingRttMs ||
      Date.now() - this.lastTickCalibratedMs > 10000
    ) {
      this.lastPingRttMs = wsTransportFloor;
      if (Number.isFinite(this.minObservedDeltaMs) && Date.now() - this.lastTickCalibratedMs <= 10000) {
        this.clockSkewMs = this.minObservedDeltaMs - this.lastPingRttMs;
      } else {
        this.clockSkewMs = Date.now() - (serverTime + wsTransportFloor);
      }
      this.isCalibrated = true;
    }
  }

  public async sync(): Promise<void> {
    const endpoints = [
      'https://fapi.binance.com/fapi/v1/time',
      'https://data-api.binance.vision/api/v3/time',
      'https://api.binance.com/api/v3/time',
    ];

    const probeWsFapi = async () => {
      const { result, rtt } = await this.requestWsFapi('time', undefined, 2600);
      const serverTime = Number(result.serverTime);
      if (!serverTime || serverTime <= 0) throw new Error('Invalid ws-fapi serverTime');
      return { serverTime, rtt, isDirectWs: true };
    };

    const probeEndpoint = async (url: string) => {
      const t0 = performance.now();
      const res = await fetch(url, { cache: 'no-store' });
      const t1 = performance.now();
      if (!res.ok) throw new Error('Non-200');
      const data = await res.json();
      const serverTime = Number(data.serverTime);
      if (!serverTime || serverTime <= 0) throw new Error('Invalid serverTime');
      return { serverTime, rtt: t1 - t0, isDirectWs: false };
    };

    const wsPromise = probeWsFapi();
    // If REST wins cold start before ws-fapi TLS finishes, let ws-fapi still refine to true direct Tokyo RTT
    wsPromise
      .then((wsRes) => {
        this.applySyncProbe(wsRes.serverTime, wsRes.rtt, true);
      })
      .catch(() => {});

    try {
      const fastest = await Promise.any([wsPromise, ...endpoints.map((u) => probeEndpoint(u))]);
      this.applySyncProbe(fastest.serverTime, fastest.rtt, fastest.isDirectWs);
    } catch {
      // Retain existing calibration
    }
  }

  public start(): void {
    this.sync();
    if (this.intervalId) clearInterval(this.intervalId);
    this.intervalId = setInterval(() => this.sync(), 20000);
  }

  public stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.closeWsFapi();
  }

  public getServerNow(): number {
    return Date.now() - this.clockSkewMs;
  }

  public getLastTransportFloorMs(): number {
    return this.lastPingRttMs;
  }

  public getClockSkewMs(): number {
    return this.clockSkewMs;
  }

  /**
   * Syncs Worker-computed clock calibration into the main-thread instance without running duplicate probes.
   */
  public applyExternalCalibration(clockSkewMs: number, transportFloorMs: number): void {
    if (Number.isFinite(clockSkewMs)) {
      this.clockSkewMs = clockSkewMs;
      this.isCalibrated = true;
    }
    if (Number.isFinite(transportFloorMs) && transportFloorMs > 0) {
      this.lastPingRttMs = Math.max(5, Math.min(250, Math.round(transportFloorMs)));
    }
  }

  public getCalibratedLatency(exchangeTimeMs: number): number {
    if (!exchangeTimeMs || exchangeTimeMs <= 0) return this.lastPingRttMs;

    const localNow = Date.now();
    this.lastTickCalibratedMs = localNow;
    const rawDelta = localNow - exchangeTimeMs;

    // Track rolling minimum one-way packet delta (NTP/PTP clock offset estimator)
    if (
      rawDelta < this.minObservedDeltaMs ||
      rawDelta - this.minObservedDeltaMs > 800 ||
      !Number.isFinite(this.minObservedDeltaMs)
    ) {
      this.minObservedDeltaMs = rawDelta;
      this.lastRelaxLocalMs = localNow;
    } else if (localNow - this.lastRelaxLocalMs >= 500) {
      // Time-gated relaxation (1ms/sec max) so 100Hz+ ticks never artificially drift clockSkewMs
      this.minObservedDeltaMs += 0.5;
      this.lastRelaxLocalMs = localNow;
    }

    this.clockSkewMs = this.minObservedDeltaMs - this.lastPingRttMs;
    this.isCalibrated = true;

    const jitterMs = Math.max(0, Math.round(rawDelta - this.minObservedDeltaMs));
    return Math.min(400, this.lastPingRttMs + jitterMs);
  }
}

export const clockCalibrator = new ClockCalibrator();

export type UpstreamLeadVenueId = 'extended' | 'lighter' | 'swissquote';

export interface StreamCallbacks {
  onTradeTick: (
    timeMs: number,
    price: number,
    qty: number,
    isBuyerMaker: boolean,
    source: 'spot' | 'futures',
    exchangeTimeMs: number,
    isBookLead?: boolean,
    latencyMs?: number
  ) => void;
  onBookTicker: (bookTicker: BookTicker, source: 'spot' | 'futures') => void;
  onDepthSnapshot?: (
    bidPrice: number,
    bidQty: number,
    askPrice: number,
    askQty: number,
    bidDepth5: number,
    askDepth5: number,
    timeMs: number,
    bids5?: [number, number][],
    asks5?: [number, number][],
    l5Imb?: number
  ) => void;
  onDepth20?: (
    l20Imb: number,
    bidWeight20: number,
    askWeight20: number,
    timeMs: number
  ) => void;
  onMarkIndex?: (
    markPrice: number,
    indexPrice: number,
    timeMs: number,
    fundingRate?: number
  ) => void;
  onPeerQuote?: (id: Exclude<GoldVenueId, 'binance'>, bid: number, ask: number, timeMs: number) => void;
  onPeerConnection?: (id: Exclude<GoldVenueId, 'binance'>, connected: boolean) => void;
  onUpstreamLeadQuote?: (
    venue: UpstreamLeadVenueId,
    bid: number,
    ask: number,
    timeMs: number
  ) => void;
  onUpstreamLeadConnection?: (
    venue: UpstreamLeadVenueId,
    connected: boolean
  ) => void;
  onConnectionChange: (stream: 'spot' | 'futures', connected: boolean) => void;
  onSimulationChange?: (isSimulated: boolean) => void;
}

export async function fetchRecentKlinesBackfill(
  symbol: MarketSymbol = 'XAUUSDT',
  limit: number = 90
): Promise<Candle[]> {
  const isGold = isGoldSymbol(symbol);
  const safeLimit = Math.max(5, Math.min(500, Math.round(limit)));
  const endpoints = isGold
    ? [
        `https://fapi.binance.com/fapi/v1/klines?symbol=XAUUSDT&interval=1m&limit=${safeLimit}`,
        `https://api.bybit.com/v5/market/kline?category=linear&symbol=XAUUSDT&interval=1&limit=${safeLimit}`,
      ]
    : [
        `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=${safeLimit}`,
        `https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&limit=${safeLimit}`,
        `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=${safeLimit}`,
      ];

  const fetchOne = async (url: string): Promise<Candle[]> => {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 2800);
    try {
      const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(tid);
      if (!res.ok) throw new Error('HTTP error');
      const json = await res.json();
      const raw: unknown[][] = Array.isArray(json)
        ? json
        : Array.isArray(json?.result?.list)
        ? [...json.result.list].reverse()
        : [];
      if (raw.length === 0) throw new Error('Empty recent klines');
      const candles: Candle[] = raw.map((item: unknown[]) => ({
        time: Math.floor(Number(item[0]) / 1000),
        open: parseFloat(String(item[1])),
        high: parseFloat(String(item[2])),
        low: parseFloat(String(item[3])),
        close: parseFloat(String(item[4])),
        volume: parseFloat(String(item[5])),
      }));
      for (let i = 1; i < candles.length; i++) {
        if (candles[i].time - candles[i - 1].time === 60) {
          candles[i].open = candles[i - 1].close;
          candles[i].high = Math.max(candles[i].high, candles[i].open, candles[i].close);
          candles[i].low = Math.min(candles[i].low, candles[i].open, candles[i].close);
        }
      }
      return candles;
    } finally {
      clearTimeout(tid);
    }
  };

  try {
    return await Promise.any(endpoints.map((u) => fetchOne(u)));
  } catch {
    return [];
  }
}

export async function fetchHistoricalBootstrap(
  symbol: MarketSymbol = 'BTCUSDT',
  anchorPrice: number = 0,
  limitOverride?: number
): Promise<Candle[]> {
  const isGold = isGoldSymbol(symbol);
  const maxCandles = limitOverride
    ? Math.max(30, Math.min(1440, Math.round(limitOverride)))
    : isGold
    ? 1440
    : 240; // 1,440 1m candles = 24 hours (1 full day) for Gold

  const primaryEndpoints = isGold
    ? [
        `https://fapi.binance.com/fapi/v1/klines?symbol=XAUUSDT&interval=1m&limit=${maxCandles}`,
      ]
    : [
        `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=${maxCandles}`,
        `https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&limit=${maxCandles}`,
        `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=${maxCandles}`,
        `https://api1.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=${maxCandles}`,
      ];

  const secondaryGoldEndpoints = [
    'https://api.bybit.com/v5/market/kline?category=linear&symbol=XAUUSDT&interval=1&limit=1000',
    'https://data-api.binance.vision/api/v3/klines?symbol=PAXGUSDT&interval=1m&limit=1000',
    'https://api.binance.com/api/v3/klines?symbol=PAXGUSDT&interval=1m&limit=1000',
  ];

  const fetchFromUrl = async (url: string, timeoutMs: number = 4200): Promise<Candle[]> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(timeoutId);
      if (!res.ok) throw new Error('HTTP error');
      const json = await res.json();

      // Support both Binance raw array format and Bybit v5 result.list format
      const raw: unknown[][] = Array.isArray(json)
        ? json
        : Array.isArray(json?.result?.list)
        ? [...json.result.list].reverse()
        : [];
      if (raw.length === 0) throw new Error('Empty klines');

      const candles: Candle[] = raw.map((item: unknown[]) => ({
        time: Math.floor(Number(item[0]) / 1000),
        open: parseFloat(String(item[1])),
        high: parseFloat(String(item[2])),
        low: parseFloat(String(item[3])),
        close: parseFloat(String(item[4])),
        volume: parseFloat(String(item[5])),
      }));
      for (let i = 1; i < candles.length; i++) {
        if (candles[i].time - candles[i - 1].time === 60) {
          candles[i].open = candles[i - 1].close;
          candles[i].high = Math.max(candles[i].high, candles[i].open, candles[i].close);
          candles[i].low = Math.min(candles[i].low, candles[i].open, candles[i].close);
        }
      }
      return candles.slice(-maxCandles);
    } finally {
      clearTimeout(timeoutId);
    }
  };

  try {
    return await Promise.any(primaryEndpoints.map((u) => fetchFromUrl(u, 4200)));
  } catch {
    if (isGold) {
      try {
        return await fetchFromUrl(primaryEndpoints[0], 4500);
      } catch {
        try {
          const backupCandles = await Promise.any(
            secondaryGoldEndpoints.map((u) => fetchFromUrl(u, 3800))
          );
          const backupLast = backupCandles[backupCandles.length - 1]?.close || 0;
          const targetAnchor = anchorPrice > 0 ? anchorPrice : backupLast > 3500 ? backupLast : 4066.5;
          const basisOffset =
            anchorPrice > 0 && backupLast > 0 ? targetAnchor - backupLast : 0;
          if (Math.abs(basisOffset) > 0.01) {
            return backupCandles.map((c) => ({
              time: c.time,
              open: roundCents(c.open + basisOffset),
              high: roundCents(c.high + basisOffset),
              low: roundCents(c.low + basisOffset),
              close: roundCents(c.close + basisOffset),
              volume: c.volume,
            }));
          }
          return backupCandles;
        } catch {
          // Fall through to deterministic synthetic 1m bootstrap
        }
      }
    }
  }

  const nowSec = Math.floor(clockCalibrator.getServerNow() / 60000) * 60;
  const fallbackCandles: Candle[] = [];
  const baseAnchor = anchorPrice > 0 ? anchorPrice : isGold ? 4066.5 : 96450.0;
  let currentPrice = baseAnchor;
  const minFloor = isGold ? 2500.0 : 85000.0;
  const maxDrift = isGold ? 2.2 : 180.0;
  const amp = isGold ? 0.32 : 14.0;
  const noise = isGold ? 0.42 : 22.0;
  const wickScale = isGold ? 0.28 : 14.0;

  for (let i = 59; i >= 0; i--) {
    const candleTime = nowSec - i * 60;
    const meanRevert = (baseAnchor - currentPrice) * 0.25;
    const delta = Math.sin(i * 0.4) * amp + (Math.random() - 0.5) * noise + meanRevert;
    const open = currentPrice;
    const unclamped = currentPrice + delta;
    const clamped = Math.max(
      baseAnchor - maxDrift,
      Math.min(baseAnchor + maxDrift, unclamped)
    );
    currentPrice = Math.max(minFloor, roundCents(clamped));
    const close = currentPrice;
    const high = roundCents(Math.max(open, close) + Math.random() * wickScale);
    const low = roundCents(Math.min(open, close) - Math.random() * wickScale);
    const volume = roundMilli(isGold ? 45 + Math.random() * 140 : 4.5 + Math.random() * 22.0);

    fallbackCandles.push({
      time: candleTime,
      open,
      high,
      low,
      close,
      volume,
    });
  }

  return fallbackCandles;
}

/**
 * Fetches Higher-Timeframe (5M, 15M, 1H, 1D) Gold (XAU/USD) candles in parallel
 * so institutional liquidity pools are anchored on 5M, 15M, 1H, and 1D structure
 * rather than 1m micro-noise, protecting traders from 1m fakeouts.
 */
export async function fetchMultiTimeframeGoldCandles(
  anchorPrice: number = 4066.5
): Promise<MultiTimeframeCandles> {
  const fetchInterval = async (interval: string, limit: number, stepSec: number): Promise<Candle[]> => {
    const urls = [
      `https://fapi.binance.com/fapi/v1/klines?symbol=XAUUSDT&interval=${interval}&limit=${limit}`,
    ];

    for (const url of urls) {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 3000);
      try {
        const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(tid);
        if (!res.ok) continue;
        const raw = await res.json();
        if (!Array.isArray(raw) || raw.length === 0) continue;
        const parsed = raw.map((item: unknown[]) => ({
          time: Math.floor(Number(item[0]) / 1000),
          open: parseFloat(String(item[1])),
          high: parseFloat(String(item[2])),
          low: parseFloat(String(item[3])),
          close: parseFloat(String(item[4])),
          volume: parseFloat(String(item[5])),
        }));
        const lastClose = parsed[parsed.length - 1]?.close || 0;
        // Verify HTF feed is price-aligned with the active 1m Gold chart (within $25)
        if (anchorPrice <= 0 || Math.abs(lastClose - anchorPrice) <= 25) {
          return parsed;
        }
      } catch {
        clearTimeout(tid);
      }
    }

    // Deterministic HTF structure tightly anchored to the active 1m chart price
    const nowSec = Math.floor(clockCalibrator.getServerNow() / (stepSec * 1000)) * stepSec;
    const base = anchorPrice > 0 ? anchorPrice : 4066.5;
    const scale = stepSec >= 86400 ? 7.5 : stepSec >= 3600 ? 4.2 : stepSec >= 900 ? 2.4 : 1.4;
    const synthetic: Candle[] = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = nowSec - i * stepSec;
      const wave = Math.sin(i * 0.75) * scale;
      const open = Number((base + wave - scale * 0.12).toFixed(2));
      const close = Number((base + wave + scale * 0.12).toFixed(2));
      const high = Number((Math.max(open, close) + scale * 0.35).toFixed(2));
      const low = Number((Math.min(open, close) - scale * 0.35).toFixed(2));
      synthetic.push({ time: t, open, high, low, close, volume: 250 });
    }
    return synthetic;
  };

  const [tf5m, tf15m, tf1h, tf1d] = await Promise.all([
    fetchInterval('5m', 24, 300),
    fetchInterval('15m', 20, 900),
    fetchInterval('1h', 12, 3600),
    fetchInterval('1d', 5, 86400),
  ]);

  return { tf5m, tf15m, tf1h, tf1d };
}

/**
 * Zero-allocation fast parser for Binance TradFi Perpetual `xauusdt@trade`, `aggTrade`, `bookTicker`, and `depthUpdate`.
 * Note: Binance USD-M Futures `XAUUSDT` ("st":1) does NOT publish `@aggTrade`; it publishes raw `@trade` with `"t":<tradeId>`
 * alongside ~128 Hz `@bookTicker` and 0ms `@depth5@0ms` frames.
 */
export function parseFastExchangeFrame(raw: string):
  | {
      kind: 'book';
      isDepth: boolean;
      updateId: number;
      bidPrice: number;
      bidQty: number;
      askPrice: number;
      askQty: number;
      bidDepth5: number;
      askDepth5: number;
      bids5?: [number, number][];
      asks5?: [number, number][];
      l5Imb?: number;
      timeMs: number;
      exchangeTimeMs: number;
    }
  | {
      kind: 'trade';
      tradeId: number;
      price: number;
      qty: number;
      isBuyerMaker: boolean;
      timeMs: number;
      exchangeTimeMs: number;
    }
  | null {
  const serverNow = clockCalibrator.getServerNow();

  // 1. Check @bookTicker (`"bookTicker"` or `{"u":`)
  if (raw.indexOf('bookTicker') !== -1 || raw.charCodeAt(2) === 117) {
    const updateId = fastExtractInt(raw, '"u":');
    const bidPrice = fastExtractQuotedFloat(raw, '"b":"');
    const bidQty = fastExtractQuotedFloat(raw, '"B":"');
    const askPrice = fastExtractQuotedFloat(raw, '"a":"');
    const askQty = fastExtractQuotedFloat(raw, '"A":"');
    if (bidPrice <= 0 || askPrice <= 0) return null;
    const timeMs = fastExtractInt(raw, '"T":') || serverNow;
    const exchangeTimeMs = fastExtractInt(raw, '"E":') || timeMs;
    return {
      kind: 'book',
      isDepth: false,
      updateId,
      bidPrice,
      bidQty,
      askPrice,
      askQty,
      bidDepth5: 0,
      askDepth5: 0,
      timeMs,
      exchangeTimeMs,
    };
  }

  // 2. Check 0ms L2 @depth5@0ms (`"depthUpdate"`)
  if (raw.indexOf('depthUpdate') !== -1) {
    const updateId = fastExtractInt(raw, '"u":');
    const bIdx = raw.indexOf('"b":[["');
    const aIdx = raw.indexOf('"a":[["');
    const bidSide = fastExtractDepthLevels5(raw, bIdx);
    const askSide = fastExtractDepthLevels5(raw, aIdx);
    const bidPrice = bidSide.levels.length > 0 ? bidSide.levels[0][0] : 0;
    const bidQty = bidSide.levels.length > 0 ? bidSide.levels[0][1] : 0;
    const askPrice = askSide.levels.length > 0 ? askSide.levels[0][0] : 0;
    const askQty = askSide.levels.length > 0 ? askSide.levels[0][1] : 0;
    if (bidPrice <= 0 || askPrice <= 0) return null;
    const bidDepth5 = bidSide.totalQty > 0 ? bidSide.totalQty : bidQty;
    const askDepth5 = askSide.totalQty > 0 ? askSide.totalQty : askQty;
    const weightedTotal = bidSide.weightedQty + askSide.weightedQty;
    const l5Imb = weightedTotal > 0 ? (bidSide.weightedQty - askSide.weightedQty) / weightedTotal : 0;
    const timeMs = fastExtractInt(raw, '"T":') || serverNow;
    const exchangeTimeMs = fastExtractInt(raw, '"E":') || timeMs;
    return {
      kind: 'book',
      isDepth: true,
      updateId,
      bidPrice,
      bidQty: bidQty > 0 ? bidQty : 10,
      askPrice,
      askQty: askQty > 0 ? askQty : 10,
      bidDepth5,
      askDepth5,
      bids5: bidSide.levels,
      asks5: askSide.levels,
      l5Imb,
      timeMs,
      exchangeTimeMs,
    };
  }

  // 3. Raw `@trade` (`"t":` on XAUUSDT) or `@aggTrade` (`"a":` on BTCUSDT)
  const price = fastExtractQuotedFloat(raw, '"p":"');
  if (price <= 0) return null;
  const qty = fastExtractQuotedFloat(raw, '"q":"');
  const tradeId = fastExtractInt(raw, '"a":') || fastExtractInt(raw, '"t":');
  const timeMs = fastExtractInt(raw, '"T":') || serverNow;
  const exchangeTimeMs = fastExtractInt(raw, '"E":') || timeMs;
  const isBuyerMaker = raw.indexOf('"m":true') !== -1;

  return {
    kind: 'trade',
    tradeId,
    price,
    qty,
    isBuyerMaker,
    timeMs,
    exchangeTimeMs,
  };
}

const STREAM_ENDPOINT_CONFIG: Record<
  MarketSymbol,
  {
    spotPool: string[];
    futuresWs: string;
    restBookTickerUrls: string[];
    defaultAnchorPrice: number;
    minFloorPrice: number;
  }
> = {
  BTCUSDT: {
    spotPool: [
      'wss://data-stream.binance.vision/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker',
      'wss://stream.binance.com:443/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker',
      'wss://stream.binance.com:9443/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker',
    ],
    futuresWs: 'wss://fstream.binance.com/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker',
    restBookTickerUrls: [
      'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=BTCUSDT',
      'https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT',
    ],
    defaultAnchorPrice: 96450.0,
    minFloorPrice: 70000.0,
  },
  XAUUSDT: {
    // 5-way zero-lag raw port-443 Binance USD-M Futures Matching Engine sockets for Main Gold (XAU/USDT):
    // Drops slow combined /stream (+13.6ms p50 lag) and races 3x raw /ws/xauusdt@bookTicker for ECMP lucky-port hunting
    // + raw /ws/xauusdt@depth5@0ms + dedicated raw /ws/xauusdt@trade on futuresWs.
    spotPool: [
      'wss://fstream.binance.com/ws/xauusdt@bookTicker',
      'wss://fstream.binance.com/ws/xauusdt@bookTicker',
      'wss://fstream.binance.com/ws/xauusdt@bookTicker',
      'wss://fstream.binance.com/ws/xauusdt@depth5@0ms',
    ],
    futuresWs: 'wss://fstream.binance.com/ws/xauusdt@trade',
    restBookTickerUrls: [
      'https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=XAUUSDT',
    ],
    defaultAnchorPrice: 4066.5,
    minFloorPrice: 2500.0,
  },
};

/**
 * Self-Healing, Zero-Lag Market Stream Engine:
 * Supports instant 0ms switching between Main XAU/USDT and BTC/USDT on the fastest edge servers.
 */
export class MarketStreamManager {
  private callbacks: StreamCallbacks;
  private symbol: MarketSymbol = 'XAUUSDT';
  private spotSockets: (WebSocket | null)[] = [null, null, null, null];
  private futuresWs: WebSocket | null = null;
  private depth20Ws: WebSocket | null = null;
  private markPriceWs: WebSocket | null = null;
  private isDestroyed: boolean = false;
  private spotReconnectTimers: (ReturnType<typeof setTimeout> | null)[] = [null, null, null, null];
  private futuresReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private depth20ReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private markPriceReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private healthMonitorInterval: ReturnType<typeof setInterval> | null = null;
  private isSimulated: boolean = false;
  private manualSimulationOverride: boolean = false;
  private simInterval: ReturnType<typeof setInterval> | null = null;

  private lastKnownPrice: number = 0;
  private lastFuturesPrice: number = 0;
  private lastBidPrice: number = 0;
  private lastAskPrice: number = 0;
  private lastBidQty: number = 0;
  private lastAskQty: number = 0;
  private lastBidDepth5: number = 0;
  private lastAskDepth5: number = 0;
  private lastRealTradeLocalMs: number = 0;
  private lastLivePriceTickLocalMs: number = 0;
  private lastAcceptedExchangeTimeMs: number = 0;
  private lastSpotSocketMsgLocalMs: number[] = [0, 0, 0, 0];
  private lastFuturesSocketMsgLocalMs: number = 0;
  private lastDepth20MsgLocalMs: number = 0;
  private lastMarkPriceMsgLocalMs: number = 0;

  // ECMP Lucky-Port Hunter for Gold bookTicker sockets 0..2 (fixed 64-entry zero-alloc ring)
  private static readonly ECMP_RING_SIZE = 64;
  private ecmpRingUpdateIds = new Float64Array(64);
  private ecmpRingWinTimeMs = new Float64Array(64);
  private ecmpRingWinSocket = new Int8Array(64);
  private ecmpRingCursor: number = 0;
  private ecmpLagSumMs: number[] = [0, 0, 0];
  private ecmpLagCount: number[] = [0, 0, 0];
  private ecmpWinCount: number[] = [0, 0, 0];
  private ecmpLastEvalMs: number = 0;
  private ecmpLastRecycleMs: number = 0;
  private ecmpHuntCount: number = 0;

  // Monotonic deduplication cursors (shared across redundant sockets for 0ms first-arrival race)
  private lastSpotAggTradeId: number = 0;
  private lastSpotBookUpdateId: number = 0;
  private lastSpotDepthUpdateId: number = 0;
  private lastFuturesAggTradeId: number = 0;
  private lastFuturesBookUpdateId: number = 0;
  private simMomentum: number = 0;
  private endpointRotationIdx: number = 0;
  private glitchGuard: ExtremeTickGlitchGuard = new ExtremeTickGlitchGuard();

  private boundOnVisibilityChange: () => void;
  private boundOnOnline: () => void;
  private boundOnFocusWake: () => void;

  constructor(callbacks: StreamCallbacks, initialSymbol: MarketSymbol = 'BTCUSDT') {
    this.callbacks = callbacks;
    this.symbol = initialSymbol;
    this.boundOnVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        this.verifyAndHealConnections();
      }
    };
    this.boundOnOnline = () => {
      this.verifyAndHealConnections();
    };
    this.boundOnFocusWake = () => {
      this.verifyAndHealConnections();
    };
  }

  private get activeEndpoints() {
    return STREAM_ENDPOINT_CONFIG[this.symbol];
  }

  public getSymbol(): MarketSymbol {
    return this.symbol;
  }

  public setSymbol(newSymbol: MarketSymbol, anchorPrice: number = 0): void {
    this.symbol = newSymbol;
    this.lastKnownPrice = anchorPrice > 0 ? anchorPrice : 0;
    this.lastFuturesPrice = 0;
    this.lastBidPrice = 0;
    this.lastAskPrice = 0;
    this.lastBidQty = 0;
    this.lastAskQty = 0;
    this.lastBidDepth5 = 0;
    this.lastAskDepth5 = 0;
    this.lastAcceptedExchangeTimeMs = 0;
    this.lastRealTradeLocalMs = 0;
    this.lastSpotAggTradeId = 0;
    this.lastSpotBookUpdateId = 0;
    this.lastSpotDepthUpdateId = 0;
    this.lastFuturesAggTradeId = 0;
    this.lastFuturesBookUpdateId = 0;
    this.endpointRotationIdx = 0;
    this.lastAcceptedExchangeTimeMs = 0;
    this.lastLivePriceTickLocalMs = Date.now();
    this.resetEcmpState(true);
    this.disconnectGoldAuxStreams();

    if (this.manualSimulationOverride) {
      this.startSimulationInternal();
      return;
    }

    this.reconnectNow();
  }

  public setAnchorPrice(price: number): void {
    if (price > 0 && this.lastKnownPrice === 0) {
      this.lastKnownPrice = price;
    }
  }

  public getEcmpDiagnostics(): {
    huntCount: number;
    wins: [number, number, number];
    avgLagMs: [number, number, number];
    samples: [number, number, number];
  } {
    return {
      huntCount: this.ecmpHuntCount,
      wins: [this.ecmpWinCount[0], this.ecmpWinCount[1], this.ecmpWinCount[2]],
      avgLagMs: [
        this.ecmpLagCount[0] > 0 ? this.ecmpLagSumMs[0] / this.ecmpLagCount[0] : 0,
        this.ecmpLagCount[1] > 0 ? this.ecmpLagSumMs[1] / this.ecmpLagCount[1] : 0,
        this.ecmpLagCount[2] > 0 ? this.ecmpLagSumMs[2] / this.ecmpLagCount[2] : 0,
      ],
      samples: [this.ecmpLagCount[0], this.ecmpLagCount[1], this.ecmpLagCount[2]],
    };
  }

  private resetEcmpState(resetSessionHunts: boolean): void {
    this.ecmpRingUpdateIds.fill(0);
    this.ecmpRingWinTimeMs.fill(0);
    this.ecmpRingWinSocket.fill(-1);
    this.ecmpRingCursor = 0;
    this.ecmpLagSumMs[0] = 0;
    this.ecmpLagSumMs[1] = 0;
    this.ecmpLagSumMs[2] = 0;
    this.ecmpLagCount[0] = 0;
    this.ecmpLagCount[1] = 0;
    this.ecmpLagCount[2] = 0;
    this.ecmpWinCount[0] = 0;
    this.ecmpWinCount[1] = 0;
    this.ecmpWinCount[2] = 0;
    this.ecmpLastEvalMs = 0;
    if (resetSessionHunts) {
      this.ecmpLastRecycleMs = 0;
      this.ecmpHuntCount = 0;
    }
  }

  private recordEcmpBookRace(updateId: number, socketIdx: number): void {
    if (!isGoldSymbol(this.symbol) || socketIdx < 0 || socketIdx > 2 || updateId <= 0) return;
    const nowPerf = performance.now();
    const ids = this.ecmpRingUpdateIds;
    for (let i = 0; i < MarketStreamManager.ECMP_RING_SIZE; i++) {
      if (ids[i] === updateId) {
        if (this.ecmpRingWinSocket[i] !== socketIdx) {
          const lagMs = nowPerf - this.ecmpRingWinTimeMs[i];
          if (lagMs >= 0 && lagMs < 5000) {
            this.ecmpLagSumMs[socketIdx] += lagMs;
            this.ecmpLagCount[socketIdx]++;
          }
        }
        return;
      }
    }
    // Only record a brand-new monotonic updateId as a race winner
    if (updateId > this.lastSpotBookUpdateId) {
      const slot = this.ecmpRingCursor;
      ids[slot] = updateId;
      this.ecmpRingWinTimeMs[slot] = nowPerf;
      this.ecmpRingWinSocket[slot] = socketIdx;
      this.ecmpRingCursor = (slot + 1) & (MarketStreamManager.ECMP_RING_SIZE - 1);
      this.ecmpWinCount[socketIdx]++;
    }
  }

  private evaluateEcmpHunter(localNow: number): void {
    if (!isGoldSymbol(this.symbol) || this.isSimulated || this.manualSimulationOverride) return;
    if (this.ecmpHuntCount >= 4) return;
    if (this.ecmpLastEvalMs === 0) {
      this.ecmpLastEvalMs = localNow;
      return;
    }
    if (localNow - this.ecmpLastEvalMs < 6000) return;
    this.ecmpLastEvalMs = localNow;

    const canRecycle = this.ecmpLastRecycleMs === 0 || localNow - this.ecmpLastRecycleMs >= 8000;
    let healthyWinnerIdx = -1;
    let maxWins = 0;
    for (let i = 0; i < 3; i++) {
      const ws = this.spotSockets[i];
      if (ws && ws.readyState === WebSocket.OPEN && this.ecmpWinCount[i] > maxWins) {
        maxWins = this.ecmpWinCount[i];
        healthyWinnerIdx = i;
      }
    }

    let worstIdx = -1;
    let worstAvgLag = 6.0;
    if (healthyWinnerIdx !== -1 && maxWins >= 10) {
      for (let i = 0; i < 3; i++) {
        if (i === healthyWinnerIdx) continue;
        const count = this.ecmpLagCount[i];
        if (count >= 25) {
          const avgLag = this.ecmpLagSumMs[i] / count;
          if (avgLag > worstAvgLag) {
            worstAvgLag = avgLag;
            worstIdx = i;
          }
        }
      }
    }

    if (worstIdx !== -1 && canRecycle) {
      const slowWs = this.spotSockets[worstIdx];
      if (slowWs) {
        this.safeCloseSocket(slowWs);
        this.spotSockets[worstIdx] = null;
      }
      this.ecmpHuntCount++;
      this.ecmpLastRecycleMs = localNow;
      this.resetEcmpState(false);
      this.ecmpLastEvalMs = localNow;
      this.connectSpotSocket(worstIdx, this.activeEndpoints.spotPool[worstIdx]);
      return;
    }

    // Roll the 6s measurement window cleanly once enough samples accumulate
    if (maxWins >= 25) {
      this.ecmpLagSumMs[0] = 0;
      this.ecmpLagSumMs[1] = 0;
      this.ecmpLagSumMs[2] = 0;
      this.ecmpLagCount[0] = 0;
      this.ecmpLagCount[1] = 0;
      this.ecmpLagCount[2] = 0;
      this.ecmpWinCount[0] = 0;
      this.ecmpWinCount[1] = 0;
      this.ecmpWinCount[2] = 0;
    }
  }

  private connectGoldAuxStreams(): void {
    if (this.isDestroyed || this.manualSimulationOverride || !isGoldSymbol(this.symbol)) return;
    this.connectDepth20Socket();
    this.connectMarkPriceSocket();
  }

  private disconnectGoldAuxStreams(): void {
    if (this.depth20ReconnectTimer) {
      clearTimeout(this.depth20ReconnectTimer);
      this.depth20ReconnectTimer = null;
    }
    if (this.markPriceReconnectTimer) {
      clearTimeout(this.markPriceReconnectTimer);
      this.markPriceReconnectTimer = null;
    }
    if (this.depth20Ws) {
      this.safeCloseSocket(this.depth20Ws);
      this.depth20Ws = null;
    }
    if (this.markPriceWs) {
      this.safeCloseSocket(this.markPriceWs);
      this.markPriceWs = null;
    }
    this.lastDepth20MsgLocalMs = 0;
    this.lastMarkPriceMsgLocalMs = 0;
  }

  private connectDepth20Socket(): void {
    if (this.isDestroyed || this.manualSimulationOverride || !isGoldSymbol(this.symbol)) return;
    if (this.depth20ReconnectTimer) {
      clearTimeout(this.depth20ReconnectTimer);
      this.depth20ReconnectTimer = null;
    }
    const socketSymbol = this.symbol;
    try {
      const ws = new WebSocket('wss://fstream.binance.com/ws/xauusdt@depth20@100ms');
      this.depth20Ws = ws;
      this.lastDepth20MsgLocalMs = Date.now();

      ws.onopen = () => {
        if (this.isDestroyed || this.symbol !== socketSymbol) return;
        this.lastDepth20MsgLocalMs = Date.now();
      };

      ws.onmessage = (event) => {
        if (this.isDestroyed || this.symbol !== socketSymbol || typeof event.data !== 'string') {
          return;
        }
        this.lastDepth20MsgLocalMs = Date.now();
        const parsed = parseFastDepth20Frame(event.data);
        if (parsed) {
          this.callbacks.onDepth20?.(
            parsed.l20Imb,
            parsed.bidWeight20,
            parsed.askWeight20,
            parsed.timeMs
          );
        }
      };

      ws.onerror = () => {};

      ws.onclose = () => {
        if (this.depth20Ws === ws) this.depth20Ws = null;
        if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol && isGoldSymbol(this.symbol)) {
          this.depth20ReconnectTimer = setTimeout(() => this.connectDepth20Socket(), 900);
        }
      };
    } catch {
      if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol && isGoldSymbol(this.symbol)) {
        this.depth20ReconnectTimer = setTimeout(() => this.connectDepth20Socket(), 1500);
      }
    }
  }

  private connectMarkPriceSocket(): void {
    if (this.isDestroyed || this.manualSimulationOverride || !isGoldSymbol(this.symbol)) return;
    if (this.markPriceReconnectTimer) {
      clearTimeout(this.markPriceReconnectTimer);
      this.markPriceReconnectTimer = null;
    }
    const socketSymbol = this.symbol;
    try {
      // Must use /market/ws/ — /ws/ is silent for xauusdt@markPrice@1s
      const ws = new WebSocket('wss://fstream.binance.com/market/ws/xauusdt@markPrice@1s');
      this.markPriceWs = ws;
      this.lastMarkPriceMsgLocalMs = Date.now();

      ws.onopen = () => {
        if (this.isDestroyed || this.symbol !== socketSymbol) return;
        this.lastMarkPriceMsgLocalMs = Date.now();
      };

      ws.onmessage = (event) => {
        if (this.isDestroyed || this.symbol !== socketSymbol || typeof event.data !== 'string') {
          return;
        }
        this.lastMarkPriceMsgLocalMs = Date.now();
        const parsed = parseFastMarkPriceFrame(event.data);
        if (parsed) {
          this.callbacks.onMarkIndex?.(
            parsed.markPrice,
            parsed.indexPrice,
            parsed.timeMs,
            parsed.fundingRate
          );
        }
      };

      ws.onerror = () => {};

      ws.onclose = () => {
        if (this.markPriceWs === ws) this.markPriceWs = null;
        if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol && isGoldSymbol(this.symbol)) {
          this.markPriceReconnectTimer = setTimeout(() => this.connectMarkPriceSocket(), 1000);
        }
      };
    } catch {
      if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol && isGoldSymbol(this.symbol)) {
        this.markPriceReconnectTimer = setTimeout(() => this.connectMarkPriceSocket(), 1800);
      }
    }
  }

  private healGoldAuxStreams(now: number): void {
    if (!isGoldSymbol(this.symbol) || this.isSimulated || this.manualSimulationOverride) return;

    const d20 = this.depth20Ws;
    const d20Dead =
      !d20 ||
      d20.readyState === WebSocket.CLOSED ||
      d20.readyState === WebSocket.CLOSING ||
      (d20.readyState === WebSocket.CONNECTING &&
        this.lastDepth20MsgLocalMs > 0 &&
        now - this.lastDepth20MsgLocalMs > 5000) ||
      (d20.readyState === WebSocket.OPEN &&
        this.lastDepth20MsgLocalMs > 0 &&
        now - this.lastDepth20MsgLocalMs > 6000);
    if (d20Dead) {
      if (d20) {
        this.safeCloseSocket(d20);
        this.depth20Ws = null;
      }
      this.connectDepth20Socket();
    }

    const mp = this.markPriceWs;
    const mpDead =
      !mp ||
      mp.readyState === WebSocket.CLOSED ||
      mp.readyState === WebSocket.CLOSING ||
      (mp.readyState === WebSocket.CONNECTING &&
        this.lastMarkPriceMsgLocalMs > 0 &&
        now - this.lastMarkPriceMsgLocalMs > 5000) ||
      (mp.readyState === WebSocket.OPEN &&
        this.lastMarkPriceMsgLocalMs > 0 &&
        now - this.lastMarkPriceMsgLocalMs > 10000);
    if (mpDead) {
      if (mp) {
        this.safeCloseSocket(mp);
        this.markPriceWs = null;
      }
      this.connectMarkPriceSocket();
    }
  }

  public connect(): void {
    this.isDestroyed = false;
    this.lastLivePriceTickLocalMs = Date.now();
    this.resetEcmpState(true);
    this.ecmpLastEvalMs = this.lastLivePriceTickLocalMs;

    const pool = this.activeEndpoints.spotPool;
    const count = isGoldSymbol(this.symbol) ? 4 : 2;
    for (let i = 0; i < count; i++) {
      this.connectSpotSocket(i, pool[i % pool.length]);
    }
    this.connectFutures();
    this.connectGoldAuxStreams();
    // Kick off immediate direct Tokyo ws-fapi / REST BBO race in parallel with WS TLS handshake
    this.pollRestTickerBridge();

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.boundOnOnline);
      window.addEventListener('focus', this.boundOnFocusWake);
      window.addEventListener('pageshow', this.boundOnFocusWake);
      document.addEventListener('visibilitychange', this.boundOnVisibilityChange);
    }

    if (this.healthMonitorInterval) clearInterval(this.healthMonitorInterval);
    this.healthMonitorInterval = setInterval(() => this.runHealthWatchdog(), 1000);
  }

  private safeCloseSocket(ws: WebSocket | null): void {
    if (!ws) return;
    try {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.onopen = () => {
          try {
            ws.close(1000);
          } catch {}
        };
      } else if (ws.readyState === WebSocket.OPEN) {
        ws.onopen = null;
        ws.close(1000);
      }
    } catch {}
  }

  public reconnectNow(): void {
    if (this.isDestroyed) return;
    this.manualSimulationOverride = false;
    if (this.isSimulated) {
      this.setSimulationMode(false, false);
    }
    this.lastSpotAggTradeId = 0;
    this.lastSpotBookUpdateId = 0;
    this.lastSpotDepthUpdateId = 0;
    this.lastFuturesAggTradeId = 0;
    this.lastFuturesBookUpdateId = 0;
    this.lastBidPrice = 0;
    this.lastAskPrice = 0;
    this.lastBidDepth5 = 0;
    this.lastAskDepth5 = 0;
    this.lastAcceptedExchangeTimeMs = 0;
    this.resetEcmpState(true);
    this.ecmpLastEvalMs = Date.now();
    this.disconnectGoldAuxStreams();

    this.spotSockets.forEach((ws, idx) => {
      if (ws) {
        this.safeCloseSocket(ws);
        this.spotSockets[idx] = null;
      }
    });
    if (this.futuresWs) {
      this.safeCloseSocket(this.futuresWs);
      this.futuresWs = null;
    }

    const pool = this.activeEndpoints.spotPool;
    // For Gold (XAUUSDT / XAUUSD), race 3x raw bookTicker sockets + depth5@0ms (+ dedicated raw @trade on futuresWs)
    if (isGoldSymbol(this.symbol)) {
      this.connectSpotSocket(0, pool[0]);
      this.connectSpotSocket(1, pool[1]);
      this.connectSpotSocket(2, pool[2]);
      this.connectSpotSocket(3, pool[3]);
    } else {
      this.endpointRotationIdx = (this.endpointRotationIdx + 1) % pool.length;
      const ep0 = pool[this.endpointRotationIdx];
      const ep1 = pool[(this.endpointRotationIdx + 1) % pool.length];
      this.connectSpotSocket(0, ep0);
      this.connectSpotSocket(1, ep1);
    }
    this.connectFutures();
    this.connectGoldAuxStreams();
    this.pollRestTickerBridge();
  }

  public verifyAndHealConnections(): void {
    if (this.isDestroyed || this.manualSimulationOverride) return;
    const now = Date.now();
    const isGold = isGoldSymbol(this.symbol);
    const activeSpotCount = isGold ? 4 : 2;
    const pool = this.activeEndpoints.spotPool;

    // Only tear down everything if ALL streams have gone completely silent (>2500ms)
    if (now - this.lastLivePriceTickLocalMs > 2500) {
      this.reconnectNow();
      return;
    }

    // Surgically heal only closed, closing, or stalled sockets — never kill healthy streaming sockets on alt-tab/focus
    let healedAny = false;
    for (let i = 0; i < activeSpotCount; i++) {
      const ws = this.spotSockets[i];
      const lastMsg = this.lastSpotSocketMsgLocalMs[i];
      const isDead =
        !ws ||
        ws.readyState === WebSocket.CLOSED ||
        ws.readyState === WebSocket.CLOSING ||
        (ws.readyState === WebSocket.CONNECTING && lastMsg > 0 && now - lastMsg > 4500) ||
        (ws.readyState === WebSocket.OPEN && lastMsg > 0 && now - lastMsg > 3500);
      if (isDead) {
        if (ws) {
          this.safeCloseSocket(ws);
          this.spotSockets[i] = null;
        }
        const nextUrl = isGold
          ? pool[i % pool.length]
          : pool[(this.endpointRotationIdx + i) % pool.length];
        this.connectSpotSocket(i, nextUrl);
        healedAny = true;
      }
    }

    const futWs = this.futuresWs;
    // Gold futuresWs carries raw @trade (5-12Hz, occasional quiet seconds), so allow 15s open-silence before recycling
    const futOpenStaleMs = isGold ? 15000 : 3800;
    const futDead =
      !futWs ||
      futWs.readyState === WebSocket.CLOSED ||
      futWs.readyState === WebSocket.CLOSING ||
      (futWs.readyState === WebSocket.CONNECTING &&
        this.lastFuturesSocketMsgLocalMs > 0 &&
        now - this.lastFuturesSocketMsgLocalMs > 4500) ||
      (futWs.readyState === WebSocket.OPEN &&
        this.lastFuturesSocketMsgLocalMs > 0 &&
        now - this.lastFuturesSocketMsgLocalMs > futOpenStaleMs);
    if (futDead) {
      if (futWs) {
        this.safeCloseSocket(futWs);
        this.futuresWs = null;
      }
      this.connectFutures();
      healedAny = true;
    }

    this.healGoldAuxStreams(now);

    if (!healedAny && now - this.lastLivePriceTickLocalMs > 1200) {
      this.pollRestTickerBridge();
    }
  }

  private async pollRestTickerBridge(): Promise<void> {
    if (this.isDestroyed) return;
    const targetSymbol = this.symbol;
    const urls = this.activeEndpoints.restBookTickerUrls;

    const parseBbo = (data: Record<string, unknown>) => {
      const bidPrice = parseFloat(String(data.bidPrice ?? '0'));
      const bidQty = parseFloat(String(data.bidQty ?? '0'));
      const askPrice = parseFloat(String(data.askPrice ?? '0'));
      const askQty = parseFloat(String(data.askQty ?? '0'));
      if (!(bidPrice > 0 && askPrice > 0 && isValidBboSpread(bidPrice, askPrice))) {
        throw new Error('Invalid BBO');
      }
      return { bidPrice, bidQty, askPrice, askQty };
    };

    const fetchRest = async (url: string) => {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 1600);
      try {
        const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP error');
        const data = (await res.json()) as Record<string, unknown>;
        return parseBbo(data);
      } finally {
        clearTimeout(tid);
      }
    };

    const racers: Promise<{ bidPrice: number; bidQty: number; askPrice: number; askQty: number }>[] =
      urls.map((url) => fetchRest(url));

    // For Gold, race direct Tokyo ws-fapi ticker.book (~156ms warm RTT) against CloudFront REST (~340ms)
    if (isGoldSymbol(targetSymbol)) {
      racers.unshift(
        clockCalibrator
          .requestWsFapi('ticker.book', { symbol: 'XAUUSDT' }, 1600)
          .then(({ result }) => parseBbo(result))
      );
    }

    try {
      const { bidPrice, bidQty, askPrice, askQty } = await Promise.any(racers);
      if (this.isDestroyed || this.symbol !== targetSymbol) return;
      const serverNow = clockCalibrator.getServerNow();
      const localNow = Date.now();
      const totalDepth = bidQty + askQty;
      const midPrice =
        totalDepth > 0
          ? roundCents((bidPrice * askQty + askPrice * bidQty) / totalDepth)
          : roundCents((bidPrice + askPrice) * 0.5);
      const needsPriceBridge =
        this.lastKnownPrice === 0 ||
        bidPrice > this.lastKnownPrice ||
        askPrice < this.lastKnownPrice ||
        localNow - this.lastLivePriceTickLocalMs > 1800;

      this.lastBidPrice = bidPrice;
      this.lastAskPrice = askPrice;
      this.lastBidQty = bidQty;
      this.lastAskQty = askQty;
      if (this.isSimulated && !this.manualSimulationOverride) {
        this.stopSimulationInternal();
      }
      this.callbacks.onBookTicker(
        { bidPrice, bidQty, askPrice, askQty, time: serverNow },
        'spot'
      );
      if (needsPriceBridge && !this.isGlitchOutlier(midPrice, localNow)) {
        this.lastKnownPrice = midPrice;
        this.lastLivePriceTickLocalMs = localNow;
        this.callbacks.onTradeTick(serverNow, midPrice, 0, false, 'spot', serverNow);
      }
    } catch {
      // All BBO bridge racers failed; WebSockets will drive live ticks
    }
  }

  private runHealthWatchdog(): void {
    if (this.isDestroyed) return;
    const now = Date.now();

    // If user manually requested simulation mode, do not interrupt
    if (this.manualSimulationOverride) return;

    const silenceMs = now - this.lastLivePriceTickLocalMs;
    const isGold = isGoldSymbol(this.symbol);
    const pool = this.activeEndpoints.spotPool;

    // 1. Check individual Spot / Raw Exchange sockets for zombie stalls (>3500ms open or >4500ms stuck connecting)
    const activeSpotCount = isGold ? 4 : 2;
    for (let i = 0; i < activeSpotCount; i++) {
      const ws = this.spotSockets[i];
      const lastMsg = this.lastSpotSocketMsgLocalMs[i];
      if (
        !ws ||
        ws.readyState === WebSocket.CLOSED ||
        ws.readyState === WebSocket.CLOSING ||
        (ws.readyState === WebSocket.CONNECTING && lastMsg > 0 && now - lastMsg > 4500) ||
        (ws.readyState === WebSocket.OPEN && lastMsg > 0 && now - lastMsg > 3500)
      ) {
        if (ws) {
          this.safeCloseSocket(ws);
          this.spotSockets[i] = null;
        }
        const nextUrl = isGold
          ? pool[i % pool.length]
          : pool[(this.endpointRotationIdx + i) % pool.length];
        this.connectSpotSocket(i, nextUrl);
      }
    }

    // 1b. ECMP Lucky-Port Hunter: recycle a >6ms lagging Gold bookTicker socket to chase ~75ms Tokyo path
    this.evaluateEcmpHunter(now);

    // 2. Check Futures socket for zombie stall (15s open-silence on Gold raw @trade, 3.8s on BTC)
    const futOpenStaleMs = isGold ? 15000 : 3800;
    if (
      !this.futuresWs ||
      this.futuresWs.readyState === WebSocket.CLOSED ||
      this.futuresWs.readyState === WebSocket.CLOSING ||
      (this.futuresWs.readyState === WebSocket.CONNECTING &&
        this.lastFuturesSocketMsgLocalMs > 0 &&
        now - this.lastFuturesSocketMsgLocalMs > 4500) ||
      (this.futuresWs.readyState === WebSocket.OPEN &&
        this.lastFuturesSocketMsgLocalMs > 0 &&
        now - this.lastFuturesSocketMsgLocalMs > futOpenStaleMs)
    ) {
      if (this.futuresWs) {
        this.safeCloseSocket(this.futuresWs);
        this.futuresWs = null;
      }
      this.connectFutures();
    }

    // 2b. Self-heal Gold depth20@100ms and /market/ws/markPrice@1s auxiliary sockets
    this.healGoldAuxStreams(now);

    // 3. If no live price tick has arrived in >1800ms, fire ws-fapi/REST bridge immediately so chart never freezes
    if (silenceMs > 1800) {
      this.pollRestTickerBridge();
    }

    // 4. If all live endpoints & REST bridge are blocked/offline for >4200ms, engage seamless simulation fallback
    if (now - this.lastLivePriceTickLocalMs > 4200 && !this.isSimulated) {
      this.startSimulationInternal();
    }
  }

  public disconnect(): void {
    this.isDestroyed = true;
    this.resetEcmpState(true);
    this.disconnectGoldAuxStreams();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.boundOnOnline);
      window.removeEventListener('focus', this.boundOnFocusWake);
      window.removeEventListener('pageshow', this.boundOnFocusWake);
      document.removeEventListener('visibilitychange', this.boundOnVisibilityChange);
    }
    this.spotReconnectTimers.forEach((t) => {
      if (t) clearTimeout(t);
    });
    if (this.futuresReconnectTimer) clearTimeout(this.futuresReconnectTimer);
    if (this.healthMonitorInterval) clearInterval(this.healthMonitorInterval);
    if (this.simInterval) clearInterval(this.simInterval);

    this.spotSockets.forEach((ws, idx) => {
      if (ws) {
        this.safeCloseSocket(ws);
        this.spotSockets[idx] = null;
      }
    });

    if (this.futuresWs) {
      this.safeCloseSocket(this.futuresWs);
      this.futuresWs = null;
    }

    this.callbacks.onConnectionChange('spot', false);
    this.callbacks.onConnectionChange('futures', false);
  }

  private updateSpotConnectionStatus(): void {
    const anyOpen = this.spotSockets.some((ws) => ws !== null && ws.readyState === WebSocket.OPEN);
    this.callbacks.onConnectionChange('spot', anyOpen || this.isSimulated);
  }

  private isGlitchOutlier(price: number, localNow: number): boolean {
    if (this.lastKnownPrice <= 0) return false;
    const elapsed = localNow - this.lastLivePriceTickLocalMs;
    if (elapsed > 1500) return false;
    const relJump = Math.abs(price - this.lastKnownPrice) / this.lastKnownPrice;
    // Reject anomalous single-frame spikes (>0.4% on Gold ~$14+, >0.8% on BTC) so wicks stay accurate and stable
    const maxRelJump = isGoldSymbol(this.symbol) ? 0.004 : 0.008;
    if (relJump > maxRelJump) return true;
    // 2-frame confirmation guard for extreme >$4.50 Gold / >$250 BTC single-frame jumps
    return !this.glitchGuard.check(
      price,
      this.lastKnownPrice,
      localNow,
      isGoldSymbol(this.symbol),
      elapsed
    );
  }

  private processOrderBookLead(
    bidPrice: number,
    bidQty: number,
    askPrice: number,
    askQty: number,
    bidDepth5: number,
    askDepth5: number,
    timeMs: number,
    exchangeTimeMs: number,
    localNow: number,
    source: 'spot' | 'futures',
    bids5?: [number, number][],
    asks5?: [number, number][],
    l5Imb?: number,
    alreadyEmittedDepth: boolean = false
  ): void {
    if (!isValidBboSpread(bidPrice, askPrice)) return;
    if (
      exchangeTimeMs > 0 &&
      this.lastAcceptedExchangeTimeMs > 0 &&
      exchangeTimeMs < this.lastAcceptedExchangeTimeMs - 15
    ) {
      return;
    }

    if (bidDepth5 > 0) this.lastBidDepth5 = bidDepth5;
    if (askDepth5 > 0) this.lastAskDepth5 = askDepth5;

    const effBidDepth5 = bidDepth5 > 0 ? bidDepth5 : Math.max(bidQty, this.lastBidDepth5);
    const effAskDepth5 = askDepth5 > 0 ? askDepth5 : Math.max(askQty, this.lastAskDepth5);

    this.callbacks.onBookTicker(
      {
        bidPrice,
        bidQty,
        askPrice,
        askQty,
        time: timeMs,
      },
      source
    );
    if (!alreadyEmittedDepth) {
      this.callbacks.onDepthSnapshot?.(
        bidPrice,
        bidQty,
        askPrice,
        askQty,
        effBidDepth5,
        effAskDepth5,
        timeMs,
        bids5,
        asks5,
        l5Imb
      );
    }

    const prevBid = this.lastBidPrice;
    const prevAsk = this.lastAskPrice;
    this.lastBidPrice = bidPrice;
    this.lastAskPrice = askPrice;
    this.lastBidQty = bidQty;
    this.lastAskQty = askQty;

    const res = computeOrderBookLeadPrice(
      bidPrice,
      bidQty,
      askPrice,
      askQty,
      this.lastKnownPrice,
      prevBid,
      prevAsk,
      effBidDepth5,
      effAskDepth5
    );

    let leadPrice = res.leadPrice;
    if (leadPrice === 0 && localNow - this.lastLivePriceTickLocalMs > 250 && this.lastKnownPrice > 0) {
      leadPrice = this.lastKnownPrice;
    }

    if (leadPrice > 0 && !this.isGlitchOutlier(leadPrice, localNow)) {
      if (exchangeTimeMs > this.lastAcceptedExchangeTimeMs) {
        this.lastAcceptedExchangeTimeMs = exchangeTimeMs;
      }
      this.lastKnownPrice = leadPrice;
      if (source === 'futures') {
        this.lastFuturesPrice = leadPrice;
      }
      this.lastLivePriceTickLocalMs = localNow;
      this.callbacks.onTradeTick(
        timeMs,
        leadPrice,
        0,
        res.isSellSweep,
        source,
        exchangeTimeMs,
        true
      );
    }
  }

  private handleFastSpotMessage(raw: string, socketIdx: number): void {
    const localNow = Date.now();
    this.lastSpotSocketMsgLocalMs[socketIdx] = localNow;

    if (this.isSimulated && !this.manualSimulationOverride) {
      this.stopSimulationInternal();
    }

    const parsed = parseFastExchangeFrame(raw);
    if (!parsed) return;

    if (parsed.kind === 'book') {
      if (parsed.isDepth) {
        if (parsed.updateId > 0) {
          if (
            parsed.updateId <= this.lastSpotDepthUpdateId &&
            this.lastSpotDepthUpdateId - parsed.updateId < 1e11
          ) {
            return;
          }
          this.lastSpotDepthUpdateId = parsed.updateId;
        }
        if (parsed.bidDepth5 > 0) this.lastBidDepth5 = parsed.bidDepth5;
        if (parsed.askDepth5 > 0) this.lastAskDepth5 = parsed.askDepth5;
        if (
          parsed.bidPrice > 0 &&
          parsed.askPrice > 0 &&
          isValidBboSpread(parsed.bidPrice, parsed.askPrice)
        ) {
          this.callbacks.onDepthSnapshot?.(
            parsed.bidPrice,
            parsed.bidQty,
            parsed.askPrice,
            parsed.askQty,
            this.lastBidDepth5,
            this.lastAskDepth5,
            parsed.timeMs,
            parsed.bids5,
            parsed.asks5,
            parsed.l5Imb
          );
          if (
            this.lastKnownPrice <= 0 ||
            parsed.bidPrice > this.lastKnownPrice ||
            parsed.askPrice < this.lastKnownPrice
          ) {
            this.processOrderBookLead(
              parsed.bidPrice,
              parsed.bidQty,
              parsed.askPrice,
              parsed.askQty,
              this.lastBidDepth5,
              this.lastAskDepth5,
              parsed.timeMs,
              parsed.exchangeTimeMs,
              localNow,
              'spot',
              parsed.bids5,
              parsed.asks5,
              parsed.l5Imb,
              true
            );
          }
        }
        return;
      }
      // Measure ECMP race lag BEFORE deduplicating losing bookTicker sockets 0..2
      if (parsed.updateId > 0) {
        this.recordEcmpBookRace(parsed.updateId, socketIdx);
        if (
          parsed.updateId <= this.lastSpotBookUpdateId &&
          this.lastSpotBookUpdateId - parsed.updateId < 1e11
        ) {
          return;
        }
        this.lastSpotBookUpdateId = parsed.updateId;
      }
      this.processOrderBookLead(
        parsed.bidPrice,
        parsed.bidQty,
        parsed.askPrice,
        parsed.askQty,
        this.lastBidDepth5,
        this.lastAskDepth5,
        parsed.timeMs,
        parsed.exchangeTimeMs,
        localNow,
        'spot'
      );
      return;
    }

    // Real @trade or @aggTrade execution frame (0ms burst-stall priority: never suppressed when exchangeTimeMs >= lastAcceptedExchangeTimeMs)
    if (parsed.tradeId > 0) {
      if (
        parsed.tradeId <= this.lastSpotAggTradeId &&
        this.lastSpotAggTradeId - parsed.tradeId < 1e8
      ) {
        return;
      }
      this.lastSpotAggTradeId = parsed.tradeId;
    }

    if (this.isGlitchOutlier(parsed.price, localNow)) return;
    const isFreshOrEqual =
      parsed.exchangeTimeMs <= 0 ||
      this.lastAcceptedExchangeTimeMs <= 0 ||
      parsed.exchangeTimeMs >= this.lastAcceptedExchangeTimeMs;
    const isStaleTrade = !isFreshOrEqual && parsed.exchangeTimeMs < this.lastAcceptedExchangeTimeMs - 15;
    if (!isStaleTrade) {
      if (parsed.exchangeTimeMs > this.lastAcceptedExchangeTimeMs) {
        this.lastAcceptedExchangeTimeMs = parsed.exchangeTimeMs;
      }
      this.lastKnownPrice = parsed.price;
    }
    const emitPrice = isStaleTrade && this.lastKnownPrice > 0 ? this.lastKnownPrice : parsed.price;
    this.lastRealTradeLocalMs = localNow;
    this.lastLivePriceTickLocalMs = localNow;
    this.callbacks.onTradeTick(
      parsed.timeMs,
      emitPrice,
      parsed.qty,
      parsed.isBuyerMaker,
      'spot',
      parsed.exchangeTimeMs
    );
  }

  private connectSpotSocket(idx: number, url: string): void {
    if (this.isDestroyed || this.manualSimulationOverride) return;
    if (this.spotReconnectTimers[idx]) {
      clearTimeout(this.spotReconnectTimers[idx]!);
      this.spotReconnectTimers[idx] = null;
    }

    const socketSymbol = this.symbol;

    try {
      const ws = new WebSocket(url);
      this.spotSockets[idx] = ws;
      this.lastSpotSocketMsgLocalMs[idx] = Date.now();

      ws.onopen = () => {
        if (this.isDestroyed || this.symbol !== socketSymbol) return;
        this.lastSpotSocketMsgLocalMs[idx] = Date.now();
        this.updateSpotConnectionStatus();
      };

      ws.onmessage = (event) => {
        if (this.isDestroyed || this.symbol !== socketSymbol || typeof event.data !== 'string') {
          return;
        }
        this.handleFastSpotMessage(event.data, idx);
      };

      ws.onerror = () => {
        this.updateSpotConnectionStatus();
      };

      ws.onclose = () => {
        this.updateSpotConnectionStatus();
        if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol) {
          const pool = this.activeEndpoints.spotPool;
          const nextUrl = isGoldSymbol(this.symbol)
            ? pool[idx % pool.length]
            : ((this.endpointRotationIdx = (this.endpointRotationIdx + 1) % pool.length),
              pool[(this.endpointRotationIdx + idx) % pool.length]);
          this.spotReconnectTimers[idx] = setTimeout(
            () => this.connectSpotSocket(idx, nextUrl),
            450
          );
        }
      };
    } catch {
      this.updateSpotConnectionStatus();
      if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol) {
        this.spotReconnectTimers[idx] = setTimeout(
          () => this.connectSpotSocket(idx, url),
          800
        );
      }
    }
  }

  private connectFutures(): void {
    if (this.isDestroyed || this.manualSimulationOverride) return;
    if (this.futuresReconnectTimer) {
      clearTimeout(this.futuresReconnectTimer);
      this.futuresReconnectTimer = null;
    }

    const socketSymbol = this.symbol;
    const futuresUrl = this.activeEndpoints.futuresWs;

    try {
      const ws = new WebSocket(futuresUrl);
      this.futuresWs = ws;
      this.lastFuturesSocketMsgLocalMs = Date.now();

      ws.onopen = () => {
        if (this.isDestroyed || this.symbol !== socketSymbol) return;
        this.lastFuturesSocketMsgLocalMs = Date.now();
        this.callbacks.onConnectionChange('futures', true);
      };

      ws.onmessage = (event) => {
        if (this.isDestroyed || this.symbol !== socketSymbol || typeof event.data !== 'string') {
          return;
        }
        const localNow = Date.now();
        this.lastFuturesSocketMsgLocalMs = localNow;
        const raw = event.data;

        if (this.isSimulated && !this.manualSimulationOverride) {
          this.stopSimulationInternal();
        }

        const parsed = parseFastExchangeFrame(raw);
        if (!parsed) return;

        // For Gold (XAUUSDT / XAUUSD), futuresWs carries dedicated zero-lag raw /ws/xauusdt@trade
        // with burst-stall priority over backed-up bookTicker frames
        if (isGoldSymbol(this.symbol)) {
          if (parsed.kind === 'book') {
            if (parsed.isDepth) {
              if (parsed.updateId > 0) {
                if (
                  parsed.updateId <= this.lastSpotDepthUpdateId &&
                  this.lastSpotDepthUpdateId - parsed.updateId < 1e11
                ) {
                  return;
                }
                this.lastSpotDepthUpdateId = parsed.updateId;
              }
              if (parsed.bidDepth5 > 0) this.lastBidDepth5 = parsed.bidDepth5;
              if (parsed.askDepth5 > 0) this.lastAskDepth5 = parsed.askDepth5;
              if (
                parsed.bidPrice > 0 &&
                parsed.askPrice > 0 &&
                isValidBboSpread(parsed.bidPrice, parsed.askPrice)
              ) {
                this.callbacks.onDepthSnapshot?.(
                  parsed.bidPrice,
                  parsed.bidQty,
                  parsed.askPrice,
                  parsed.askQty,
                  this.lastBidDepth5,
                  this.lastAskDepth5,
                  parsed.timeMs,
                  parsed.bids5,
                  parsed.asks5,
                  parsed.l5Imb
                );
                if (
                  this.lastKnownPrice <= 0 ||
                  parsed.bidPrice > this.lastKnownPrice ||
                  parsed.askPrice < this.lastKnownPrice
                ) {
                  this.processOrderBookLead(
                    parsed.bidPrice,
                    parsed.bidQty,
                    parsed.askPrice,
                    parsed.askQty,
                    this.lastBidDepth5,
                    this.lastAskDepth5,
                    parsed.timeMs,
                    parsed.exchangeTimeMs,
                    localNow,
                    'futures',
                    parsed.bids5,
                    parsed.asks5,
                    parsed.l5Imb,
                    true
                  );
                }
              }
              return;
            }
            if (parsed.updateId > 0) {
              if (
                parsed.updateId <= this.lastSpotBookUpdateId &&
                this.lastSpotBookUpdateId - parsed.updateId < 1e11
              ) {
                return;
              }
              this.lastSpotBookUpdateId = parsed.updateId;
            }
            this.processOrderBookLead(
              parsed.bidPrice,
              parsed.bidQty,
              parsed.askPrice,
              parsed.askQty,
              this.lastBidDepth5,
              this.lastAskDepth5,
              parsed.timeMs,
              parsed.exchangeTimeMs,
              localNow,
              'futures'
            );
            return;
          }

          if (parsed.tradeId > 0) {
            if (
              parsed.tradeId <= this.lastSpotAggTradeId &&
              this.lastSpotAggTradeId - parsed.tradeId < 1e8
            ) {
              return;
            }
            this.lastSpotAggTradeId = parsed.tradeId;
          }
          if (this.isGlitchOutlier(parsed.price, localNow)) return;
          // @trade Burst-Stall Priority: NEVER suppress @trade when exchangeTimeMs >= lastAcceptedExchangeTimeMs
          const isFreshOrEqual =
            parsed.exchangeTimeMs <= 0 ||
            this.lastAcceptedExchangeTimeMs <= 0 ||
            parsed.exchangeTimeMs >= this.lastAcceptedExchangeTimeMs;
          const isStaleTrade =
            !isFreshOrEqual && parsed.exchangeTimeMs < this.lastAcceptedExchangeTimeMs - 15;
          if (!isStaleTrade) {
            if (parsed.exchangeTimeMs > this.lastAcceptedExchangeTimeMs) {
              this.lastAcceptedExchangeTimeMs = parsed.exchangeTimeMs;
            }
            this.lastKnownPrice = parsed.price;
          }
          const emitPrice = isStaleTrade && this.lastKnownPrice > 0 ? this.lastKnownPrice : parsed.price;
          this.lastFuturesPrice = emitPrice;
          this.lastRealTradeLocalMs = localNow;
          this.lastLivePriceTickLocalMs = localNow;
          this.callbacks.onTradeTick(
            parsed.timeMs,
            emitPrice,
            parsed.qty,
            parsed.isBuyerMaker,
            'futures',
            parsed.exchangeTimeMs
          );
          return;
        }

        // BTCUSDT Futures lead stream
        if (parsed.kind === 'book') {
          if (parsed.updateId > 0) {
            if (
              parsed.updateId <= this.lastFuturesBookUpdateId &&
              this.lastFuturesBookUpdateId - parsed.updateId < 1e11
            ) {
              return;
            }
            this.lastFuturesBookUpdateId = parsed.updateId;
          }
          const totalDepth = parsed.bidQty + parsed.askQty;
          const microPrice =
            totalDepth > 0
              ? roundCents(
                  (parsed.bidPrice * parsed.askQty + parsed.askPrice * parsed.bidQty) / totalDepth
                )
              : roundCents((parsed.bidPrice + parsed.askPrice) * 0.5);

          const prevFutures = this.lastFuturesPrice;
          this.lastFuturesPrice = microPrice;
          this.lastLivePriceTickLocalMs = localNow;
          const isSell = prevFutures > 0 ? microPrice < prevFutures : parsed.askQty > parsed.bidQty;
          const sweptQty =
            prevFutures > 0 && microPrice !== prevFutures
              ? roundMilli(Math.max(0.1, Math.min(10, totalDepth * 0.12)))
              : 0;
          this.callbacks.onTradeTick(
            parsed.timeMs,
            microPrice,
            sweptQty,
            isSell,
            'futures',
            parsed.exchangeTimeMs
          );
          return;
        }

        if (parsed.tradeId > 0) {
          if (
            parsed.tradeId <= this.lastFuturesAggTradeId &&
            this.lastFuturesAggTradeId - parsed.tradeId < 1e8
          ) {
            return;
          }
          this.lastFuturesAggTradeId = parsed.tradeId;
        }

        this.lastFuturesPrice = parsed.price;
        this.lastLivePriceTickLocalMs = localNow;
        if (this.lastKnownPrice <= 0) {
          this.lastKnownPrice = parsed.price;
        }
        this.callbacks.onTradeTick(
          parsed.timeMs,
          parsed.price,
          parsed.qty,
          parsed.isBuyerMaker,
          'futures',
          parsed.exchangeTimeMs
        );
      };

      ws.onerror = () => {
        this.callbacks.onConnectionChange('futures', this.isSimulated);
      };

      ws.onclose = () => {
        this.callbacks.onConnectionChange('futures', this.isSimulated);
        if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol) {
          this.futuresReconnectTimer = setTimeout(() => this.connectFutures(), 600);
        }
      };
    } catch {
      this.callbacks.onConnectionChange('futures', this.isSimulated);
      if (!this.isDestroyed && !this.manualSimulationOverride && this.symbol === socketSymbol) {
        this.futuresReconnectTimer = setTimeout(() => this.connectFutures(), 1000);
      }
    }
  }

  private startSimulationInternal(): void {
    this.isSimulated = true;
    this.callbacks.onSimulationChange?.(true);
    this.callbacks.onConnectionChange('spot', true);
    this.callbacks.onConnectionChange('futures', true);
    if (this.lastKnownPrice <= 0) {
      this.lastKnownPrice = this.activeEndpoints.defaultAnchorPrice;
    }
    this.startSimulationLoop();
  }

  private stopSimulationInternal(): void {
    this.isSimulated = false;
    this.callbacks.onSimulationChange?.(false);
    if (this.simInterval) {
      clearInterval(this.simInterval);
      this.simInterval = null;
    }
    this.updateSpotConnectionStatus();
    this.callbacks.onConnectionChange(
      'futures',
      this.futuresWs !== null && this.futuresWs.readyState === WebSocket.OPEN
    );
  }

  public setSimulationMode(enabled: boolean, isManual: boolean = true): void {
    if (isManual) {
      this.manualSimulationOverride = enabled;
    }

    if (enabled) {
      this.resetEcmpState(true);
      this.disconnectGoldAuxStreams();
      this.spotReconnectTimers.forEach((t) => {
        if (t) clearTimeout(t);
      });
      if (this.futuresReconnectTimer) clearTimeout(this.futuresReconnectTimer);
      this.spotSockets.forEach((ws, idx) => {
        if (ws) {
          this.safeCloseSocket(ws);
          this.spotSockets[idx] = null;
        }
      });
      if (this.futuresWs) {
        this.safeCloseSocket(this.futuresWs);
        this.futuresWs = null;
      }
      this.startSimulationInternal();
    } else {
      this.stopSimulationInternal();
      const pool = this.activeEndpoints.spotPool;
      const count = isGoldSymbol(this.symbol) ? 4 : 2;
      for (let i = 0; i < count; i++) {
        this.connectSpotSocket(i, pool[i % pool.length]);
      }
      this.connectFutures();
      this.connectGoldAuxStreams();
    }
  }

  public injectImpulse(direction: 'long' | 'short', amountUsd: number = 42): void {
    const now = clockCalibrator.getServerNow();
    const isGold = isGoldSymbol(this.symbol);
    const basePrice =
      this.lastKnownPrice > 0 ? this.lastKnownPrice : this.activeEndpoints.defaultAnchorPrice;
    const step = direction === 'long' ? amountUsd / 12 : -amountUsd / 12;
    const isBuyerMaker = direction === 'short';
    const spreadHalf = isGold ? 0.01 : 0.05;
    const basisLead = isGold ? 0.12 : 1.4;

    for (let i = 1; i <= 12; i++) {
      const tickPrice = Number((basePrice + step * i).toFixed(2));
      const tickQty = isGold ? 4.5 + Math.random() * 8.0 : 0.85 + Math.random() * 1.4;
      this.callbacks.onTradeTick(now, tickPrice, tickQty, isBuyerMaker, 'spot', now);
      this.callbacks.onTradeTick(
        now,
        Number((tickPrice + (direction === 'long' ? basisLead : -basisLead)).toFixed(2)),
        tickQty * 1.35,
        isBuyerMaker,
        'futures',
        now
      );
      this.lastKnownPrice = tickPrice;
    }

    this.callbacks.onBookTicker(
      {
        bidPrice: Number((this.lastKnownPrice - spreadHalf).toFixed(2)),
        bidQty: direction === 'long' ? 28.4 : 3.1,
        askPrice: Number((this.lastKnownPrice + spreadHalf).toFixed(2)),
        askQty: direction === 'long' ? 3.2 : 29.5,
        time: now,
      },
      'spot'
    );
  }

  private startSimulationLoop(): void {
    if (this.simInterval) clearInterval(this.simInterval);
    const isGold = isGoldSymbol(this.symbol);
    this.simMomentum = isGold ? 0.04 : 0.35;

    this.simInterval = setInterval(() => {
      const now = clockCalibrator.getServerNow();
      const goldMode = isGoldSymbol(this.symbol);
      const impulseScale = goldMode ? 0.08 : 0.65;
      const maxStep = goldMode ? 0.25 : 2.2;
      const impulse = (Math.random() - 0.495) * impulseScale;
      this.simMomentum = this.simMomentum * 0.86 + impulse;
      const step = Math.max(-maxStep, Math.min(maxStep, this.simMomentum));

      if (this.lastKnownPrice <= 0) {
        this.lastKnownPrice = this.activeEndpoints.defaultAnchorPrice;
      }
      this.lastKnownPrice = Math.max(
        this.activeEndpoints.minFloorPrice,
        Number((this.lastKnownPrice + step).toFixed(2))
      );

      const isBuyerMaker = step < 0;
      const qty = goldMode
        ? 1.2 + Math.abs(step) * 14.0 + Math.random() * 3.5
        : 0.08 + Math.abs(step) * 0.45 + Math.random() * 0.25;

      this.callbacks.onTradeTick(
        now,
        this.lastKnownPrice,
        qty,
        isBuyerMaker,
        'spot',
        now - Math.floor(6 + Math.random() * 5)
      );

      if (Math.random() > 0.25) {
        const futuresLead = step * 0.85;
        this.callbacks.onTradeTick(
          now,
          Number((this.lastKnownPrice + futuresLead).toFixed(2)),
          qty * 1.35,
          isBuyerMaker,
          'futures',
          now - Math.floor(5 + Math.random() * 4)
        );
      }

      const spreadHalf = goldMode ? 0.01 : 0.05;
      this.callbacks.onBookTicker(
        {
          bidPrice: Number((this.lastKnownPrice - spreadHalf).toFixed(2)),
          bidQty: Number((step >= 0 ? 12.5 + Math.random() * 10 : 4.2 + Math.random() * 5).toFixed(2)),
          askPrice: Number((this.lastKnownPrice + spreadHalf).toFixed(2)),
          askQty: Number((step < 0 ? 12.5 + Math.random() * 10 : 4.2 + Math.random() * 5).toFixed(2)),
          time: now,
        },
        'spot'
      );
    }, 60);
  }
}

type PeerVenueId = Exclude<GoldVenueId, 'binance'>;

/**
 * Lightweight, self-healing multi-venue Gold (XAU/USDT) peer WebSocket manager.
 * Connects to Bitget, Gate.io, Bybit, and Hyperliquid (xyz:GOLD) in parallel for
 * cross-venue anti-fakeout consensus without ever blocking Binance primary ticks.
 */
export class GoldPeerStreamManager {
  private onQuote: (id: PeerVenueId, bid: number, ask: number, timeMs: number) => void;
  private onConn: (id: PeerVenueId, connected: boolean) => void;
  private sockets: Partial<Record<PeerVenueId, WebSocket>> = {};
  private pingTimers: Partial<Record<PeerVenueId, ReturnType<typeof setInterval>>> = {};
  private reconnectTimers: Partial<Record<PeerVenueId, ReturnType<typeof setTimeout>>> = {};
  private backoffMs: Record<PeerVenueId, number> = {
    bitget: 1000,
    gate: 1000,
    bybit: 1000,
    hyperliquid: 1000,
  };
  private lastMsgMs: Record<PeerVenueId, number> = {
    bitget: 0,
    gate: 0,
    bybit: 0,
    hyperliquid: 0,
  };
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private isDestroyed: boolean = false;
  private active: boolean = false;
  private bybitBook = { bid: 0, ask: 0 };
  private lastQuotedBbo: Partial<Record<PeerVenueId, { bid: number; ask: number }>> = {};

  constructor(
    onQuote: (id: PeerVenueId, bid: number, ask: number, timeMs: number) => void,
    onConn: (id: PeerVenueId, connected: boolean) => void
  ) {
    this.onQuote = onQuote;
    this.onConn = onConn;
  }

  public start(): void {
    if (this.active) return;
    this.isDestroyed = false;
    this.active = true;
    this.connectBitget();
    this.connectGate();
    this.connectBybit();
    this.connectHyperliquid();
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => this.runPeerWatchdog(), 5000);
  }

  public verifyAndHeal(): void {
    if (this.isDestroyed || !this.active) return;
    this.runPeerWatchdog(true);
  }

  private runPeerWatchdog(forceCheck: boolean = false): void {
    if (this.isDestroyed || !this.active) return;
    const now = Date.now();
    const specs: { id: PeerVenueId; staleMs: number; connect: () => void }[] = [
      { id: 'bitget', staleMs: 14000, connect: () => this.connectBitget() },
      { id: 'gate', staleMs: 14000, connect: () => this.connectGate() },
      { id: 'bybit', staleMs: 14000, connect: () => this.connectBybit() },
      { id: 'hyperliquid', staleMs: 25000, connect: () => this.connectHyperliquid() },
    ];
    for (const s of specs) {
      const ws = this.sockets[s.id];
      const last = this.lastMsgMs[s.id];
      const isClosed = !ws || ws.readyState === WebSocket.CLOSED;
      const isStale = last > 0 && now - last > (forceCheck ? 6000 : s.staleMs);
      if (isClosed || isStale) {
        if (ws) {
          try {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            ws.close(1000);
          } catch {}
          delete this.sockets[s.id];
        }
        this.clearPing(s.id);
        s.connect();
      }
    }
  }

  public stop(): void {
    this.active = false;
    this.isDestroyed = true;
    this.lastQuotedBbo = {};
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    (['bitget', 'gate', 'bybit', 'hyperliquid'] as PeerVenueId[]).forEach((id) => {
      if (this.pingTimers[id]) {
        clearInterval(this.pingTimers[id]!);
        delete this.pingTimers[id];
      }
      if (this.reconnectTimers[id]) {
        clearTimeout(this.reconnectTimers[id]!);
        delete this.reconnectTimers[id];
      }
      const ws = this.sockets[id];
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close(1000);
        } catch {}
        delete this.sockets[id];
      }
      this.onConn(id, false);
    });
  }

  private scheduleReconnect(id: PeerVenueId, connectFn: () => void): void {
    if (this.isDestroyed || !this.active) return;
    if (this.reconnectTimers[id]) clearTimeout(this.reconnectTimers[id]!);
    const delay = this.backoffMs[id];
    this.backoffMs[id] = Math.min(5000, Math.round(delay * 1.5));
    this.reconnectTimers[id] = setTimeout(() => connectFn.call(this), delay);
  }

  private emitQuoteIfChanged(id: PeerVenueId, bid: number, ask: number, timeMs: number): void {
    const prev = this.lastQuotedBbo[id];
    if (prev && prev.bid === bid && prev.ask === ask) return;
    this.lastQuotedBbo[id] = { bid, ask };
    this.onQuote(id, bid, ask, timeMs);
  }

  private clearPing(id: PeerVenueId): void {
    if (this.pingTimers[id]) {
      clearInterval(this.pingTimers[id]!);
      delete this.pingTimers[id];
    }
  }

  private connectBitget(): void {
    if (this.isDestroyed || !this.active) return;
    try {
      const ws = new WebSocket('wss://ws.bitget.com/v2/ws/public');
      this.sockets.bitget = ws;
      ws.onopen = () => {
        if (this.isDestroyed || !this.active) return;
        this.backoffMs.bitget = 1000;
        this.onConn('bitget', true);
        ws.send(
          JSON.stringify({
            op: 'subscribe',
            args: [{ instType: 'USDT-FUTURES', channel: 'books1', instId: 'XAUUSDT' }],
          })
        );
        this.clearPing('bitget');
        this.pingTimers.bitget = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send('ping');
        }, 25000);
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string' || e.data === 'pong') return;
        try {
          const d = JSON.parse(e.data);
          const x = d.data?.[0];
          if (x?.bids?.[0] && x?.asks?.[0]) {
            const bid = parseFloat(x.bids[0][0]);
            const ask = parseFloat(x.asks[0][0]);
            if (isValidBboSpread(bid, ask)) {
              this.lastMsgMs.bitget = Date.now();
              this.emitQuoteIfChanged('bitget', bid, ask, this.lastMsgMs.bitget);
            }
          }
        } catch {}
      };
      ws.onerror = () => this.onConn('bitget', false);
      ws.onclose = () => {
        this.clearPing('bitget');
        this.onConn('bitget', false);
        this.scheduleReconnect('bitget', this.connectBitget);
      };
    } catch {
      this.scheduleReconnect('bitget', this.connectBitget);
    }
  }

  private connectGate(): void {
    if (this.isDestroyed || !this.active) return;
    try {
      const ws = new WebSocket('wss://fx-ws.gateio.ws/v4/ws/usdt');
      this.sockets.gate = ws;
      ws.onopen = () => {
        if (this.isDestroyed || !this.active) return;
        this.backoffMs.gate = 1000;
        this.onConn('gate', true);
        ws.send(
          JSON.stringify({
            time: Math.floor(Date.now() / 1000),
            channel: 'futures.book_ticker',
            event: 'subscribe',
            payload: ['XAU_USDT'],
          })
        );
        this.clearPing('gate');
        this.pingTimers.gate = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                time: Math.floor(Date.now() / 1000),
                channel: 'futures.ping',
              })
            );
          }
        }, 20000);
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        try {
          const d = JSON.parse(e.data);
          if (d.channel === 'futures.book_ticker' && d.event === 'update' && d.result) {
            const bid = parseFloat(d.result.b);
            const ask = parseFloat(d.result.a);
            if (isValidBboSpread(bid, ask)) {
              this.lastMsgMs.gate = Date.now();
              this.emitQuoteIfChanged('gate', bid, ask, this.lastMsgMs.gate);
            }
          }
        } catch {}
      };
      ws.onerror = () => this.onConn('gate', false);
      ws.onclose = () => {
        this.clearPing('gate');
        this.onConn('gate', false);
        this.scheduleReconnect('gate', this.connectGate);
      };
    } catch {
      this.scheduleReconnect('gate', this.connectGate);
    }
  }

  private connectBybit(): void {
    if (this.isDestroyed || !this.active) return;
    try {
      const ws = new WebSocket('wss://stream.bybit.com/v5/public/linear');
      this.sockets.bybit = ws;
      this.bybitBook = { bid: 0, ask: 0 };
      ws.onopen = () => {
        if (this.isDestroyed || !this.active) return;
        this.backoffMs.bybit = 1000;
        this.onConn('bybit', true);
        ws.send(JSON.stringify({ op: 'subscribe', args: ['orderbook.1.XAUUSDT'] }));
        this.clearPing('bybit');
        this.pingTimers.bybit = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'ping' }));
        }, 18000);
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        try {
          const d = JSON.parse(e.data);
          if (d.topic === 'orderbook.1.XAUUSDT' && d.data) {
            if (Array.isArray(d.data.b)) {
              const bestB = d.data.b.find((lvl: [string, string]) => parseFloat(lvl[1]) > 0);
              if (bestB) this.bybitBook.bid = parseFloat(bestB[0]);
            }
            if (Array.isArray(d.data.a)) {
              const bestA = d.data.a.find((lvl: [string, string]) => parseFloat(lvl[1]) > 0);
              if (bestA) this.bybitBook.ask = parseFloat(bestA[0]);
            }
            if (isValidBboSpread(this.bybitBook.bid, this.bybitBook.ask)) {
              this.lastMsgMs.bybit = Date.now();
              this.emitQuoteIfChanged('bybit', this.bybitBook.bid, this.bybitBook.ask, this.lastMsgMs.bybit);
            }
          }
        } catch {}
      };
      ws.onerror = () => this.onConn('bybit', false);
      ws.onclose = () => {
        this.clearPing('bybit');
        this.onConn('bybit', false);
        this.scheduleReconnect('bybit', this.connectBybit);
      };
    } catch {
      this.scheduleReconnect('bybit', this.connectBybit);
    }
  }

  private connectHyperliquid(): void {
    if (this.isDestroyed || !this.active) return;
    try {
      const ws = new WebSocket('wss://api.hyperliquid.xyz/ws');
      this.sockets.hyperliquid = ws;
      ws.onopen = () => {
        if (this.isDestroyed || !this.active) return;
        this.backoffMs.hyperliquid = 1000;
        this.onConn('hyperliquid', true);
        ws.send(
          JSON.stringify({
            method: 'subscribe',
            subscription: { type: 'bbo', coin: 'xyz:GOLD' },
          })
        );
        this.clearPing('hyperliquid');
        this.pingTimers.hyperliquid = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ method: 'ping' }));
        }, 30000);
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        try {
          const d = JSON.parse(e.data);
          if (d.channel === 'bbo' && d.data?.bbo?.[0] && d.data?.bbo?.[1]) {
            const bid = parseFloat(d.data.bbo[0].px);
            const ask = parseFloat(d.data.bbo[1].px);
            if (isValidBboSpread(bid, ask)) {
              this.lastMsgMs.hyperliquid = Date.now();
              this.emitQuoteIfChanged('hyperliquid', bid, ask, this.lastMsgMs.hyperliquid);
            }
          }
        } catch {}
      };
      ws.onerror = () => this.onConn('hyperliquid', false);
      ws.onclose = () => {
        this.clearPing('hyperliquid');
        this.onConn('hyperliquid', false);
        this.scheduleReconnect('hyperliquid', this.connectHyperliquid);
      };
    } catch {
      this.scheduleReconnect('hyperliquid', this.connectHyperliquid);
    }
  }
}

/**
 * Direct browser-compatible Upstream Institutional-Linked Gold Lead Manager:
 * - Extended `XAU-USD` L1 Order Book (`wss://api.starknet.extended.exchange/stream.extended.exchange/v1/orderbooks/XAU-USD?depth=1`)
 * - Lighter `XAU` Order Book (`wss://mainnet.zklighter.elliot.ai/stream?readonly=true`, `order_book/92`)
 * - Optional Swissquote FX Proxy poller (`setSwissquoteProxyUrl(url)`, ~100ms JSON poll or SSE)
 */
export class UpstreamGoldLeadManager {
  private onQuote: (venue: UpstreamLeadVenueId, bid: number, ask: number, timeMs: number) => void;
  private onConn?: (venue: UpstreamLeadVenueId, connected: boolean) => void;
  private sockets: Partial<Record<'extended' | 'lighter', WebSocket>> = {};
  private pingTimers: Partial<Record<'extended' | 'lighter', ReturnType<typeof setInterval>>> = {};
  private reconnectTimers: Partial<Record<'extended' | 'lighter', ReturnType<typeof setTimeout>>> = {};
  private backoffMs: Record<'extended' | 'lighter', number> = {
    extended: 1000,
    lighter: 1000,
  };
  private lastMsgMs: Record<'extended' | 'lighter', number> = {
    extended: 0,
    lighter: 0,
  };
  private lastQuotedBbo: Partial<Record<UpstreamLeadVenueId, { bid: number; ask: number }>> = {};
  private extendedBook = { bid: 0, ask: 0 };
  private lighterBids = new Map<number, number>();
  private lighterAsks = new Map<number, number>();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private isDestroyed: boolean = false;
  private active: boolean = false;

  // Optional Swissquote FX Proxy (HTTP ~100ms poll or SSE)
  private swissquoteProxyUrl: string | null = null;
  private swissquotePollTimer: ReturnType<typeof setTimeout> | null = null;
  private swissquoteEventSource: EventSource | null = null;
  private swissquoteConnected: boolean = false;
  private swissquoteErrCount: number = 0;
  private swissquotePollGen: number = 0;

  constructor(
    onQuote: (venue: UpstreamLeadVenueId, bid: number, ask: number, timeMs: number) => void,
    onConn?: (venue: UpstreamLeadVenueId, connected: boolean) => void
  ) {
    this.onQuote = onQuote;
    this.onConn = onConn;
  }

  public start(): void {
    if (this.active) return;
    this.isDestroyed = false;
    this.active = true;
    this.connectExtended();
    this.connectLighter();
    if (this.swissquoteProxyUrl) {
      this.startSwissquotePoller();
    }
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => this.runWatchdog(), 6000);
  }

  public verifyAndHeal(): void {
    if (this.isDestroyed || !this.active) return;
    this.runWatchdog(true);
  }

  public setSwissquoteProxyUrl(url: string | null): void {
    const cleaned = typeof url === 'string' ? url.trim() : '';
    const nextUrl = /^https?:\/\//i.test(cleaned) ? cleaned : null;
    if (nextUrl === this.swissquoteProxyUrl) return;
    this.stopSwissquotePoller();
    this.swissquoteProxyUrl = nextUrl;
    if (this.active && !this.isDestroyed && this.swissquoteProxyUrl) {
      this.startSwissquotePoller();
    }
  }

  public stop(): void {
    this.active = false;
    this.isDestroyed = true;
    this.lastQuotedBbo = {};
    this.extendedBook = { bid: 0, ask: 0 };
    this.lighterBids.clear();
    this.lighterAsks.clear();
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    (['extended', 'lighter'] as const).forEach((id) => {
      if (this.pingTimers[id]) {
        clearInterval(this.pingTimers[id]!);
        delete this.pingTimers[id];
      }
      if (this.reconnectTimers[id]) {
        clearTimeout(this.reconnectTimers[id]!);
        delete this.reconnectTimers[id];
      }
      const ws = this.sockets[id];
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close(1000);
        } catch {}
        delete this.sockets[id];
      }
      this.onConn?.(id, false);
    });
    this.stopSwissquotePoller();
  }

  private emitQuoteIfChanged(venue: UpstreamLeadVenueId, bid: number, ask: number, timeMs: number): void {
    if (!isValidBboSpread(bid, ask)) return;
    const prev = this.lastQuotedBbo[venue];
    if (prev && prev.bid === bid && prev.ask === ask) return;
    this.lastQuotedBbo[venue] = { bid, ask };
    this.onQuote(venue, bid, ask, timeMs);
  }

  private scheduleReconnect(id: 'extended' | 'lighter', connectFn: () => void): void {
    if (this.isDestroyed || !this.active) return;
    if (this.reconnectTimers[id]) clearTimeout(this.reconnectTimers[id]!);
    const delay = this.backoffMs[id];
    this.backoffMs[id] = Math.min(6000, Math.round(delay * 1.5));
    this.reconnectTimers[id] = setTimeout(() => connectFn.call(this), delay);
  }

  private clearPing(id: 'extended' | 'lighter'): void {
    if (this.pingTimers[id]) {
      clearInterval(this.pingTimers[id]!);
      delete this.pingTimers[id];
    }
  }

  private runWatchdog(forceCheck: boolean = false): void {
    if (this.isDestroyed || !this.active) return;
    const now = Date.now();
    const specs: { id: 'extended' | 'lighter'; staleMs: number; connect: () => void }[] = [
      { id: 'extended', staleMs: 25000, connect: () => this.connectExtended() },
      { id: 'lighter', staleMs: 18000, connect: () => this.connectLighter() },
    ];
    for (const s of specs) {
      const ws = this.sockets[s.id];
      const last = this.lastMsgMs[s.id];
      const isClosed = !ws || ws.readyState === WebSocket.CLOSED;
      const isStale = last > 0 && now - last > (forceCheck ? 8000 : s.staleMs);
      if (isClosed || isStale) {
        if (ws) {
          try {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            ws.close(1000);
          } catch {}
          delete this.sockets[s.id];
        }
        this.clearPing(s.id);
        s.connect();
      }
    }
  }

  private connectExtended(): void {
    if (this.isDestroyed || !this.active) return;
    try {
      const ws = new WebSocket(
        'wss://api.starknet.extended.exchange/stream.extended.exchange/v1/orderbooks/XAU-USD?depth=1'
      );
      this.sockets.extended = ws;
      this.extendedBook = { bid: 0, ask: 0 };
      ws.onopen = () => {
        if (this.isDestroyed || !this.active) return;
        this.backoffMs.extended = 1000;
        this.lastMsgMs.extended = Date.now();
        this.onConn?.('extended', true);
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string' || this.isDestroyed || !this.active) return;
        try {
          const msg = JSON.parse(e.data);
          const data = msg?.data;
          if (!data) return;
          if (Array.isArray(data.b) && data.b.length > 0 && data.b[0]?.p) {
            const p = parseFloat(String(data.b[0].p));
            const q = parseFloat(String(data.b[0].q ?? '1'));
            if (p > 0 && q > 0) this.extendedBook.bid = p;
          }
          if (Array.isArray(data.a) && data.a.length > 0 && data.a[0]?.p) {
            const p = parseFloat(String(data.a[0].p));
            const q = parseFloat(String(data.a[0].q ?? '1'));
            if (p > 0 && q > 0) this.extendedBook.ask = p;
          }
          if (this.extendedBook.bid > 0 && this.extendedBook.ask > 0) {
            const now = Date.now();
            this.lastMsgMs.extended = now;
            this.emitQuoteIfChanged('extended', this.extendedBook.bid, this.extendedBook.ask, now);
          }
        } catch {}
      };
      ws.onerror = () => this.onConn?.('extended', false);
      ws.onclose = () => {
        this.clearPing('extended');
        this.onConn?.('extended', false);
        this.scheduleReconnect('extended', this.connectExtended);
      };
    } catch {
      this.scheduleReconnect('extended', this.connectExtended);
    }
  }

  private connectLighter(): void {
    if (this.isDestroyed || !this.active) return;
    try {
      const ws = new WebSocket('wss://mainnet.zklighter.elliot.ai/stream?readonly=true');
      this.sockets.lighter = ws;
      this.lighterBids.clear();
      this.lighterAsks.clear();
      ws.onopen = () => {
        if (this.isDestroyed || !this.active) return;
        this.backoffMs.lighter = 1000;
        this.lastMsgMs.lighter = Date.now();
        this.onConn?.('lighter', true);
        ws.send(JSON.stringify({ type: 'subscribe', channel: 'order_book/92' }));
        this.clearPing('lighter');
        this.pingTimers.lighter = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string' || this.isDestroyed || !this.active) return;
        try {
          const msg = JSON.parse(e.data);
          if (msg?.type === 'ping') {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'pong' }));
            }
            return;
          }
          const ob = msg?.order_book;
          if (!ob) return;
          const isSnapshot =
            msg.type === 'subscribed/order_book' ||
            (this.lighterBids.size === 0 && this.lighterAsks.size === 0);
          if (isSnapshot) {
            this.lighterBids.clear();
            this.lighterAsks.clear();
          }
          if (Array.isArray(ob.bids)) {
            for (let i = 0; i < ob.bids.length; i++) {
              const lvl = ob.bids[i];
              const p = parseFloat(String(lvl?.price ?? '0'));
              const s = parseFloat(String(lvl?.size ?? '0'));
              if (p > 0) {
                if (s <= 0) this.lighterBids.delete(p);
                else this.lighterBids.set(p, s);
              }
            }
          }
          if (Array.isArray(ob.asks)) {
            for (let i = 0; i < ob.asks.length; i++) {
              const lvl = ob.asks[i];
              const p = parseFloat(String(lvl?.price ?? '0'));
              const s = parseFloat(String(lvl?.size ?? '0'));
              if (p > 0) {
                if (s <= 0) this.lighterAsks.delete(p);
                else this.lighterAsks.set(p, s);
              }
            }
          }
          let bestBid = 0;
          for (const p of this.lighterBids.keys()) {
            if (p > bestBid) bestBid = p;
          }
          let bestAsk = Infinity;
          for (const p of this.lighterAsks.keys()) {
            if (p < bestAsk) bestAsk = p;
          }
          if (bestBid > 0 && Number.isFinite(bestAsk) && bestBid < bestAsk) {
            const now = Date.now();
            this.lastMsgMs.lighter = now;
            this.emitQuoteIfChanged('lighter', bestBid, bestAsk, now);
          }
        } catch {}
      };
      ws.onerror = () => this.onConn?.('lighter', false);
      ws.onclose = () => {
        this.clearPing('lighter');
        this.onConn?.('lighter', false);
        this.scheduleReconnect('lighter', this.connectLighter);
      };
    } catch {
      this.scheduleReconnect('lighter', this.connectLighter);
    }
  }

  private parseSwissquotePayload(payload: unknown): { bid: number; ask: number } | null {
    if (!payload) return null;
    // Simplified proxy object `{ bid, ask }`
    if (!Array.isArray(payload) && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      const bid = Number(obj.bid ?? obj.bidPrice);
      const ask = Number(obj.ask ?? obj.askPrice);
      if (bid > 0 && ask > 0) return { bid, ask };
    }
    // Native Swissquote public-quotes array: pick 'elite' profile (fallback 'prime' / first)
    if (Array.isArray(payload)) {
      let fallback: { bid: number; ask: number } | null = null;
      for (let i = 0; i < payload.length; i++) {
        const entry = payload[i] as { spreadProfilePrices?: Array<{ spreadProfile?: string; bid?: number; ask?: number }> };
        const profiles = entry?.spreadProfilePrices;
        if (!Array.isArray(profiles)) continue;
        for (let j = 0; j < profiles.length; j++) {
          const prof = profiles[j];
          const bid = Number(prof?.bid);
          const ask = Number(prof?.ask);
          if (!(bid > 0 && ask > 0)) continue;
          if (prof.spreadProfile === 'elite') {
            return { bid, ask };
          }
          if (!fallback) fallback = { bid, ask };
        }
      }
      return fallback;
    }
    return null;
  }

  private stopSwissquotePoller(): void {
    this.swissquotePollGen++;
    if (this.swissquotePollTimer) {
      clearTimeout(this.swissquotePollTimer);
      this.swissquotePollTimer = null;
    }
    if (this.swissquoteEventSource) {
      try {
        this.swissquoteEventSource.close();
      } catch {}
      this.swissquoteEventSource = null;
    }
    if (this.swissquoteConnected) {
      this.swissquoteConnected = false;
      this.onConn?.('swissquote', false);
    }
    this.swissquoteErrCount = 0;
  }

  private startSwissquotePoller(): void {
    const url = this.swissquoteProxyUrl;
    if (!url || !this.active || this.isDestroyed) return;
    const gen = ++this.swissquotePollGen;
    const wantsSse = /(?:\/sse|\/events|\/stream|[?&]sse=1)/i.test(url) && typeof EventSource !== 'undefined';

    if (wantsSse) {
      try {
        const es = new EventSource(url);
        this.swissquoteEventSource = es;
        es.onopen = () => {
          if (gen !== this.swissquotePollGen) return;
          this.swissquoteErrCount = 0;
          if (!this.swissquoteConnected) {
            this.swissquoteConnected = true;
            this.onConn?.('swissquote', true);
          }
        };
        es.onmessage = (ev) => {
          if (gen !== this.swissquotePollGen || typeof ev.data !== 'string') return;
          try {
            const parsed = this.parseSwissquotePayload(JSON.parse(ev.data));
            if (parsed) {
              if (!this.swissquoteConnected) {
                this.swissquoteConnected = true;
                this.onConn?.('swissquote', true);
              }
              this.emitQuoteIfChanged('swissquote', parsed.bid, parsed.ask, Date.now());
            }
          } catch {}
        };
        es.onerror = () => {
          if (gen !== this.swissquotePollGen) return;
          try {
            es.close();
          } catch {}
          if (this.swissquoteEventSource === es) this.swissquoteEventSource = null;
          if (this.swissquoteConnected) {
            this.swissquoteConnected = false;
            this.onConn?.('swissquote', false);
          }
          // Fall back to HTTP JSON polling if SSE endpoint is unavailable
          this.scheduleSwissquoteHttpPoll(url, gen, 250);
        };
        return;
      } catch {
        // Fall through to HTTP JSON polling
      }
    }

    this.scheduleSwissquoteHttpPoll(url, gen, 0);
  }

  private scheduleSwissquoteHttpPoll(url: string, gen: number, delayMs: number): void {
    if (gen !== this.swissquotePollGen || !this.active || this.isDestroyed) return;
    this.swissquotePollTimer = setTimeout(async () => {
      if (gen !== this.swissquotePollGen || !this.active || this.isDestroyed) return;
      const t0 = performance.now();
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 1500);
      try {
        const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(tid);
        if (!res.ok) throw new Error('HTTP error');
        const json = await res.json();
        const parsed = this.parseSwissquotePayload(json);
        if (parsed && gen === this.swissquotePollGen && this.active && !this.isDestroyed) {
          this.swissquoteErrCount = 0;
          if (!this.swissquoteConnected) {
            this.swissquoteConnected = true;
            this.onConn?.('swissquote', true);
          }
          this.emitQuoteIfChanged('swissquote', parsed.bid, parsed.ask, Date.now());
        }
        const elapsed = performance.now() - t0;
        this.scheduleSwissquoteHttpPoll(url, gen, Math.max(0, Math.round(100 - elapsed)));
      } catch {
        clearTimeout(tid);
        this.swissquoteErrCount++;
        if (this.swissquoteErrCount >= 5 && this.swissquoteConnected) {
          this.swissquoteConnected = false;
          this.onConn?.('swissquote', false);
        }
        const backoff = Math.min(2000, 150 * this.swissquoteErrCount);
        this.scheduleSwissquoteHttpPoll(url, gen, backoff);
      }
    }, delayMs);
  }
}

/**
 * Runs MarketStreamManager + GoldPeerStreamManager + UpstreamGoldLeadManager inside a Dedicated Web Worker
 * so WebSocket parsing and peer feeds never suffer main-thread canvas stalls or
 * background-tab timer throttling. Transparently falls back to in-thread if Workers
 * are unavailable.
 */
export class WorkerStreamBridge {
  private callbacks: StreamCallbacks;
  private worker: Worker | null = null;
  private fallbackManager: MarketStreamManager | null = null;
  private fallbackPeers: GoldPeerStreamManager | null = null;
  private fallbackUpstreamLeads: UpstreamGoldLeadManager | null = null;
  private isWorkerMode: boolean = false;
  private symbol: MarketSymbol;
  private swissquoteProxyUrl: string | null = null;

  constructor(callbacks: StreamCallbacks, initialSymbol: MarketSymbol = 'XAUUSDT') {
    this.callbacks = callbacks;
    this.symbol = initialSymbol;
  }

  public isUsingWorker(): boolean {
    return this.isWorkerMode;
  }

  public connect(): void {
    if (typeof Worker !== 'undefined') {
      try {
        const worker = new Worker(new URL('../workers/marketStreamWorker.ts', import.meta.url), {
          type: 'module',
        });
        this.worker = worker;
        this.isWorkerMode = true;
        worker.onmessage = (ev: MessageEvent) => {
          const msg = ev.data;
          if (!msg || !msg.type) return;
          if (msg.type === 'tick') {
            if (typeof msg.clockSkewMs === 'number' && typeof msg.transportFloorMs === 'number') {
              clockCalibrator.applyExternalCalibration(msg.clockSkewMs, msg.transportFloorMs);
            }
            if (msg.bookTicker) {
              this.callbacks.onBookTicker(msg.bookTicker, msg.bookSource || msg.source);
            }
            if (msg.depth) {
              const d = msg.depth;
              this.callbacks.onDepthSnapshot?.(
                d.bidPrice,
                d.bidQty,
                d.askPrice,
                d.askQty,
                d.bidDepth5,
                d.askDepth5,
                d.timeMs,
                d.bids5,
                d.asks5,
                d.l5Imb
              );
            }
            this.callbacks.onTradeTick(
              msg.timeMs,
              msg.price,
              msg.qty,
              msg.isBuyerMaker,
              msg.source,
              msg.exchangeTimeMs,
              msg.isBookLead,
              msg.latencyMs
            );
          } else if (msg.type === 'bookDepth') {
            this.callbacks.onBookTicker(msg.bookTicker, msg.source);
            this.callbacks.onDepthSnapshot?.(
              msg.bookTicker.bidPrice,
              msg.bookTicker.bidQty,
              msg.bookTicker.askPrice,
              msg.bookTicker.askQty,
              msg.bidDepth5,
              msg.askDepth5,
              msg.timeMs,
              msg.bids5,
              msg.asks5,
              msg.l5Imb
            );
          } else if (msg.type === 'book') {
            this.callbacks.onBookTicker(msg.bookTicker, msg.source);
          } else if (msg.type === 'depth') {
            this.callbacks.onDepthSnapshot?.(
              msg.bidPrice,
              msg.bidQty,
              msg.askPrice,
              msg.askQty,
              msg.bidDepth5,
              msg.askDepth5,
              msg.timeMs,
              msg.bids5,
              msg.asks5,
              msg.l5Imb
            );
          } else if (msg.type === 'depth20') {
            this.callbacks.onDepth20?.(msg.l20Imb, msg.bidWeight20, msg.askWeight20, msg.timeMs);
          } else if (msg.type === 'markIndex') {
            this.callbacks.onMarkIndex?.(msg.markPrice, msg.indexPrice, msg.timeMs, msg.fundingRate);
          } else if (msg.type === 'peer') {
            this.callbacks.onPeerQuote?.(msg.id, msg.bid, msg.ask, msg.timeMs);
          } else if (msg.type === 'peerConn') {
            this.callbacks.onPeerConnection?.(msg.id, msg.connected);
          } else if (msg.type === 'upstreamLead') {
            this.callbacks.onUpstreamLeadQuote?.(msg.venue, msg.bid, msg.ask, msg.timeMs);
          } else if (msg.type === 'upstreamLeadConn') {
            this.callbacks.onUpstreamLeadConnection?.(msg.venue, msg.connected);
          } else if (msg.type === 'conn') {
            this.callbacks.onConnectionChange(msg.stream, msg.connected);
          } else if (msg.type === 'sim') {
            this.callbacks.onSimulationChange?.(msg.isSimulated);
          }
        };
        worker.onerror = () => {
          // Fallback to in-thread if worker fails to load
          this.isWorkerMode = false;
          this.worker?.terminate();
          this.worker = null;
          this.startInThreadFallback();
        };
        worker.postMessage({
          cmd: 'connect',
          symbol: this.symbol,
          swissquoteProxyUrl: this.swissquoteProxyUrl,
        });
        return;
      } catch {
        this.isWorkerMode = false;
      }
    }
    this.startInThreadFallback();
  }

  private startInThreadFallback(): void {
    if (this.fallbackManager) return;
    clockCalibrator.start();
    const wrappedCallbacks: StreamCallbacks = {
      ...this.callbacks,
      onTradeTick: (timeMs, price, qty, isBuyerMaker, source, exchangeTimeMs, isBookLead) => {
        const latencyMs =
          exchangeTimeMs > 0
            ? clockCalibrator.getCalibratedLatency(exchangeTimeMs)
            : clockCalibrator.getLastTransportFloorMs();
        this.callbacks.onTradeTick(
          timeMs,
          price,
          qty,
          isBuyerMaker,
          source,
          exchangeTimeMs,
          isBookLead,
          latencyMs
        );
      },
    };
    this.fallbackManager = new MarketStreamManager(wrappedCallbacks, this.symbol);
    this.fallbackManager.connect();
    this.fallbackPeers = new GoldPeerStreamManager(
      (id, bid, ask, timeMs) => this.callbacks.onPeerQuote?.(id, bid, ask, timeMs),
      (id, conn) => this.callbacks.onPeerConnection?.(id, conn)
    );
    this.fallbackUpstreamLeads = new UpstreamGoldLeadManager(
      (venue, bid, ask, timeMs) => this.callbacks.onUpstreamLeadQuote?.(venue, bid, ask, timeMs),
      (venue, conn) => this.callbacks.onUpstreamLeadConnection?.(venue, conn)
    );
    if (this.swissquoteProxyUrl) {
      this.fallbackUpstreamLeads.setSwissquoteProxyUrl(this.swissquoteProxyUrl);
    }
    if (isGoldSymbol(this.symbol)) {
      this.fallbackPeers.start();
      this.fallbackUpstreamLeads.start();
    }
  }

  public setSwissquoteProxyUrl(url: string | null): void {
    this.swissquoteProxyUrl = url;
    if (this.worker) {
      this.worker.postMessage({ cmd: 'setSwissquoteProxyUrl', url });
    } else {
      this.fallbackUpstreamLeads?.setSwissquoteProxyUrl(url);
    }
  }

  public setSymbol(symbol: MarketSymbol, anchorPrice: number = 0): void {
    this.symbol = symbol;
    if (this.worker) {
      this.worker.postMessage({ cmd: 'setSymbol', symbol, anchorPrice });
    } else if (this.fallbackManager) {
      this.fallbackManager.setSymbol(symbol, anchorPrice);
      if (isGoldSymbol(symbol)) {
        this.fallbackPeers?.start();
        this.fallbackUpstreamLeads?.start();
      } else {
        this.fallbackPeers?.stop();
        this.fallbackUpstreamLeads?.stop();
      }
    }
  }

  public setAnchorPrice(price: number): void {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'setAnchorPrice', price });
    } else {
      this.fallbackManager?.setAnchorPrice(price);
    }
  }

  public reconnectNow(): void {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'reconnectNow' });
    } else {
      this.fallbackManager?.reconnectNow();
    }
  }

  public verifyAndHealConnections(): void {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'verifyAndHeal' });
    } else {
      this.fallbackManager?.verifyAndHealConnections();
      this.fallbackPeers?.verifyAndHeal();
      this.fallbackUpstreamLeads?.verifyAndHeal();
    }
  }

  public setSimulationMode(enabled: boolean, isManual: boolean = true): void {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'setSimulation', enabled, isManual });
    } else {
      this.fallbackManager?.setSimulationMode(enabled, isManual);
      if (enabled) {
        this.fallbackPeers?.stop();
        this.fallbackUpstreamLeads?.stop();
      } else if (isGoldSymbol(this.symbol)) {
        this.fallbackPeers?.start();
        this.fallbackUpstreamLeads?.start();
      }
    }
  }

  public injectImpulse(direction: 'long' | 'short', amountUsd: number = 42): void {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'injectImpulse', direction, amountUsd });
    } else {
      this.fallbackManager?.injectImpulse(direction, amountUsd);
    }
  }

  public disconnect(): void {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'disconnect' });
      this.worker.terminate();
      this.worker = null;
    }
    if (this.fallbackManager) {
      clockCalibrator.stop();
      this.fallbackManager.disconnect();
      this.fallbackManager = null;
    }
    this.fallbackPeers?.stop();
    this.fallbackPeers = null;
    this.fallbackUpstreamLeads?.stop();
    this.fallbackUpstreamLeads = null;
  }
}
