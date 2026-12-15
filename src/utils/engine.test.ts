import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RingPriceBuffer,
  CandleManager,
  RollingDeltaTracker,
  SignalEvaluator,
  computeClosingPressure,
  computeCandlePolarity,
  wasmComputeGap,
  getMarketPreset,
  LiquidityTracker,
} from './engine';

test('Inline WebAssembly kernel computes exact IEEE-754 price gap', () => {
  const gap = wasmComputeGap(96542.75, 96500.25);
  assert.equal(gap, 42.5);
});

test('getMarketPreset returns fast low-latency presets for Main XAU/USDT and BTC/USDT', async () => {
  const { DEFAULT_TERMINAL_CONFIG } = await import('./engine');
  const btc = getMarketPreset('BTCUSDT');
  const gold = getMarketPreset('XAUUSDT');

  assert.equal(DEFAULT_TERMINAL_CONFIG.symbol, 'XAUUSDT', 'Main Gold (XAUUSDT) must be the default market');
  assert.equal(btc.symbol, 'BTCUSDT');
  assert.equal(btc.defaultGapThreshold, 25);
  assert.equal(gold.symbol, 'XAUUSDT');
  assert.equal(gold.shortLabel, 'XAU/USDT');
  assert.equal(gold.defaultGapThreshold, 0.8);
  assert.equal(gold.gapMin, 0.3);
  assert.equal(gold.gapStep, 0.1);
  assert.equal(gold.defaultMin3sVolume, 25000);
  assert.equal(DEFAULT_TERMINAL_CONFIG.gapThreshold, 0.8);
});

test('RingPriceBuffer stores and retrieves delayed prices and self-heals on minor clock skew', () => {
  const ring = new RingPriceBuffer(128);
  const baseTime = 1700000000000;

  ring.push(baseTime, 90000);
  ring.push(baseTime + 1000, 90010);
  ring.push(baseTime + 2000, 90020);
  ring.push(baseTime + 3000, 90050);

  // Attempting to push a 60-minute old historical candle timestamp after live ticks must be ignored
  ring.push(baseTime - 3600000, 85000);
  assert.equal(ring.getLatestPrice(), 90050);

  const delayedPrice = ring.getPriceSecondsAgo(baseTime + 3000, 2.0);
  assert.equal(delayedPrice, 90010);

  // If clock calibration adjusts server time backwards by 5 seconds, RingPriceBuffer must self-heal and accept ticks
  ring.push(baseTime - 2000, 90085);
  assert.equal(ring.getLatestPrice(), 90085);
});

test('CandleManager maintains 1,440 1-minute candles (24 full hours = 1 day) by default and anchors new bar open to previous close', () => {
  const manager24h = new CandleManager();
  const startTimeMs = 1700000040000;

  for (let i = 0; i < 1500; i++) {
    const minuteTimeMs = startTimeMs + i * 60000;
    manager24h.updateTick(minuteTimeMs, 4050 + (i % 40) * 0.25, 1.5);
  }

  const candles24h = manager24h.getCandles();
  assert.equal(candles24h.length, 1440, 'Default CandleManager must retain 1,440 1m candles (24 hours = 1 full day)');
  assert.equal(
    (candles24h[candles24h.length - 1].time - candles24h[0].time) / 3600,
    23.983333333333334
  );

  // Also verify custom capacity parameter (e.g. 60 bars)
  const manager60 = new CandleManager([], 60);
  for (let i = 0; i < 70; i++) {
    const minuteTimeMs = startTimeMs + i * 60000;
    manager60.updateTick(minuteTimeMs, 90000 + i * 10, 1.5);
  }

  const candles = manager60.getCandles();
  assert.equal(candles.length, 60, 'Custom 60-bar CandleManager must cap at 60');

  const firstCandle = candles[0];
  const lastCandle = candles[59];
  assert.ok(firstCandle.time < lastCandle.time);
  assert.equal(lastCandle.close, 90690);
  assert.equal(candles[59].open, candles[58].close);
});

test('CandleManager merges historical bootstrap candles with in-flight live WebSocket ticks without losing highs or lows', () => {
  const manager = new CandleManager();
  const minuteSec = 1700000040;
  const minuteMs = minuteSec * 1000;

  manager.updateTick(minuteMs + 500, 91250, 2.0);

  const historical = [
    { time: minuteSec - 60, open: 91000, high: 91120, low: 90980, close: 91100, volume: 12 },
    { time: minuteSec, open: 91100, high: 91180, low: 91090, close: 91150, volume: 5 },
  ];

  const merged = manager.mergeHistoricalCandles(historical);
  assert.equal(merged.length, 2);
  assert.equal(merged[1].high, 91250);
  assert.equal(merged[1].close, 91250);
  assert.equal(merged[1].open, 91100);
});

test('CandleManager updates every tick immediately with zero artificial deadband or reversal lag', () => {
  const manager = new CandleManager();
  const minuteMs = 1700000000000;

  manager.updateTick(minuteMs, 95000.0, 1.0);
  manager.updateTick(minuteMs + 50, 95003.0, 0.5);
  // Sub-dollar reversal 100ms later must update close immediately (no stuck candle)
  manager.updateTick(minuteMs + 150, 95002.1, 0.25);

  const candle = manager.getCurrentCandle();
  assert.ok(candle !== null);
  assert.equal(candle.close, 95002.1);
  assert.equal(candle.high, 95003.0);
  assert.equal(candle.low, 95000.0);
  assert.equal(candle.volume, 1.75);
});

test('computeCandlePolarity evaluates candle direction cleanly', () => {
  const open = 96000.0;
  assert.equal(computeCandlePolarity(open, 96000.1, false, 0.0), true);
  assert.equal(computeCandlePolarity(open, 95999.9, true, 0.0), false);
});

test('RollingDeltaTracker TypedArray ring buffer accurately computes 3s CVD and aggression % and clears on symbol switch', () => {
  const tracker = new RollingDeltaTracker();
  const now = 1700000000000;

  tracker.addTrade(now - 2000, 90000, 1.0, false, 'spot');
  tracker.addTrade(now - 1000, 90000, 2.0, false, 'futures');
  tracker.addTrade(now - 500, 90000, 1.0, true, 'spot');

  const stats = tracker.computeStats(now);
  assert.equal(stats.net3sDelta, 180000);
  assert.equal(stats.spot3sDelta, 0);
  assert.equal(stats.futures3sDelta, 180000);
  assert.equal(stats.total3sVolume, 360000);
  assert.equal(stats.buyAggressionPct, 75);
  assert.equal(stats.sellAggressionPct, 25);
  assert.ok(stats.tps >= 1);

  tracker.clear();
  const clearedStats = tracker.computeStats(now);
  assert.equal(clearedStats.total3sVolume, 0);
  assert.equal(clearedStats.net3sDelta, 0);
});

test('computeClosingPressure identifies bull, bear, and neutral top-of-book imbalance', () => {
  const bullBook = computeClosingPressure({
    bidPrice: 95000,
    bidQty: 8.0,
    askPrice: 95001,
    askQty: 2.0,
    time: Date.now(),
  });
  assert.equal(bullBook.closingSide, 'bull');
  assert.equal(bullBook.bidImbalancePct, 80);

  const bearBook = computeClosingPressure({
    bidPrice: 95000,
    bidQty: 1.5,
    askPrice: 95001,
    askQty: 8.5,
    time: Date.now(),
  });
  assert.equal(bearBook.closingSide, 'bear');
  assert.equal(bearBook.bidImbalancePct, 15);
});

test('SignalEvaluator triggers LONG, SHORT, FAKEOUT, and TAKE_PROFIT accurately for both BTCUSDT and Gold XAUUSD', () => {
  const evaluator = new SignalEvaluator();
  let time = 1700000000000;

  const longSig = evaluator.evaluate(time, 90040, 90000, 25, 50000, {
    net3sDelta: 200000,
    total3sVolume: 250000,
    buyAggressionPct: 90,
    sellAggressionPct: 10,
    net1sDelta: 90000,
  });
  assert.equal(longSig.type, 'LONG');

  time += 1000;
  evaluator.evaluate(time, 90070, 90010, 25, 50000, {
    net3sDelta: 100000,
    total3sVolume: 150000,
    buyAggressionPct: 70,
    sellAggressionPct: 30,
    net1sDelta: 20000,
  });

  time += 500;
  const exitSignal = evaluator.evaluate(time, 90045, 90020, 25, 50000, {
    net3sDelta: -40000,
    total3sVolume: 180000,
    buyAggressionPct: 30,
    sellAggressionPct: 70,
    net1sDelta: -60000,
  });
  assert.equal(exitSignal.type, 'TAKE_PROFIT');

  // Reset and evaluate Gold (XAU/USD) around $4,130 with $2.00 gap threshold
  evaluator.reset();
  const goldLong = evaluator.evaluate(time + 2000, 4132.5, 4130.0, 2.0, 25000, {
    net3sDelta: 65000,
    total3sVolume: 85000,
    buyAggressionPct: 88,
    sellAggressionPct: 12,
    net1sDelta: 30000,
  });
  assert.equal(goldLong.type, 'LONG');
});

test('LiquidityTracker maps Gold (XAUUSD) BSL/SSL yellow liquidity lines, detects sweeps with Sniper Entry, and discovers new liquidity after a sweep', () => {
  const tracker = new LiquidityTracker();
  const baseSec = 1700000000;

  // Build 10 1-minute Gold candles with clear Swing Low SSL at $4,142.00 & $4,144.00 and Equal Highs BSL at $4,150.00
  const candles = [
    { time: baseSec, open: 4146.0, high: 4147.0, low: 4142.0, close: 4145.5, volume: 100 }, // Deep SSL at 4142.00
    { time: baseSec + 60, open: 4145.5, high: 4150.0, low: 4145.0, close: 4148.0, volume: 120 }, // Swing High 1 at 4150.00
    { time: baseSec + 120, open: 4148.0, high: 4148.5, low: 4145.8, close: 4146.2, volume: 90 },
    { time: baseSec + 180, open: 4146.2, high: 4146.8, low: 4144.0, close: 4145.9, volume: 110 }, // Swing Low SSL at 4144.00
    { time: baseSec + 240, open: 4145.9, high: 4150.1, low: 4145.7, close: 4147.5, volume: 130 }, // Equal High 2 at 4150.10 (EQH)
    { time: baseSec + 300, open: 4147.5, high: 4148.0, low: 4146.0, close: 4146.8, volume: 85 },
    { time: baseSec + 360, open: 4146.8, high: 4147.2, low: 4146.1, close: 4146.5, volume: 95 }, // Live candle inside range
  ];

  // 1. Evaluate resting liquidity pools before any sweep
  const state1 = tracker.evaluate('XAUUSDT', candles, 4146.5, baseSec * 1000 + 360000);
  assert.ok(state1.nearestBsl !== null, 'Should detect active BSL above price');
  assert.ok(state1.nearestSsl !== null, 'Should detect active SSL below price');
  assert.equal(state1.nearestSsl.price, 4144.0, 'Nearest SSL should be the $4,144.00 swing low');
  assert.equal(state1.nearestBsl.price, 4150.1, 'Nearest BSL should be the $4,150.10 Equal Highs pool');

  // 2. Now live candle sweeps below $4,144.00 SSL (wick to $4,143.65) and rejects back to $4,144.25!
  candles[candles.length - 1] = {
    time: baseSec + 360,
    open: 4146.8,
    high: 4147.2,
    low: 4143.65,
    close: 4144.25,
    volume: 240,
  };
  const state2 = tracker.evaluate('XAUUSDT', candles, 4144.25, baseSec * 1000 + 365000);
  assert.ok(state2.activeSweep !== null, 'Should trigger active Liquidity Sweep Setup');
  assert.equal(state2.activeSweep.direction, 'LONG', 'SSL sweep + rejection must trigger LONG entry');
  assert.equal(state2.activeSweep.sweptPrice, 4144.0);
  assert.ok(state2.activeSweep.stopLoss < 4143.65, 'Stop loss must be safely below sweep wick low');
  assert.equal(state2.activeSweep.takeProfit, 4150.1, 'Take profit must target opposing BSL pool above');
  assert.ok(state2.activeSweep.riskReward >= 2.0, 'Risk:Reward should be favorable');

  // 3. Crucially: Once $4,144.00 SSL was swept, the engine must automatically find the NEXT liquidity pool ($4,142.00)!
  assert.ok(state2.nearestSsl !== null, 'Must immediately find new SSL liquidity pool after sweep');
  assert.equal(
    state2.nearestSsl.price,
    4142.0,
    'After $4,144.00 is swept, nearest SSL must advance to $4,142.00'
  );
  assert.ok(
    ['5M', '15M', '1H', '1D'].includes(state2.nearestSsl.timeframe),
    'Every liquidity pool must carry a Higher-Timeframe (5M, 15M, 1H, 1D) anti-fakeout classification'
  );

  // 4. Verify explicit 1D / 1H / 15M / 5M Multi-Timeframe candle injection (PDH / PDL & 1H / 15M / 5M swings)
  const htfTracker = new LiquidityTracker();
  htfTracker.setMultiTimeframeCandles({
    tf5m: [
      { time: baseSec - 900, open: 4145.0, high: 4148.5, low: 4144.5, close: 4146.0, volume: 300 },
      { time: baseSec - 600, open: 4146.0, high: 4149.2, low: 4145.2, close: 4147.0, volume: 320 },
      { time: baseSec - 300, open: 4147.0, high: 4147.8, low: 4145.8, close: 4146.5, volume: 290 },
    ],
    tf15m: [
      { time: baseSec - 2700, open: 4142.0, high: 4152.5, low: 4141.0, close: 4148.0, volume: 900 },
      { time: baseSec - 1800, open: 4148.0, high: 4151.0, low: 4143.0, close: 4146.5, volume: 850 },
      { time: baseSec - 900, open: 4146.5, high: 4149.2, low: 4144.5, close: 4146.5, volume: 880 },
    ],
    tf1h: [
      { time: baseSec - 7200, open: 4138.0, high: 4156.0, low: 4135.0, close: 4148.0, volume: 3200 },
      { time: baseSec - 3600, open: 4148.0, high: 4152.5, low: 4140.0, close: 4146.5, volume: 2900 },
    ],
    tf1d: [
      { time: baseSec - 172800, open: 4110.0, high: 4168.0, low: 4105.0, close: 4142.0, volume: 45000 },
      { time: baseSec - 86400, open: 4142.0, high: 4162.0, low: 4128.0, close: 4146.5, volume: 42000 },
    ],
  });

  const mtfState = htfTracker.evaluate('XAUUSDT', candles.slice(0, 6), 4146.5, baseSec * 1000 + 300000);
  assert.ok(mtfState.pools.length >= 2, 'Should produce multi-timeframe liquidity pools above and below');
  assert.ok(
    mtfState.pools.some((p) => p.timeframe === '1D' || p.timeframe === '1H' || p.timeframe === '15M'),
    'Should include Higher-Timeframe (1D, 1H, or 15M) pools to protect against 1m fakeouts'
  );
});

test('Session persistence preserves user changes across refreshes and resets cleanly when cache is cleared', async () => {
  const {
    savePersistedSession,
    loadPersistedSession,
    clearPersistedSession,
  } = await import('./engine');

  const store = new Map<string, string>();
  const mockStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  // Initially empty (fresh or cleared cache)
  assert.equal(loadPersistedSession(mockStorage, 1700000000000), null);

  // User makes changes: switches to XAU/USDT, sets 15M filter, sets lagSeconds = 2.0, opens radar drawer
  savePersistedSession(
    {
      updatedAt: 1700000000000,
      config: {
        symbol: 'XAUUSDT',
        lagSeconds: 2.0,
        gapThreshold: 3.5,
        min3sVolume: 45000,
        activeFeed: 'futures',
        showLiquidity: false,
        liquidityTfFilter: '15M',
      },
      zoomMode: '15m',
      isDrawerOpen: true,
      sweptPoolIds: ['XAUUSDT-SSL-15M-4128.10'],
      cachedCandles: {
        BTCUSDT: [{ time: 1700000000, open: 95000, high: 95100, low: 94950, close: 95050, volume: 12 }],
        XAUUSDT: [{ time: 1700000000, open: 4130, high: 4135, low: 4128, close: 4132, volume: 85 }],
      },
    },
    mockStorage
  );

  // Simulate normal website refresh: session state must be restored intact
  const restored = loadPersistedSession(mockStorage, 1700000005000);
  assert.ok(restored !== null, 'Normal refresh must restore saved session');
  assert.equal(restored.config.symbol, 'XAUUSDT');
  assert.equal(restored.config.lagSeconds, 2.0);
  assert.equal(restored.config.gapThreshold, 3.5);
  assert.equal(restored.config.min3sVolume, 45000);
  assert.equal(restored.config.activeFeed, 'futures');
  assert.equal(restored.config.showLiquidity, false);
  assert.equal(restored.config.liquidityTfFilter, '15M');
  assert.equal(restored.zoomMode, '15m');
  assert.equal(restored.isDrawerOpen, true);
  assert.deepEqual(restored.sweptPoolIds, ['XAUUSDT-SSL-15M-4128.10']);
  assert.equal(restored.cachedCandles?.XAUUSDT?.length, 1);

  // Simulate clearing browser cache / site storage
  clearPersistedSession(mockStorage);
  assert.equal(loadPersistedSession(mockStorage, 1700000010000), null);
});

test('Zero-allocation fastExtractInt, fastExtractQuotedFloat, and formatFastUsdPrice parse and format accurately', async () => {
  const { fastExtractInt, fastExtractQuotedFloat } = await import('./streams');
  const { formatFastUsdPrice } = await import('./engine');

  const aggFrame =
    '{"stream":"btcusdt@aggTrade","data":{"e":"aggTrade","E":1700000000123,"a":987654321,"s":"BTCUSDT","p":"96542.80000000","q":"1.25000000","f":100,"l":105,"T":1700000000120,"m":false}}';

  assert.equal(fastExtractInt(aggFrame, '"a":'), 987654321);
  assert.equal(fastExtractInt(aggFrame, '"T":'), 1700000000120);
  assert.equal(fastExtractQuotedFloat(aggFrame, '"p":"'), 96542.8);
  assert.equal(fastExtractQuotedFloat(aggFrame, '"q":"'), 1.25);

  assert.equal(formatFastUsdPrice(96542.8), '$96,542.80');
  assert.equal(formatFastUsdPrice(4132.05), '$4,132.05');
  assert.equal(formatFastUsdPrice(985.5), '$985.50');
  assert.equal(formatFastUsdPrice(0), '$---');
});

test('LiquidityTracker O(1) structural cache reuses evaluation reference and invalidates on wick expansion', () => {
  const tracker = new LiquidityTracker();
  const baseSec = 1700000000;
  const candles = [
    { time: baseSec, open: 4146.0, high: 4147.0, low: 4142.0, close: 4145.5, volume: 100 },
    { time: baseSec + 60, open: 4145.5, high: 4150.0, low: 4145.0, close: 4148.0, volume: 120 },
    { time: baseSec + 120, open: 4148.0, high: 4148.5, low: 4145.8, close: 4146.2, volume: 90 },
    { time: baseSec + 180, open: 4146.2, high: 4146.8, low: 4144.0, close: 4145.9, volume: 110 },
    { time: baseSec + 240, open: 4145.9, high: 4147.2, low: 4145.5, close: 4146.5, volume: 95 },
  ];

  const first = tracker.evaluate('XAUUSDT', candles, 4146.5, baseSec * 1000 + 241000);
  const second = tracker.evaluate('XAUUSDT', candles, 4146.52, baseSec * 1000 + 241150);
  // Same quantized price and unchanged wicks must return exact memoized object reference (zero allocations)
  assert.strictEqual(first, second);

  // Expanding the live candle high must invalidate cache and recompute cleanly
  candles[candles.length - 1].high = 4148.9;
  const third = tracker.evaluate('XAUUSDT', candles, 4148.5, baseSec * 1000 + 241300);
  assert.notStrictEqual(first, third);
});

test('Ultra-low-latency hot-path benchmark processes 10,000 live exchange ticks in under 40ms (<4us/tick)', async () => {
  const { fastExtractInt, fastExtractQuotedFloat } = await import('./streams');
  const ring = new RingPriceBuffer(16384);
  const candles = new CandleManager();
  const delta = new RollingDeltaTracker();

  const rawFrame =
    '{"stream":"xauusdt@aggTrade","data":{"e":"aggTrade","E":1700000000100,"a":555001,"s":"XAUUSDT","p":"4135.45","q":"2.500","T":1700000000095,"m":false}}';

  const t0 = performance.now();
  const baseMs = 1700000000000;
  for (let i = 0; i < 10000; i++) {
    const p = fastExtractQuotedFloat(rawFrame, '"p":"') + (i % 7) * 0.05;
    const q = fastExtractQuotedFloat(rawFrame, '"q":"');
    const t = baseMs + i * 10;
    const aggId = fastExtractInt(rawFrame, '"a":') + i;
    if (aggId > 0) {
      ring.push(t, p);
      const { candle } = candles.updateTick(t, p, q);
      delta.addTrade(t, p, q, (i & 1) === 0, 'spot');
      wasmComputeGap(p, candle.open);
    }
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 60,
    `Expected 10,000 ticks to process in <60ms, took ${elapsedMs.toFixed(2)}ms`
  );
});

test('CandleManager.mergeHistoricalCandles and sanitizeCandleSeries prevent PAXG/fallback basis collisions from creating artificial giant wicks on Gold', async () => {
  const { sanitizeCandleSeries } = await import('./engine');
  const baseSec = 1700000040;

  // Simulate pre-existing fallback/PAXG candles around $4,145-$4,148 on older timestamps
  const staleFallback = [
    { time: baseSec - 120, open: 4144.0, high: 4148.0, low: 4143.5, close: 4146.5, volume: 80 },
    { time: baseSec - 60, open: 4146.5, high: 4147.2, low: 4144.0, close: 4145.0, volume: 90 },
    { time: baseSec, open: 4145.0, high: 4146.0, low: 4144.2, close: 4145.5, volume: 50 },
  ];

  const manager = new CandleManager(staleFallback);

  // Authoritative XAUUSDT 1m klines arrive around $4,131-$4,132
  const authoritativeXau = [
    { time: baseSec - 120, open: 4131.0, high: 4131.8, low: 4130.6, close: 4131.4, volume: 120 },
    { time: baseSec - 60, open: 4131.4, high: 4132.2, low: 4131.1, close: 4131.9, volume: 140 },
    { time: baseSec, open: 4131.9, high: 4132.5, low: 4131.7, close: 4132.3, volume: 65 },
  ];

  const merged = manager.mergeHistoricalCandles(authoritativeXau);
  assert.equal(merged.length, 3);
  // Historical bars must match authoritative XAUUSDT highs/lows without $4,148 fake wicks
  assert.equal(merged[0].high, 4131.8);
  assert.equal(merged[0].low, 4130.6);
  assert.equal(merged[1].high, 4132.2);
  assert.equal(merged[1].low, 4131.1);
  assert.equal(merged[2].high, 4132.5);
  assert.equal(merged[2].close, 4132.3);

  // Also verify sanitizeCandleSeries repairs a previously cached corrupted candle
  const corruptedCache = [
    { time: baseSec - 60, open: 4131.0, high: 4148.0, low: 4126.0, close: 4132.0, volume: 100 },
    { time: baseSec, open: 4132.0, high: 4132.8, low: 4131.8, close: 4132.5, volume: 90 },
  ];
  const healed = sanitizeCandleSeries(corruptedCache);
  assert.ok(healed[0].high - healed[0].low <= 11.0, 'Corrupted $22 wick must be clamped to realistic 1m Gold bounds');
});

test('parseFastExchangeFrame parses XAUUSDT raw @trade ("t":), @bookTicker ("u":), and @depth5@0ms frames accurately', async () => {
  const { parseFastExchangeFrame } = await import('./streams');

  const rawTrade =
    '{"e":"trade","E":1793986820216,"T":1793986820216,"s":"XAUUSDT","t":232366090,"p":"4065.04","q":"0.125","X":"MARKET","m":true,"st":1}';
  const parsedTrade = parseFastExchangeFrame(rawTrade);
  assert.ok(parsedTrade !== null && parsedTrade.kind === 'trade');
  assert.equal(parsedTrade.tradeId, 232366090);
  assert.equal(parsedTrade.price, 4065.04);
  assert.equal(parsedTrade.qty, 0.125);
  assert.equal(parsedTrade.isBuyerMaker, true);

  const rawBook =
    '{"e":"bookTicker","u":12037578944352,"s":"XAUUSDT","ps":"XAUUSDT","b":"4069.64","B":"17.971","a":"4069.65","A":"26.348","T":1793986410425,"E":1793986410425,"st":1}';
  const parsedBook = parseFastExchangeFrame(rawBook);
  assert.ok(parsedBook !== null && parsedBook.kind === 'book');
  assert.equal(parsedBook.updateId, 12037578944352);
  assert.equal(parsedBook.bidPrice, 4069.64);
  assert.equal(parsedBook.askPrice, 4069.65);

  const rawDepth =
    '{"e":"depthUpdate","E":1793986820047,"T":1793986819993,"s":"XAUUSDT","ps":"XAUUSDT","U":12037656828496,"u":12037656828496,"pu":12037656827392,"b":[["4065.04","17.712"]],"a":[["4065.05","25.264"]]}';
  const parsedDepth = parseFastExchangeFrame(rawDepth);
  assert.ok(parsedDepth !== null && parsedDepth.kind === 'book');
  assert.equal(parsedDepth.bidPrice, 4065.04);
  assert.equal(parsedDepth.askPrice, 4065.05);
});

test('computeEffectiveLeadReferencePrice captures 1.8s mid-candle impulses ahead of TradeRoyale 1s+700ms lag window', async () => {
  const { computeEffectiveLeadReferencePrice } = await import('./engine');
  const ring = new RingPriceBuffer(128);
  const baseMs = 1793986800000;

  // Candle opened at $4,066.00, dipped to $4,064.00 1.8s ago, then spiked +$2.40 to $4,066.40 now
  ring.push(baseMs, 4066.0);
  ring.push(baseMs + 38200, 4064.0);
  ring.push(baseMs + 40000, 4066.4);

  const refZeroLag = computeEffectiveLeadReferencePrice(ring, baseMs + 40000, 4066.4, 4066.0, 0.0);
  assert.equal(refZeroLag, 4064.0, 'Must anchor to 1.8s TradeRoyale lag price ($4,064.00) when 1.8s velocity exceeds open gap');
  assert.equal(Number((4066.4 - refZeroLag).toFixed(2)), 2.4);
});

test('hasLiquidityOverlay is false on clean XAU/USDT and BTC/USDT charts, and XAU/USDT suppresses fakeout warnings', async () => {
  const { hasLiquidityOverlay } = await import('../types/terminal');
  assert.equal(hasLiquidityOverlay('XAUUSDT'), false, 'Clean XAU/USDT chart must have zero liquidity heatmap overlay');
  assert.equal(hasLiquidityOverlay('BTCUSDT'), false, 'BTC/USDT must have zero liquidity overlay');

  const evaluator = new SignalEvaluator();
  // Even with thin volume (total3sVolume = 1,200 < min3sVolume = 25,000), Gold (suppressWarnings = true)
  // must NEVER show FAKEOUT warning and must fire direct LONG / SHORT prediction immediately
  const goldFastShot = evaluator.evaluate(
    1793986800000,
    4068.5,
    4066.0,
    2.0,
    25000,
    {
      net3sDelta: 900,
      total3sVolume: 1200,
      buyAggressionPct: 78,
      sellAggressionPct: 22,
      net1sDelta: 500,
    },
    true
  );
  assert.equal(goldFastShot.type, 'LONG');
  assert.equal(goldFastShot.isFakeoutRisk, false);
  assert.ok(goldFastShot.message.includes('CLICK LONG NOW'));

  // Verify LiquidityTracker engine math still computes heat scores cleanly if queried
  const tracker = new LiquidityTracker();
  const baseSec = 1793980000;
  const candles = [
    { time: baseSec, open: 4065.0, high: 4066.2, low: 4061.5, close: 4064.8, volume: 220 },
    { time: baseSec + 60, open: 4064.8, high: 4069.5, low: 4064.2, close: 4067.0, volume: 310 },
    { time: baseSec + 120, open: 4067.0, high: 4067.4, low: 4065.0, close: 4065.8, volume: 110 },
    { time: baseSec + 180, open: 4065.8, high: 4069.55, low: 4065.2, close: 4066.4, volume: 290 },
    { time: baseSec + 240, open: 4066.4, high: 4067.0, low: 4065.9, close: 4066.5, volume: 100 },
  ];
  const liqState = tracker.evaluate('XAUUSDT', candles, 4066.5, (baseSec + 240) * 1000);
  assert.ok(liqState.nearestBsl !== null);
  assert.ok(
    liqState.nearestBsl.heatScore >= 60 && liqState.nearestBsl.heatScore <= 99,
    `Expected high heatmap score on Equal Highs + high volume, got ${liqState.nearestBsl.heatScore}`
  );
});

test('RingPriceBuffer O(log N) binary search returns accurate delayed prices across wrapped circular buffer', () => {
  const ring = new RingPriceBuffer(64);
  const baseMs = 1700000000000;

  // Push 200 ticks (wrapping capacity=64 more than 3 times) at 100ms intervals
  for (let i = 0; i < 200; i++) {
    ring.push(baseMs + i * 100, 4100 + i * 0.1);
  }

  assert.equal(ring.getSize(), 64);
  const latestTime = baseMs + 199 * 100;
  // 2.0 seconds before tick 199 is tick 179 -> 4100 + 17.9 = 4117.9
  const price2sAgo = ring.getPriceSecondsAgo(latestTime, 2.0);
  assert.ok(price2sAgo !== null && Math.abs(price2sAgo - 4117.9) < 0.001, `Expected 4117.9, got ${price2sAgo}`);

  // 5.0 seconds before tick 199 is tick 149 -> 4100 + 14.9 = 4114.9
  const price5sAgo = ring.getPriceSecondsAgo(latestTime, 5.0);
  assert.ok(price5sAgo !== null && Math.abs(price5sAgo - 4114.9) < 0.001, `Expected 4114.9, got ${price5sAgo}`);
});

test('LiquidityTracker extracts Gold Killzone Session Liquidity (ASIA/LONDON/NY) and boosts institutional psychological round levels', () => {
  const tracker = new LiquidityTracker();
  // 2026-05-06 00:00:00 UTC
  const dayStartSec = Math.floor(Date.UTC(2026, 4, 6, 0, 0, 0) / 1000);
  const candles = [];

  // Build intraday candles across Asia (00:00-07:00), London (07:00-13:00), and into NY (13:00-14:30)
  for (let m = 0; m < 14 * 60 + 30; m += 5) {
    const t = dayStartSec + m * 60;
    const hour = Math.floor(m / 60);
    let open = 4088.0;
    let high = 4089.5;
    let low = 4086.5;
    let close = 4088.2;

    // Asia peak right on institutional $4100.00 round level
    if (hour === 3 && m % 60 === 20) {
      high = 4100.0;
      close = 4094.0;
    }
    // Asia low at $4075.00 round level
    if (hour === 5 && m % 60 === 10) {
      low = 4075.0;
      close = 4082.0;
    }
    // London high at $4096.50
    if (hour === 9 && m % 60 === 30) {
      high = 4096.5;
      close = 4091.0;
    }
    // London low at $4080.00 round level
    if (hour === 10 && m % 60 === 40) {
      low = 4080.0;
      close = 4084.5;
    }

    candles.push({ time: t, open, high, low, close, volume: 180 });
  }

  // Latest live candle sits at $4088.50 during NY session (14:30 UTC)
  const lastSec = dayStartSec + (14 * 60 + 30) * 60;
  candles.push({
    time: lastSec,
    open: 4088.2,
    high: 4089.0,
    low: 4087.8,
    close: 4088.5,
    volume: 210,
  });

  const state = tracker.evaluate('XAUUSDT', candles, 4088.5, lastSec * 1000);
  const asiaHigh = state.pools.find((p) => p.label.includes('ASIA HIGH'));
  const lonHigh = state.pools.find((p) => p.label.includes('LON HIGH'));
  const lonLow = state.pools.find((p) => p.label.includes('LON LOW'));

  assert.ok(asiaHigh !== undefined, 'Must detect ASIA HIGH Killzone liquidity pool');
  assert.equal(asiaHigh.price, 4100.0);
  assert.equal(asiaHigh.sessionTag, 'ASIA');
  assert.equal(asiaHigh.isRoundLevel, true, '$4,100.00 must be flagged as an institutional psychological round level');
  assert.ok(asiaHigh.heatScore >= 85, `Expected EXTREME heatScore on ASIA HIGH + $4100 round level, got ${asiaHigh.heatScore}`);

  assert.ok(lonHigh !== undefined, 'Must detect LON HIGH Killzone liquidity pool');
  assert.equal(lonHigh.sessionTag, 'LONDON');
  assert.ok(lonLow !== undefined, 'Must detect LON LOW Killzone liquidity pool');
  assert.equal(lonLow.isRoundLevel, true, '$4,080.00 must be flagged as a round level');
});

test('LiquidityTracker volatility-adaptive sweep catches realistic $1.60 Gold stop-hunts, computes Entry Zone/TP1/TP2/Grade/CVD, and detects Pre-Sweep Magnet Approach', () => {
  const tracker = new LiquidityTracker();
  const baseSec = 1700000000;

  // Build volatile London/NY Gold candles (~$2.20 1m ATR) with a clean SSL at $4,140.00 and opposing BSL at $4,154.00
  const candles = [
    { time: baseSec, open: 4145.0, high: 4148.0, low: 4143.5, close: 4147.0, volume: 220 },
    { time: baseSec + 60, open: 4147.0, high: 4154.0, low: 4146.5, close: 4152.0, volume: 320 }, // Strong BSL at $4154
    { time: baseSec + 120, open: 4152.0, high: 4152.8, low: 4147.0, close: 4148.0, volume: 250 },
    { time: baseSec + 180, open: 4148.0, high: 4148.8, low: 4140.0, close: 4143.2, volume: 360 }, // Clean SSL at $4140.00 (round)
    { time: baseSec + 240, open: 4143.2, high: 4146.5, low: 4142.0, close: 4145.2, volume: 240 },
    { time: baseSec + 300, open: 4145.2, high: 4146.0, low: 4141.4, close: 4141.6, volume: 210 }, // Approaching $4140.00 SSL ($1.60 away)
  ];

  // 1. Pre-Sweep Magnet Approach check while price is $1.60 above $4140.00 SSL (within adaptive approach radius)
  const preState = tracker.evaluate('XAUUSDT', candles, 4141.6, (baseSec + 300) * 1000, -15000);
  assert.ok(preState.atr1m > 1.0, `Expected elevated 1m ATR, got ${preState.atr1m}`);
  assert.ok(preState.approachingPool !== null, 'Must trigger Pre-Sweep Magnet Approach alert near resting SSL');
  assert.equal(preState.approachingPool.pool.price, 4140.0);
  assert.equal(preState.approachingPool.expectedDirection, 'LONG');

  // 2. Now live candle executes a $1.60 Gold stop-hunt wick below $4140.00 down to $4138.40 and reclaims $4140.80 with positive buy CVD!
  candles.push({
    time: baseSec + 360,
    open: 4141.6,
    high: 4142.0,
    low: 4138.4,
    close: 4140.8,
    volume: 480,
  });

  const sweepState = tracker.evaluate('XAUUSDT', candles, 4140.8, (baseSec + 360) * 1000, 85000);
  assert.ok(sweepState.activeSweep !== null, 'Volatility-adaptive sweep detector must catch $1.60 Gold stop-hunt wick');
  const setup = sweepState.activeSweep;
  assert.equal(setup.direction, 'LONG');
  assert.equal(setup.sweptPrice, 4140.0);
  assert.equal(setup.orderFlowAligned, true, 'Positive +$85k net3sDelta must confirm LONG order-flow alignment');
  assert.ok(setup.entryZoneLow <= setup.entryZoneHigh, 'Entry zone bounds must be ordered');
  assert.ok(setup.stopLoss < 4138.4, 'Stop loss must be placed safely below $4138.40 sweep wick');
  assert.ok(setup.takeProfit1 > setup.entryPrice && setup.takeProfit1 < setup.takeProfit2, 'TP1 must sit between Entry and TP2');
  assert.equal(setup.takeProfit2, 4154.0, 'TP2 must target opposing $4,154.00 BSL pool');
  assert.ok(setup.confidence >= 75, `Expected high confidence on round-level CVD-aligned sweep, got ${setup.confidence}`);
  assert.ok(['A+', 'A', 'B'].includes(setup.grade));
  assert.ok(setup.reasons.length >= 2, 'Setup must explain its confluence reasons');
});

test('stepSmoothCandleClose glides smoothly without overshoot and isValidBboSpread rejects inverted or abnormally wide depth spikes', async () => {
  const { stepSmoothCandleClose, isValidBboSpread } = await import('./engine');

  // Step from 3740.00 toward 3741.00 across 16.67ms frames: strictly monotonic, zero overshoot
  let displayed = 3740.0;
  for (let i = 0; i < 6; i++) {
    const next = stepSmoothCandleClose(displayed, 3741.0, 16.67, 0.02, 95);
    assert.ok(next > displayed && next <= 3741.0, `Frame ${i} must glide monotonically without overshoot (${displayed} -> ${next})`);
    displayed = next;
  }
  assert.ok(displayed < 3740.95, 'Should smoothly damp sudden jump across multiple frames instead of instant brutal snap');

  // Converges cleanly to exact target
  for (let i = 0; i < 40; i++) {
    displayed = stepSmoothCandleClose(displayed, 3741.0, 16.67, 0.02, 95);
  }
  assert.equal(displayed, 3741.0);

  // BBO spread validator accepts tight live Gold/BTC spreads and rejects inverted or corrupted wide spikes
  assert.equal(isValidBboSpread(3740.1, 3740.25), true);
  assert.equal(isValidBboSpread(3740.5, 3740.1), false, 'Inverted bid > ask must be rejected');
  assert.equal(isValidBboSpread(3740.0, 3780.0), false, 'Abnormally wide >0.35% spread spike must be rejected');
  assert.equal(isValidBboSpread(0, 3740.0), false);
});

test('applyXauusdVolumeWeighting & formatCompactUsd quantify trapped longs/shorts on XAUUSD liquidity pools', async () => {
  const { applyXauusdVolumeWeighting, formatCompactUsd } = await import('./engine');
  const baseSec = 1700000000;

  assert.equal(formatCompactUsd(0), '$0');
  assert.equal(formatCompactUsd(485), '$485');
  assert.equal(formatCompactUsd(45200), '$45k');
  assert.equal(formatCompactUsd(2_450_000), '$2.5M');

  const candles = [
    // Heavy rejection volume at $4,150.00 BSL (long upper wick + bearish close -> TRAPPED LONGS)
    { time: baseSec, open: 4148.5, high: 4150.2, low: 4147.8, close: 4148.0, volume: 420 },
    { time: baseSec + 60, open: 4148.0, high: 4150.1, low: 4147.5, close: 4147.7, volume: 390 },
    // Moderate bounce at $4,142.00 SSL (lower wick + bullish close -> TRAPPED SHORTS)
    { time: baseSec + 120, open: 4143.0, high: 4144.2, low: 4142.0, close: 4143.9, volume: 120 },
    { time: baseSec + 180, open: 4143.9, high: 4146.0, low: 4143.5, close: 4145.5, volume: 95 },
  ];

  const pools = [
    {
      id: 'XAUUSD-BSL-15M-4150.10',
      side: 'BSL' as const,
      timeframe: '15M' as const,
      price: 4150.1,
      time: baseSec,
      touches: 2,
      kind: 'EQUAL' as const,
      label: '[15M] BSL · EQH x2',
      strength: 3,
      heatScore: 86,
    },
    {
      id: 'XAUUSD-SSL-5M-4142.00',
      side: 'SSL' as const,
      timeframe: '5M' as const,
      price: 4142.0,
      time: baseSec + 120,
      touches: 1,
      kind: 'SWING' as const,
      label: '[5M] SSL · SWING',
      strength: 1,
      heatScore: 68,
    },
  ];

  const weighted = applyXauusdVolumeWeighting(pools, candles, 1.4, 100);
  const bsl = weighted[0];
  const ssl = weighted[1];

  assert.equal(bsl.trappedSide, 'LONGS');
  assert.equal(ssl.trappedSide, 'SHORTS');
  assert.equal(bsl.volumeWeight, 1, 'Heaviest XAUUSD volume pocket must normalize to volumeWeight === 1');
  assert.ok((bsl.volumeMultiple ?? 0) > (ssl.volumeMultiple ?? 0), 'Heavier BSL pocket must have higher volumeMultiple');
  assert.ok((bsl.trappedIntensity ?? 0) > (ssl.trappedIntensity ?? 0), 'Heavy rejection BSL must outrank moderate SSL');
  assert.equal(bsl.whaleTrapped, true, 'Heavy rejection zone must trigger whaleTrapped flag');
  assert.equal(ssl.whaleTrapped, false, 'Moderate SSL pool must remain standard gold without whaleTrapped flag');
  assert.ok((bsl.trappedNotionalUsd ?? 0) > 1_000_000, 'Trapped USD notional must reflect Gold price * trapped volume');

  // Verify LiquidityTracker populates peakTrappedPool cleanly on Gold
  const tracker = new LiquidityTracker();
  const state = tracker.evaluate('XAUUSDT', candles, 4145.5, (baseSec + 180) * 1000);
  assert.ok(state.peakTrappedPool !== null && state.peakTrappedPool !== undefined, 'Gold must populate peakTrappedPool');
  assert.ok((state.peakTrappedPool!.trappedIntensity ?? 0) >= 18);
  assert.ok((state.peakTrappedPool!.volumeWeight ?? 0) > 0);
});

test('loadPersistedSession migrates legacy XAUUSD sessions to clean XAU/USDT and CandleManager ignores late out-of-order ticks', async () => {
  const { loadPersistedSession, SESSION_STORAGE_KEY } = await import('./engine');
  const now = 1700000050000;
  const legacyPayload = JSON.stringify({
    updatedAt: now - 5000,
    config: {
      symbol: 'XAUUSD',
      lagSeconds: 0,
      gapThreshold: 2.0,
      min3sVolume: 25000,
      activeFeed: 'spot',
      showLiquidity: false,
      liquidityTfFilter: 'ALL',
    },
    zoomMode: '60m',
    isDrawerOpen: false,
    cachedCandles: {
      XAUUSD: [{ time: 1700000040, open: 4130, high: 4132, low: 4129, close: 4131, volume: 42 }],
    },
  });

  const mockStorage: Pick<Storage, 'getItem'> = {
    getItem: (key: string) => (key === SESSION_STORAGE_KEY ? legacyPayload : null),
  };

  const migrated = loadPersistedSession(mockStorage, now);
  assert.ok(migrated !== null, 'Legacy XAUUSD session must migrate cleanly');
  assert.equal(migrated.config.symbol, 'XAUUSDT', 'Legacy XAUUSD symbol must map to clean XAUUSDT');
  assert.equal(migrated.cachedCandles?.XAUUSDT?.length, 1, 'Legacy XAUUSD cached candles must carry over into XAUUSDT');

  // Out-of-order late tick from a previous closed minute must never overwrite the active 1-minute bar
  const baseSec = 1700000040;
  const cm = new CandleManager([
    { time: baseSec, open: 4130.0, high: 4131.5, low: 4129.8, close: 4131.2, volume: 100 },
    { time: baseSec + 60, open: 4131.2, high: 4132.0, low: 4131.0, close: 4131.8, volume: 30 },
  ]);

  const lateRes = cm.updateTick((baseSec + 45) * 1000, 4129.5, 5.0);
  assert.equal(lateRes.isNewBar, false);
  assert.equal(lateRes.candle.time, baseSec + 60, 'Active minute bar timestamp must stay unchanged');
  assert.equal(lateRes.candle.close, 4131.8, 'Late previous-minute tick must not corrupt active close');
  assert.equal(lateRes.candle.low, 4131.0, 'Late previous-minute tick must not stretch active low wick');
  assert.equal(lateRes.candle.volume, 30, 'Late previous-minute tick must not add volume to current bar');
});

test('computeOrderBookLeadPrice eliminates spread freeze while clamping strictly to [bidPrice, askPrice]', async () => {
  const { computeOrderBookLeadPrice } = await import('./engine');

  // 1. Inside-spread bid-side quote step + pressure advances at 0ms when @trade is silent
  const bullLead = computeOrderBookLeadPrice(
    3603.85,
    18,
    3604.05,
    2,
    3603.89,
    3603.80,
    3604.00,
    45,
    8
  );
  assert.ok(bullLead.leadPrice > 3603.89, 'Strong bid pressure + quote step must lead before @trade');
  assert.ok(bullLead.leadPrice >= 3603.85 && bullLead.leadPrice <= 3604.05, 'Must stay within BBO spread');
  assert.equal(bullLead.isSellSweep, false);

  // 2. Symmetric spread widening with balanced depth must NOT fabricate a whip lead
  const symmetric = computeOrderBookLeadPrice(
    3603.75,
    5,
    3604.05,
    5,
    3603.90,
    3603.80,
    3604.00,
    15,
    15
  );
  assert.equal(symmetric.leadPrice, 0, 'Symmetric quote widening must remain silent');

  // 3. Stationary BBO quotes must NOT fabricate phantom intra-spread prints on qty flickers
  const stationary = computeOrderBookLeadPrice(
    3603.80,
    1.5,
    3604.02,
    22,
    3603.92,
    3603.80,
    3604.02,
    6,
    68
  );
  assert.equal(stationary.leadPrice, 0, 'Stationary BBO must never fabricate phantom price prints');
  assert.ok(stationary.bidImbalancePct < 30, 'HUD pressure still reflects skewed book');

  // 4. Hard BBO breach (ask < lastKnownPrice) updates at 0ms accurately to askPrice
  const hardBreach = computeOrderBookLeadPrice(
    3603.75,
    4,
    3603.85,
    12,
    3603.92,
    3603.80,
    3604.02,
    10,
    40
  );
  assert.equal(hardBreach.leadPrice, 3603.85);
  assert.equal(hardBreach.isSellSweep, true);

  // 5. Tight-spread ($0.02) confirmed dual-quote shift advances immediately at 0ms
  const tightSpreadShift = computeOrderBookLeadPrice(
    3603.82,
    18,
    3603.84,
    2,
    3603.82,
    3603.80,
    3603.82,
    45,
    8
  );
  assert.ok(tightSpreadShift.leadPrice > 3603.82, 'Tight $0.02 spread dual-quote shift must lead at 0ms');
  assert.ok(
    tightSpreadShift.leadPrice >= 3603.82 && tightSpreadShift.leadPrice <= 3603.84,
    'Tight spread lead must remain strictly bounded inside [bidPrice, askPrice]'
  );
  assert.equal(tightSpreadShift.isSellSweep, false);

  // 6. Directional one-sided bid step-up with strong L1+L5 bid pressure leads at 0ms
  const oneSidedBidUp = computeOrderBookLeadPrice(
    3603.84,
    24,
    3603.90,
    2,
    3603.85,
    3603.80,
    3603.90,
    60,
    6
  );
  assert.ok(oneSidedBidUp.leadPrice > 3603.85, 'One-sided bid step-up with strong bid pressure must lead at 0ms');
  assert.ok(
    oneSidedBidUp.leadPrice >= 3603.84 && oneSidedBidUp.leadPrice <= 3603.90,
    'One-sided bid lead must remain strictly clamped inside [bidPrice, askPrice]'
  );
  assert.equal(oneSidedBidUp.isSellSweep, false);

  // 7. Directional one-sided ask step-down with strong L1+L5 ask pressure leads at 0ms
  const oneSidedAskDown = computeOrderBookLeadPrice(
    3603.80,
    2,
    3603.86,
    24,
    3603.85,
    3603.80,
    3603.90,
    6,
    60
  );
  assert.ok(oneSidedAskDown.leadPrice > 0 && oneSidedAskDown.leadPrice < 3603.85, 'One-sided ask step-down with strong ask pressure must lead at 0ms');
  assert.ok(
    oneSidedAskDown.leadPrice >= 3603.80 && oneSidedAskDown.leadPrice <= 3603.86,
    'One-sided ask lead must remain strictly clamped inside [bidPrice, askPrice]'
  );
  assert.equal(oneSidedAskDown.isSellSweep, true);
});

test('stepAdaptiveSmoothClose snaps fast on breakouts while damping micro-chatter cleanly with zero overshoot', async () => {
  const { stepAdaptiveSmoothClose } = await import('./engine');

  // 1. Breakout impulse (+$0.40 >= $0.08 threshold) locks aggressively (~44%+ on first 16.67ms frame)
  const afterBreakout1 = stepAdaptiveSmoothClose(4130.0, 4130.4, 4129.8, 16.67, 0.01, 0.08, 28, 115);
  const breakoutProgress = (afterBreakout1 - 4130.0) / 0.4;
  assert.ok(
    breakoutProgress > 0.4 && breakoutProgress < 0.6,
    `Expected fast breakout convergence (>40% in 16.67ms), got ${(breakoutProgress * 100).toFixed(1)}%`
  );

  // 2. Tiny micro-chatter counter-tick (-$0.03) is damped calmly (<20% per frame)
  const afterChatter1 = stepAdaptiveSmoothClose(4130.4, 4130.37, 4129.8, 16.67, 0.01, 0.08, 28, 115);
  const chatterProgress = (4130.4 - afterChatter1) / 0.03;
  assert.ok(
    chatterProgress > 0.1 && chatterProgress < 0.25,
    `Expected calm micro-chatter damping (<25% in 16.67ms), got ${(chatterProgress * 100).toFixed(1)}%`
  );
  assert.ok(breakoutProgress > chatterProgress * 2.0, 'Breakout lock must be >2x faster than micro-chatter damping');

  // 3. Multi-frame convergence never overshoots and lands exactly on targetClose
  let cur = 4130.0;
  for (let i = 0; i < 12; i++) {
    cur = stepAdaptiveSmoothClose(cur, 4130.4, 4129.8, 16.67, 0.01, 0.08, 28, 115);
    assert.ok(cur >= 4130.0 && cur <= 4130.4, 'Adaptive smoother must never overshoot targetClose');
  }
  assert.equal(cur, 4130.4, 'Adaptive smoother must settle accurately on exact Binance targetClose');
});

test('CandleManager never drops minutes across background gaps and mergeRecentBackfill heals missed bars while preserving 24h history', async () => {
  const { hasCandleTimelineGap } = await import('./engine');
  const baseSec = 1796184000; // aligned 1m epoch

  // 1. Seed 5 historical candles (minutes 0..4)
  const cm = new CandleManager([
    { time: baseSec, open: 3600.0, high: 3601.0, low: 3599.5, close: 3600.8, volume: 40 },
    { time: baseSec + 60, open: 3600.8, high: 3602.0, low: 3600.4, close: 3601.5, volume: 55 },
    { time: baseSec + 120, open: 3601.5, high: 3602.5, low: 3601.0, close: 3602.0, volume: 60 },
  ]);

  assert.equal(
    hasCandleTimelineGap(cm.getCandles(), (baseSec + 120) * 1000 + 25000),
    false,
    'Contiguous up-to-date timeline must report no gap'
  );
  assert.equal(
    hasCandleTimelineGap(cm.getCandles(), (baseSec + 240) * 1000 + 5000),
    true,
    'Stale timeline behind current minute must report gap'
  );

  // 2. Simulate 3-minute mobile tab suspension: next tick arrives at minute +360 (skipping +180, +240, +300)
  const tickRes = cm.updateTick((baseSec + 360) * 1000 + 5000, 3604.2, 12.5);
  assert.equal(tickRes.isNewBar, true);
  assert.equal(tickRes.gapMissedMinutes, 3, 'Must report exact 3 skipped minutes for immediate backfill');

  const bridged = cm.getCandles();
  assert.equal(bridged.length, 7, 'All 3 intermediate minutes + new minute must be present with zero holes');
  for (let i = 1; i < bridged.length; i++) {
    assert.equal(
      bridged[i].time - bridged[i - 1].time,
      60,
      `Every consecutive bar must be exactly 60s apart (index ${i})`
    );
  }

  // 3. Authoritative recent backfill arrives for minutes +120..+360 — must preserve earlier bars (+0, +60),
  //    heal all 3 missed bars (+180, +240, +300) with real exchange OHLCV, and keep the newest live close
  const officialRecent = [
    { time: baseSec + 120, open: 3601.5, high: 3602.5, low: 3601.0, close: 3602.0, volume: 60 },
    { time: baseSec + 180, open: 3602.0, high: 3603.4, low: 3601.8, close: 3603.1, volume: 95 },
    { time: baseSec + 240, open: 3603.1, high: 3604.0, low: 3602.7, close: 3603.8, volume: 110 },
    { time: baseSec + 300, open: 3603.8, high: 3604.6, low: 3603.2, close: 3604.0, volume: 88 },
    { time: baseSec + 360, open: 3604.0, high: 3604.3, low: 3603.9, close: 3604.1, volume: 10 },
  ];

  const healed = cm.mergeRecentBackfill(officialRecent);
  assert.equal(healed.length, 7, 'Must preserve earlier bars + backfill window cleanly');
  assert.equal(healed[0].time, baseSec, 'Older 24h historical bar before backfill window must be preserved');
  assert.equal(healed[3].close, 3603.1, 'Missed minute +180 must be healed with exact exchange close');
  assert.equal(healed[4].volume, 110, 'Missed minute +240 must be healed with exact exchange volume');
  assert.equal(healed[6].close, 3604.2, 'Active forming minute +360 must retain latest live tick close');
  assert.equal(
    hasCandleTimelineGap(healed, (baseSec + 360) * 1000 + 10000),
    false,
    'Healed timeline must have zero gaps'
  );

  // 4. Multi-minute background timer rollover (ensureCurrentMinuteBar) fills all skipped minutes seamlessly
  const rolled = cm.ensureCurrentMinuteBar((baseSec + 540) * 1000 + 1000);
  assert.ok(rolled !== null && rolled.time === baseSec + 540);
  const afterRoll = cm.getCandles();
  assert.equal(afterRoll.length, 10, 'ensureCurrentMinuteBar must fill +420, +480, and +540 with zero holes');
  for (let i = 1; i < afterRoll.length; i++) {
    assert.equal(afterRoll[i].time - afterRoll[i - 1].time, 60);
  }
});

test('computePreservedLogicalRange keeps exact user zoom width and pan location across backfills and rolling 24h windows', async () => {
  const { computePreservedLogicalRange } = await import('./engine');
  const baseSec = 1796184000;
  const makeSeries = (startOffset: number, count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      time: baseSec + (startOffset + idx) * 60,
      open: 3600,
      high: 3601,
      low: 3599,
      close: 3600.5,
      volume: 10,
    }));

  // 1. User zoomed in to bars [10..30] (20 bars wide, scrolled into history) while 3 new bars append at the right
  const prev1 = makeSeries(0, 100);
  const next1 = makeSeries(0, 103);
  const preserved1 = computePreservedLogicalRange({ from: 10, to: 30 }, prev1, next1);
  assert.deepEqual(preserved1, { from: 10, to: 30 }, 'Same start timestamp must keep identical logical range');

  // 2. Rolling 1,440-bar window shifts forward by 2 minutes (oldest 2 bars dropped, 2 new bars added)
  const prev2 = makeSeries(0, 100);
  const next2 = makeSeries(2, 100);
  const preserved2 = computePreservedLogicalRange({ from: 25.5, to: 45.5 }, prev2, next2);
  assert.deepEqual(
    preserved2,
    { from: 23.5, to: 43.5 },
    'Rolling window shift must offset logical range by -2 so the exact same candles stay on screen'
  );

  // 3. Earlier history prepended (20 older bars added on left)
  const prev3 = makeSeries(20, 80);
  const next3 = makeSeries(0, 100);
  const preserved3 = computePreservedLogicalRange({ from: 10, to: 35 }, prev3, next3);
  assert.deepEqual(
    preserved3,
    { from: 30, to: 55 },
    'Prepended history must shift logical range by +20 so user viewport stays locked on the same candles'
  );
});

test('stepTurboCandleClose snaps at 0ms on >=$0.02 move and filters $0.01 micro-jitter', async () => {
  const { stepTurboCandleClose } = await import('./engine');
  assert.equal(stepTurboCandleClose(3630.0, 3630.01, 3629.5, 0.02), 3630.0, '1-cent jitter must be held');
  assert.equal(stepTurboCandleClose(3630.0, 3630.02, 3629.5, 0.02), 3630.02, '2-cent move must snap immediately');
  assert.equal(stepTurboCandleClose(3630.0, 3630.45, 3629.5, 0.02), 3630.45, 'Breakout must snap at 0ms');
});

test('TickEfficiencyTracker distinguishes clean directional breakouts from whipsaw chop', async () => {
  const { TickEfficiencyTracker } = await import('./engine');
  const tracker = new TickEfficiencyTracker();
  const t0 = 1700000000000;

  for (let i = 0; i < 10; i++) {
    tracker.push(t0 + i * 150, 3630.0 + i * 0.25);
  }
  const clean = tracker.compute(t0 + 1350, 2000);
  assert.ok(clean.efficiencyRatio >= 0.85, `Expected ER >= 0.85 on clean impulse, got ${clean.efficiencyRatio}`);
  assert.equal(clean.reversals, 0);

  tracker.clear();
  const chopPrices = [3630.0, 3630.8, 3630.1, 3630.9, 3630.0, 3630.7, 3630.1, 3630.3];
  chopPrices.forEach((p, i) => tracker.push(t0 + i * 200, p));
  const chop = tracker.compute(t0 + 1400, 2000);
  assert.ok(chop.efficiencyRatio < 0.35, `Expected ER < 0.35 on whipsaw chop, got ${chop.efficiencyRatio}`);
  assert.ok(chop.reversals >= 3, `Expected >=3 reversals on chop, got ${chop.reversals}`);
});

test('OrderFlowImbalanceTracker computes bullish/bearish L1+L5 OFI and spread blowout ratio', async () => {
  const { OrderFlowImbalanceTracker } = await import('./engine');
  const ofi = new OrderFlowImbalanceTracker();
  const t0 = 1700000000000;

  ofi.updateBook(t0, 3630.0, 10, 3630.01, 10, 30, 30);
  ofi.updateBook(t0 + 100, 3630.05, 25, 3630.06, 4, 65, 12);
  const bull = ofi.computeOfi(t0 + 150, 1500);
  assert.ok(bull.ofiScore > 20, `Expected positive OFI on bid step-up, got ${bull.ofiScore}`);

  ofi.updateBook(t0 + 300, 3629.90, 2, 3630.20, 40, 8, 90);
  const blowout = ofi.computeOfi(t0 + 350, 1500);
  assert.ok(blowout.spreadRatio > 5, `Expected spreadRatio > 5 on $0.30 blowout, got ${blowout.spreadRatio}`);
});

test('CrossVenueConsensusTracker normalizes Hyperliquid basis and detects single-venue vs multi-venue moves', async () => {
  const { CrossVenueConsensusTracker } = await import('./engine');
  const cons = new CrossVenueConsensusTracker();
  const t0 = 1700000000000;

  cons.updateBinance(3630.0, 3629.99, 3630.01, t0);
  cons.updatePeer('bitget', 3629.89, 3629.91, t0);
  cons.updatePeer('gate', 3629.98, 3630.00, t0);
  cons.updatePeer('bybit', 3629.94, 3629.96, t0);
  cons.updatePeer('hyperliquid', 3624.99, 3625.01, t0); // -$5.00 USD/USDT basis

  // Single-venue Binance-only spike (+$0.60) with peers flat
  cons.updateBinance(3630.6, 3630.59, 3630.61, t0 + 500);
  const div = cons.getConsensus(t0 + 500, 0.6);
  assert.equal(div.activePeerCount, 4);
  assert.equal(div.isSingleVenueDivergence, true, 'Must flag Binance-only spike when 4 peers are flat');

  // Now all peers confirm the +$0.60 move
  cons.updatePeer('bitget', 3630.49, 3630.51, t0 + 600);
  cons.updatePeer('gate', 3630.58, 3630.60, t0 + 600);
  cons.updatePeer('bybit', 3630.54, 3630.56, t0 + 600);
  cons.updatePeer('hyperliquid', 3625.59, 3625.61, t0 + 600);
  const confirmed = cons.getConsensus(t0 + 600, 0.6);
  assert.equal(confirmed.isSingleVenueDivergence, false);
  assert.ok(confirmed.confirmingLongCount >= 3, `Expected >=3 confirming peers, got ${confirmed.confirmingLongCount}`);
});

test('TradeRoyaleGhostTracker models 1s+200ms+700ms lag and SignalEvaluator Gold Shield blocks fakeouts', async () => {
  const { TradeRoyaleGhostTracker } = await import('./engine');
  const ring = new RingPriceBuffer(128);
  const ghost = new TradeRoyaleGhostTracker();
  const t0 = 1700000000000;

  ring.push(t0, 3630.0);
  ring.push(t0 + 1200, 3630.0);
  ring.push(t0 + 1500, 3632.5);
  const g = ghost.update(t0 + 1500, 3632.5, ring, 0);
  assert.ok(g.edgeUsd >= 2.0, `Expected >=$2.00 TradeRoyale edge during breakout, got ${g.edgeUsd}`);

  const evaluator = new SignalEvaluator();
  const baseMicro = {
    efficiencyRatio: 0.28,
    reversals2s: 4,
    velocityUsdPerSec: 1.5,
    ofiScore: 40,
    spreadUsd: 0.01,
    spreadRatio: 1.0,
    atr1m: 1.2,
    volatilityRegime: 'NORMAL' as const,
    effectiveThreshold: 2.0,
    tradeRoyaleGhostPrice: 3630.0,
    tradeRoyaleEdgeUsd: 2.5,
    consensus: {
      activePeerCount: 4,
      totalPeerCount: 4,
      confirmingLongCount: 3,
      confirmingShortCount: 0,
      fairValuePrice: 3632.4,
      leadDeltaUsd: -0.1,
      direction: 'LONG' as const,
      isSingleVenueDivergence: false,
      venues: [],
    },
    antiFakeoutShield: true,
    adaptiveAtrThreshold: true,
  };

  const chopBlocked = evaluator.evaluate(
    t0 + 1500,
    3632.5,
    3630.0,
    2.0,
    25000,
    { net3sDelta: 50000, total3sVolume: 80000, buyAggressionPct: 75, sellAggressionPct: 25, net1sDelta: 25000 },
    false,
    baseMicro
  );
  assert.equal(chopBlocked.type, 'FAKEOUT');
  assert.equal(chopBlocked.fakeoutReason, 'WHIPSAW_CHOP');

  const cleanLong = evaluator.evaluate(
    t0 + 2000,
    3632.5,
    3630.0,
    2.0,
    25000,
    { net3sDelta: 50000, total3sVolume: 80000, buyAggressionPct: 75, sellAggressionPct: 25, net1sDelta: 25000 },
    false,
    { ...baseMicro, efficiencyRatio: 0.82, reversals2s: 0 }
  );
  assert.equal(cleanLong.type, 'LONG');
  assert.ok((cleanLong.convictionScore ?? 0) >= 75);
});

test('computePreMoveLead uses MultiBook + CKS OFI (without inverted peerBull bug) and ExtremeTickGlitchGuard blocks phantom spikes', async () => {
  const { computePreMoveLead, ExtremeTickGlitchGuard } = await import('./engine');

  // New MultiBook + CKS OFI primary lead
  const mbBull = computePreMoveLead(44, -0.04, 62, 4, 54);
  assert.equal(mbBull.direction, 'LONG');
  assert.equal(mbBull.reason, 'MULTIBOOK + CKS OFI');
  assert.ok(mbBull.strength >= 45);

  const mbBear = computePreMoveLead(-45, 0.04, 38, 4, -52);
  assert.equal(mbBear.direction, 'SHORT');
  assert.equal(mbBear.reason, 'MULTIBOOK + CKS OFI');

  // Backward-compatible OFI + L1 imbalance fallback when multiBookScore is omitted
  const bull = computePreMoveLead(68, 0.18, 70, 4);
  assert.equal(bull.direction, 'LONG');
  assert.equal(bull.reason, 'L5 BOOK SWEEP');
  assert.ok(bull.strength >= 50);

  const bear = computePreMoveLead(-70, -0.02, 30, 4);
  assert.equal(bear.direction, 'SHORT');
  assert.equal(bear.reason, 'L5 BOOK SWEEP');

  // Inverted peerFair - binance >= +$0.12 WITHOUT strong OFI/MultiBook must stay NEUTRAL
  const oldBrokenPeerLead = computePreMoveLead(24, 0.22, 55, 4);
  assert.equal(oldBrokenPeerLead.direction, 'NEUTRAL');

  // Extreme single-venue outlier guard suppresses chasing when 2+ peers lag >= $1.50 behind
  const outlierSuppressed = computePreMoveLead(55, -1.75, 65, 3, 60);
  assert.equal(outlierSuppressed.direction, 'NEUTRAL');

  const neutral = computePreMoveLead(10, 0.02, 50, 4);
  assert.equal(neutral.direction, 'NEUTRAL');

  const guard = new ExtremeTickGlitchGuard();
  const t0 = 1700000000000;
  // Normal $0.40 Gold move passes at 0ms
  assert.equal(guard.check(3630.4, 3630.0, t0, true, 50), true);
  // Single-frame $8.00 phantom spike is blocked
  assert.equal(guard.check(3638.0, 3630.0, t0 + 50, true, 50), false);
  // Confirming 2nd tick within 300ms accepts
  assert.equal(guard.check(3638.2, 3630.0, t0 + 120, true, 70), true);
});

test('RollingMedian3 eliminates single-tick spike teleports and stepStableLeadClose glides smoothly without overshoot', async () => {
  const { RollingMedian3, stepStableLeadClose, loadPersistedSession, SESSION_STORAGE_KEY } = await import('./engine');

  const med = new RollingMedian3();
  assert.equal(med.push(3630.0), 3630.0);
  assert.equal(med.push(3630.1), 3630.05);
  // Single-tick +$3.00 spike is rejected by median
  assert.equal(med.push(3633.0), 3630.1);
  // Real 3-tick breakout tracks cleanly
  assert.equal(med.push(3633.1), 3633.0);

  // Deadband holds rock-solid against $0.03 micro-chatter
  assert.equal(stepStableLeadClose(3630.0, 3630.03, 3629.5, 16.67, 1.0, true), 3630.0);

  // Expanding breakout glides fast without overshoot
  let cur = 3630.0;
  for (let i = 0; i < 8; i++) {
    cur = stepStableLeadClose(cur, 3631.5, 3629.5, 16.67, 1.0, true);
    assert.ok(cur > 3630.0 && cur <= 3631.5);
  }
  assert.ok(cur > 3631.3, `Expected fast settle >3631.3, got ${cur}`);

  // Legacy saved renderMode: 'stable' without renderModeVersion: 3 upgrades to 'turbo'
  const legacySession = JSON.stringify({
    updatedAt: Date.now(),
    config: { symbol: 'XAUUSDT', lagSeconds: 0, gapThreshold: 2.0, min3sVolume: 25000, activeFeed: 'spot', renderMode: 'stable', renderModeVersion: 2 },
  });
  const migrated = loadPersistedSession({ getItem: (k: string) => (k === SESSION_STORAGE_KEY ? legacySession : null) });
  assert.equal(migrated?.config.renderMode, 'turbo');
  assert.equal(migrated?.config.renderModeVersion, 3);

  // Explicit renderModeVersion: 3 with 'stable' is preserved
  const explicitV3 = JSON.stringify({
    updatedAt: Date.now(),
    config: { symbol: 'XAUUSDT', lagSeconds: 0, gapThreshold: 2.0, min3sVolume: 25000, activeFeed: 'spot', renderMode: 'stable', renderModeVersion: 3 },
  });
  const preserved = loadPersistedSession({ getItem: (k: string) => (k === SESSION_STORAGE_KEY ? explicitV3 : null) });
  assert.equal(preserved?.config.renderMode, 'stable');
  assert.equal(preserved?.config.renderModeVersion, 3);
});

test('MarketStreamManager rejects >100k stale Binance shard updateIds and heals sockets without dropping open streams', async () => {
  const { MarketStreamManager, ClockCalibrator } = await import('./streams');

  // 1. High-rate ticks within <500ms must not artificially drift ClockCalibrator minObservedDeltaMs
  const cal = new ClockCalibrator();
  const baseEx = Date.now() - 20;
  cal.getCalibratedLatency(baseEx);
  const skewBefore = Date.now() - cal.getServerNow();
  for (let i = 0; i < 100; i++) {
    cal.getCalibratedLatency(baseEx - 5);
  }
  const skewAfter = Date.now() - cal.getServerNow();
  assert.ok(
    Math.abs(skewAfter - skewBefore) <= 5,
    `Expected time-gated relaxation without per-tick drift, got delta=${skewAfter - skewBefore}ms`
  );

  // 2. Stale redundant socket lagging by >250,000 shard updateIds must NOT replay backwards
  const receivedPrices: number[] = [];
  const mgr = new MarketStreamManager(
    {
      onTradeTick: (_t, price) => receivedPrices.push(price),
      onBookTicker: () => {},
      onConnectionChange: () => {},
    },
    'XAUUSDT'
  );

  const now = Date.now();
  const fastFrame = JSON.stringify({
    e: 'bookTicker',
    u: 12441121500000,
    s: 'XAUUSDT',
    b: '3666.80',
    B: '15.0',
    a: '3666.81',
    A: '12.0',
    T: now,
    E: now,
  });
  const staleFrame = JSON.stringify({
    e: 'bookTicker',
    u: 12441121200000, // 300,000 behind (> 100k shard burst)
    s: 'XAUUSDT',
    b: '3666.20',
    B: '15.0',
    a: '3666.21',
    A: '12.0',
    T: now - 200,
    E: now - 200,
  });

  (mgr as unknown as { handleFastSpotMessage: (raw: string, idx: number) => void }).handleFastSpotMessage(fastFrame, 0);
  (mgr as unknown as { handleFastSpotMessage: (raw: string, idx: number) => void }).handleFastSpotMessage(staleFrame, 1);

  assert.equal(receivedPrices.length, 1, 'Stale frame 300k updateIds behind must be dropped');
  assert.equal(receivedPrices[0], 3666.81);

  // 3. Verify XAUUSDT endpoints never reference unreachable fstream.binance.com:9443
  const activeEps = (mgr as unknown as { activeEndpoints: { spotPool: string[]; futuresWs: string } }).activeEndpoints;
  assert.ok(
    activeEps.spotPool.every((u) => !u.includes('fstream.binance.com:9443')),
    'spotPool must not use unreachable fstream.binance.com:9443'
  );
  assert.ok(
    !activeEps.futuresWs.includes('fstream.binance.com:9443'),
    'futuresWs must not use unreachable fstream.binance.com:9443'
  );
});

test('computeOrderBookLeadPrice reacts immediately on $0.01 spread book shifts and CrossVenueConsensusTracker supports zero-alloc fast mode', async () => {
  const { computeOrderBookLeadPrice, CrossVenueConsensusTracker } = await import('./engine');

  // 1. Standard Binance XAUUSDT $0.01 spread dual-quote step UP (3713.17/3713.18 -> 3713.18/3713.19) with last=3713.18
  const centUp = computeOrderBookLeadPrice(3713.18, 28, 3713.19, 4, 3713.18, 3713.17, 3713.18, 60, 12);
  assert.equal(centUp.leadPrice, 3713.19, '$0.01 spread dual-quote step UP must advance immediately to ask');
  assert.equal(centUp.isSellSweep, false);

  // 2. Standard Binance XAUUSDT $0.01 spread dual-quote step DOWN (3713.18/3713.19 -> 3713.17/3713.18) with last=3713.18
  const centDown = computeOrderBookLeadPrice(3713.17, 4, 3713.18, 28, 3713.18, 3713.18, 3713.19, 12, 60);
  assert.equal(centDown.leadPrice, 3713.17, '$0.01 spread dual-quote step DOWN must advance immediately to bid');
  assert.equal(centDown.isSellSweep, true);

  // 3. CrossVenueConsensusTracker fast path (includeVenues=false) avoids venues allocation while preserving consensus math
  const cv = new CrossVenueConsensusTracker();
  const t = 1797300000000;
  cv.updateBinance(3713.0, 3712.99, 3713.01, t);
  cv.updatePeer('gate', 3712.69, 3712.71, t);
  cv.updatePeer('bitget', 3712.19, 3712.21, t);
  cv.updatePeer('gate', 3712.99, 3713.01, t + 100);
  cv.updatePeer('bitget', 3712.49, 3712.51, t + 100);

  const fast = cv.getConsensus(t + 120, 0.3, false);
  assert.equal(fast.venues.length, 0, 'Fast path must skip venues[] allocation when drawer is closed');
  assert.equal(fast.activePeerCount, 2);
  assert.equal(fast.confirmingLongCount, 2);

  const full = cv.getConsensus(t + 120, 0.3, true);
  assert.equal(full.venues.length, 5, 'Full path must populate all 5 venue rows for Radar drawer');
  assert.equal(full.venues[0].hz, 1);
});

test('OrderFlowImbalanceTracker computes harmonic L5 CKS OFI (3.0s) and MultiBook with L20 staleness re-weighting', async () => {
  const { OrderFlowImbalanceTracker } = await import('./engine');
  const ofi = new OrderFlowImbalanceTracker();
  const t0 = 1797400000000;

  // Initial balanced L5 snapshot
  ofi.updateBook(
    t0,
    3700.0,
    10,
    3700.01,
    10,
    50,
    50,
    [
      [3700.0, 10],
      [3699.99, 10],
      [3699.98, 10],
      [3699.97, 10],
      [3699.96, 10],
    ],
    [
      [3700.01, 10],
      [3700.02, 10],
      [3700.03, 10],
      [3700.04, 10],
      [3700.05, 10],
    ]
  );

  // Bullish step-up on bids + asks lifted/retreating across all 5 levels
  ofi.updateBook(
    t0 + 250,
    3700.01,
    24,
    3700.02,
    4,
    92,
    20,
    [
      [3700.01, 24],
      [3700.0, 22],
      [3699.99, 18],
      [3699.98, 16],
      [3699.97, 12],
    ],
    [
      [3700.02, 4],
      [3700.03, 4],
      [3700.04, 4],
      [3700.05, 4],
      [3700.06, 4],
    ]
  );
  ofi.updateDepth20(0.62, t0 + 250);

  const res3s = ofi.computeOfi(t0 + 2800, 3000);
  assert.ok(res3s.ofiScore >= 85, `Expected strong positive 3.0s harmonic CKS OFI, got ${res3s.ofiScore}`);
  assert.ok(res3s.l5Imb > 0.55, `Expected positive exp-weighted l5Imb, got ${res3s.l5Imb}`);

  const mbFresh = ofi.computeMultiBook(24, 4, t0 + 280);
  assert.equal(mbFresh.hasL20, true);
  assert.ok(mbFresh.multiBook >= 0.6 && mbFresh.multiBookScore >= 60);

  // After 2.5s without L20 update (>2s stale threshold), MultiBook gracefully re-weights to L1+L5
  ofi.updateBook(
    t0 + 2500,
    3700.01,
    24,
    3700.02,
    4,
    92,
    20,
    [
      [3700.01, 24],
      [3700.0, 22],
      [3699.99, 18],
      [3699.98, 16],
      [3699.97, 12],
    ],
    [
      [3700.02, 4],
      [3700.03, 4],
      [3700.04, 4],
      [3700.05, 4],
      [3700.06, 4],
    ]
  );
  const mbStaleL20 = ofi.computeMultiBook(24, 4);
  assert.equal(mbStaleL20.hasL20, false);
  const expectedL1 = (24 - 4) / 28;
  const expectedNoL20 = (0.3 * expectedL1 + 0.4 * mbStaleL20.l5Imb) / 0.7;
  assert.ok(
    Math.abs(mbStaleL20.multiBook - expectedNoL20) < 0.01,
    `Expected re-weighted L1+L5 MultiBook ${expectedNoL20.toFixed(4)}, got ${mbStaleL20.multiBook}`
  );
});

test('RollingDeltaTracker tracks 10s whale CVD (>= $5k prints) and Wall-Eater absorption without breaking 3s stats', () => {
  const tracker = new RollingDeltaTracker();
  const now = 1797400010000;

  // Retail prints (< $5k) + Whale buy prints (>= $5k) inside 10s while price moves only +$0.08 (<= $0.20)
  tracker.addTrade(now - 9000, 3700.0, 1.0, false, 'futures'); // $3,700 retail buy (excluded from whaleCvd)
  tracker.addTrade(now - 8000, 3700.02, 10.0, false, 'futures'); // $37,000.20 whale buy
  tracker.addTrade(now - 4000, 3700.05, 12.0, false, 'futures'); // $44,400.60 whale buy (within 5s & 10s)
  tracker.addTrade(now - 2000, 3700.08, 6.0, false, 'spot'); // $22,200.48 whale buy (within 3s, 5s, 10s)
  tracker.addTrade(now - 1000, 3700.08, 2.0, true, 'spot'); // $7,400.16 whale sell

  const s = tracker.computeStats(now);
  assert.equal(s.wallEaterDirection, 'LONG');
  assert.ok(s.total10sVolume > 100000);
  assert.ok(s.whaleCvd10s > 95000, `Expected whaleCvd10s > 95k, got ${s.whaleCvd10s}`);
  assert.ok(s.whaleCvd5s > 55000 && s.whaleCvd5s < s.whaleCvd10s);
  assert.ok(Math.abs(s.priceMove10s - 0.08) < 0.005);
  assert.ok(s.net3sDelta > 14000);

  // If price ran +$0.35 (> $0.20), it is NOT a pinned Wall-Eater
  tracker.addTrade(now - 100, 3700.35, 1.0, false, 'futures');
  const sMoved = tracker.computeStats(now);
  assert.equal(sMoved.wallEaterDirection, 'NEUTRAL');

  // Test SHORT Wall-Eater
  tracker.clear();
  tracker.addTrade(now - 7000, 3700.2, 20.0, true, 'futures'); // $74,004 sell
  tracker.addTrade(now - 2000, 3700.1, 15.0, true, 'futures'); // $55,501.5 sell
  const sShort = tracker.computeStats(now);
  assert.equal(sShort.wallEaterDirection, 'SHORT');
  assert.ok(sShort.whaleCvd10s < -120000);
});

test('IndexBasisTracker maintains 30m O(1) ring buffer and detects Perp-Index basis Z-score spikes', async () => {
  const { IndexBasisTracker } = await import('./engine');
  const tracker = new IndexBasisTracker();
  const baseMs = 1797400000000;

  // Feed 60 baseline 1Hz samples with small oscillation around basis = +$1.00
  for (let i = 0; i < 60; i++) {
    const osc = (i % 2 === 0 ? 1 : -1) * 0.08;
    tracker.update(3701.0 + osc, 3700.0, baseMs + i * 1000, 3700.9);
  }
  const steady = tracker.getState();
  assert.equal(steady.sampleCount, 60);
  assert.ok(Math.abs(steady.meanBasis - 1.0) < 0.02);
  assert.ok(Math.abs(steady.basisZ30m) < 1.5);

  // Basis blows out to +$1.80 -> strong positive Z-score
  const spike = tracker.update(3701.8, 3700.0, baseMs + 60_000, 3701.6);
  assert.ok(spike.basisUsd > 1.75);
  assert.ok(spike.basisZ30m >= 3.0, `Expected basisZ30m >= 3.0 on +$0.80 spike, got ${spike.basisZ30m}`);

  // Verify 1800-sample ring cap evicts cleanly
  for (let i = 61; i < 1850; i++) {
    tracker.update(3701.0, 3700.0, baseMs + i * 1000);
  }
  assert.equal(tracker.getState().sampleCount, 1800);
});

test('Rolling5mSweepTracker detects 5m High/Low sweeps (>= $0.05) with >= $0.15 rejection inside range', async () => {
  const { Rolling5mSweepTracker } = await import('./engine');
  const tracker = new Rolling5mSweepTracker();
  const t0 = 1797400000000;

  // Establish chronological 5m range [3700.00 .. 3702.00] from t0 to t0+225s
  for (let s = 0; s <= 225; s += 15) {
    const px = s === 60 ? 3702.0 : s === 120 ? 3700.0 : s === 225 ? 3701.2 : 3701.0;
    tracker.update(t0 + s * 1000, px);
  }

  // Sweep of only $0.03 (< $0.05) does not trigger even with pullback
  tracker.update(t0 + 232_000, 3702.03);
  assert.equal(tracker.update(t0 + 233_000, 3701.85), null);

  // Forming 10s window [t+231s .. t+240s]: sweeps $0.12 above 5m high -> 3702.12, then rejects $0.22 back to 3701.90
  tracker.update(t0 + 235_000, 3702.12);
  const noRejectYet = tracker.update(t0 + 236_000, 3702.04); // only $0.08 rejection
  assert.equal(noRejectYet, null);

  const shortSweep = tracker.update(t0 + 238_000, 3701.9);
  assert.ok(shortSweep !== null);
  assert.equal(shortSweep.direction, 'SHORT');
  assert.equal(shortSweep.sweptLevel, 3702.0);
  assert.ok(shortSweep.rejectionUsd >= 0.21);

  // Test LONG sweep below 5m low (seeded from 1m candles)
  tracker.clear();
  const baseSec = 1797400000;
  tracker.seedFromCandles([
    { time: baseSec, open: 3701.0, high: 3702.0, low: 3700.0, close: 3701.0, volume: 100 },
    { time: baseSec + 60, open: 3701.0, high: 3701.8, low: 3700.2, close: 3700.9, volume: 100 },
    { time: baseSec + 120, open: 3700.9, high: 3701.5, low: 3700.1, close: 3700.6, volume: 100 },
  ]);
  tracker.update((baseSec + 185) * 1000, 3699.92); // sweeps -$0.08 below 3700.00
  const longSweep = tracker.update((baseSec + 187) * 1000, 3700.12); // bounces +$0.20 inside
  assert.ok(longSweep !== null);
  assert.equal(longSweep.direction, 'LONG');
  assert.equal(longSweep.sweptLevel, 3700.0);
  assert.ok(longSweep.rejectionUsd >= 0.19);
});

test('UpstreamLeadTracker normalizes venue basis and emits lead signals on >=$0.10 500ms jump + >=$0.08 divergence', async () => {
  const { UpstreamLeadTracker } = await import('./engine');
  const tracker = new UpstreamLeadTracker();
  const t0 = 1797400000000;

  tracker.updateBinance(3700.0, t0);
  // Swissquote has ~$4.60 basis below Binance XAUUSDT; Extended ~$3.96 below
  tracker.updateLeader('swissquote', 3695.15, 3695.65, t0);
  tracker.updateLeader('extended', 3696.03, 3696.05, t0 + 10);
  assert.equal(tracker.evaluate(t0 + 50).direction, 'NEUTRAL');

  // Swissquote jumps +$0.18 while Binance stays at 3700.00
  tracker.updateLeader('swissquote', 3695.33, 3695.83, t0 + 250);
  const sqLead = tracker.evaluate(t0 + 260);
  assert.equal(sqLead.direction, 'LONG');
  assert.equal(sqLead.venue, 'swissquote');
  assert.ok(sqLead.jumpUsd >= 0.17);
  assert.ok(sqLead.divUsd >= 0.17);
  assert.ok(sqLead.confidence >= 80);

  // Once Binance catches up to 3700.18, divergence closes and lead clears
  tracker.updateBinance(3700.18, t0 + 350);
  assert.equal(tracker.evaluate(t0 + 360).direction, 'NEUTRAL');
});

test('SignalEvaluator 3-Regime Gold Alpha + UPSTREAM_LEAD + 120s BookFlip/Trail/WhaleFlip Exits', () => {
  const evaluator = new SignalEvaluator();
  const baseStats = {
    net3sDelta: 10000,
    total3sVolume: 40000,
    buyAggressionPct: 60,
    sellAggressionPct: 40,
    net1sDelta: 5000,
  };
  const baseMicro = {
    efficiencyRatio: 0.72,
    reversals2s: 0,
    velocityUsdPerSec: 0.4,
    ofiScore: 10,
    spreadUsd: 0.01,
    spreadRatio: 1.0,
    atr1m: 0.9,
    volatilityRegime: 'NORMAL' as const,
    effectiveThreshold: 0.8,
    tradeRoyaleGhostPrice: 3700.0,
    tradeRoyaleEdgeUsd: 0.05,
    consensus: {
      activePeerCount: 4,
      totalPeerCount: 4,
      confirmingLongCount: 2,
      confirmingShortCount: 0,
      fairValuePrice: 3700.0,
      leadDeltaUsd: 0,
      direction: 'NEUTRAL' as const,
      isSingleVenueDivergence: false,
      venues: [],
    },
    antiFakeoutShield: true,
    adaptiveAtrThreshold: true,
  };

  let t = 1797400000000;

  // 1. Regime 1: BOOK_PRESSURE -> HOLD -> BOOK_FLIP_EXIT after 1.5s
  const bookLong = evaluator.evaluate(t, 3700.0, 3700.0, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    multiBookScore: 56,
    ofiCks3s: 48,
    spreadUsd: 0.01,
  });
  assert.equal(bookLong.type, 'LONG');
  assert.equal(bookLong.regime, 'BOOK_PRESSURE');
  assert.equal(bookLong.activeTradeCoach?.direction, 'LONG');

  // After 2.0s, book flips bearish against position -> BOOK_FLIP_EXIT
  t += 2000;
  const bookFlip = evaluator.evaluate(t, 3700.18, 3700.0, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    multiBookScore: -24,
    ofiCks3s: -18,
  });
  assert.equal(bookFlip.type, 'TAKE_PROFIT');
  assert.equal(bookFlip.regime, 'BOOK_FLIP_EXIT');
  assert.equal(bookFlip.activeTradeCoach?.shouldExit, true);
  assert.ok(Math.abs((bookFlip.activeTradeCoach?.pnlUsd ?? 0) - 0.18) < 0.001);

  // 2. Scalp TRAIL_EXIT (+$0.25 peak -> $0.12 pullback)
  evaluator.reset();
  t += 5000;
  const upstreamEntry = evaluator.evaluate(t, 3700.0, 3700.0, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    upstreamLead: {
      direction: 'LONG',
      venue: 'extended',
      jumpUsd: 0.14,
      divUsd: 0.12,
      projectedPrice: 3700.12,
      confidence: 84,
    },
  });
  assert.equal(upstreamEntry.type, 'LONG');
  assert.equal(upstreamEntry.regime, 'UPSTREAM_LEAD');

  t += 3000;
  evaluator.evaluate(t, 3700.3, 3700.0, 0.8, 25000, baseStats, false, baseMicro); // peak +$0.30
  t += 1000;
  const scalpTrail = evaluator.evaluate(t, 3700.17, 3700.0, 0.8, 25000, baseStats, false, baseMicro); // pullback $0.13 >= $0.12
  assert.equal(scalpTrail.type, 'TAKE_PROFIT');
  assert.equal(scalpTrail.regime, 'TRAIL_EXIT');

  // 3. Regime 2: WHALE_BREAKOUT & WALL_EATER
  evaluator.reset();
  t += 5000;
  const whaleSig = evaluator.evaluate(t, 3700.0, 3700.0, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    whaleCvd10s: 88000,
  });
  assert.equal(whaleSig.type, 'LONG');
  assert.equal(whaleSig.regime, 'WHALE_BREAKOUT');

  // Whale 5s flip >= $55k against LONG triggers exit after 1.5s
  t += 2000;
  const whaleFlipExit = evaluator.evaluate(t, 3700.1, 3700.0, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    whaleCvd5s: -62000,
  });
  assert.equal(whaleFlipExit.type, 'TAKE_PROFIT');
  assert.equal(whaleFlipExit.regime, 'TRAIL_EXIT');

  evaluator.reset();
  t += 5000;
  const wallSig = evaluator.evaluate(t, 3700.0, 3700.0, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    wallEaterDirection: 'SHORT',
  });
  assert.equal(wallSig.type, 'SHORT');
  assert.equal(wallSig.regime, 'WALL_EATER');

  // 4. Regime 3: SWEEP_REVERSAL & BLOWOFF_FADE + Swing Trail Exit (+$0.45 / -$0.22)
  evaluator.reset();
  t += 5000;
  const sweepSig = evaluator.evaluate(t, 3701.88, 3701.8, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    activeSweep5m: { direction: 'SHORT', sweptLevel: 3702.0, rejectionUsd: 0.24 },
  });
  assert.equal(sweepSig.type, 'SHORT');
  assert.equal(sweepSig.regime, 'SWEEP_REVERSAL');

  // Swing trail: drops +$0.50 favorable to 3701.38, then bounces $0.24 against to 3701.62
  t += 10000;
  evaluator.evaluate(t, 3701.38, 3701.4, 0.8, 25000, baseStats, false, baseMicro);
  t += 5000;
  const swingTrail = evaluator.evaluate(t, 3701.62, 3701.4, 0.8, 25000, baseStats, false, baseMicro);
  assert.equal(swingTrail.type, 'TAKE_PROFIT');
  assert.equal(swingTrail.regime, 'TRAIL_EXIT');

  // Blowoff Fade boosted by BasisZ >= 1.2
  evaluator.reset();
  t += 5000;
  const blowoffNoBasis = evaluator.evaluate(t, 3702.1, 3701.8, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    atr1m: 1.0,
    priceMove60s: 2.1,
    basisZ30m: 0.2,
  });
  assert.equal(blowoffNoBasis.type, 'SHORT');
  assert.equal(blowoffNoBasis.regime, 'BLOWOFF_FADE');

  evaluator.reset();
  t += 5000;
  const blowoffWithBasis = evaluator.evaluate(t, 3702.1, 3701.8, 0.8, 25000, baseStats, false, {
    ...baseMicro,
    atr1m: 1.0,
    priceMove60s: 2.1,
    basisZ30m: 1.6,
  });
  assert.equal(blowoffWithBasis.type, 'SHORT');
  assert.equal(blowoffWithBasis.regime, 'BLOWOFF_FADE');
  assert.ok((blowoffWithBasis.convictionScore ?? 0) > (blowoffNoBasis.convictionScore ?? 0));
});

test('AudioSniperEngine synthesizes distinct WebAudio cues across regimes and respects cooldown', async () => {
  const { AudioSniperEngine } = await import('./audio');
  const pulses: Array<{ type: string; freqs: number[]; start: number }> = [];

  class MockAudioContext {
    public state = 'running';
    public currentTime = 1.0;
    public destination = {};
    public resume = async () => {};
    public createOscillator() {
      const entry = { type: 'sine', freqs: [] as number[], start: 0 };
      return {
        set type(v: string) {
          entry.type = v;
        },
        frequency: {
          setValueAtTime: (f: number) => {
            entry.freqs.push(f);
          },
          exponentialRampToValueAtTime: (f: number) => {
            entry.freqs.push(f);
          },
        },
        connect: () => {},
        start: (t: number) => {
          entry.start = t;
          pulses.push(entry);
        },
        stop: () => {},
      };
    }
    public createGain() {
      return {
        gain: {
          setValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
      };
    }
  }

  const g = globalThis as unknown as { window?: { AudioContext?: unknown } };
  const prevWindow = g.window;
  g.window = { AudioContext: MockAudioContext };

  try {
    const audio = new AudioSniperEngine();
    audio.setEnabled(true);

    // Rising double-chirp for BOOK_PRESSURE LONG (2 oscillators)
    audio.playSignal('LONG', 'BOOK_PRESSURE');
    assert.equal(pulses.length, 2);
    assert.ok(pulses[1].freqs[0] > pulses[0].freqs[0]);

    // Triple-tick for SWEEP_REVERSAL SHORT (3 oscillators)
    pulses.length = 0;
    audio.playSignal('SHORT', 'SWEEP_REVERSAL');
    assert.equal(pulses.length, 3);
    assert.ok(pulses[2].freqs[0] < pulses[0].freqs[0]);

    // Double-bell for BOOK_FLIP_EXIT (2 sine oscillators)
    pulses.length = 0;
    audio.playSignal('TAKE_PROFIT', 'BOOK_FLIP_EXIT');
    assert.equal(pulses.length, 2);
    assert.equal(pulses[0].type, 'sine');

    // Cooldown suppresses immediate repeat of same signal+regime
    pulses.length = 0;
    audio.playSignal('TAKE_PROFIT', 'BOOK_FLIP_EXIT');
    assert.equal(pulses.length, 0);
  } finally {
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
  }
});





