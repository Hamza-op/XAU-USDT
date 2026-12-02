import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookTicker,
  Candle,
  hasLiquidityOverlay,
  isGoldSymbol,
  LiquidityState,
  LiquidityTimeframe,
  MarketSymbol,
  SignalState,
  TerminalConfig,
  TelemetryState,
} from './types/terminal';
import {
  RingPriceBuffer,
  CandleManager,
  RollingDeltaTracker,
  SignalEvaluator,
  LiquidityTracker,
  computeClosingPressure,
  computeEffectiveLeadReferencePrice,
  wasmComputeGap,
  getMarketPreset,
  DEFAULT_TERMINAL_CONFIG,
  hasCandleTimelineGap,
  loadPersistedSession,
  savePersistedSession,
  clearPersistedSession,
} from './utils/engine';
import {
  MarketStreamManager,
  fetchHistoricalBootstrap,
  fetchRecentKlinesBackfill,
  fetchMultiTimeframeGoldCandles,
  clockCalibrator,
} from './utils/streams';
import { UnifiedHeader, UnifiedHeaderRef } from './components/UnifiedHeader';
import { ChartContainer, ChartContainerRef } from './components/ChartContainer';
import { RightTelemetryPanel } from './components/RightTelemetryPanel';

const EMPTY_LIQUIDITY_STATE: LiquidityState = {
  pools: [],
  nearestBsl: null,
  nearestSsl: null,
  activeSweep: null,
  approachingPool: null,
  atr1m: 0.9,
  bias: 'NEUTRAL',
  sweptCount: 0,
};

export default function App() {
  // Load persisted session once so normal page refresh preserves user changes,
  // while clearing browser cache/localStorage performs a full reset to defaults.
  const initialSessionRef = useRef(loadPersistedSession());

  const [config, setConfig] = useState<TerminalConfig>(
    () => initialSessionRef.current?.config ?? { ...DEFAULT_TERMINAL_CONFIG }
  );

  const [spotConnected, setSpotConnected] = useState(false);
  const [futuresConnected, setFuturesConnected] = useState(false);
  const [isSimulated, setIsSimulated] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(
    () => initialSessionRef.current?.isDrawerOpen ?? false
  );
  const [zoomMode, setZoomMode] = useState<'15m' | '60m'>(
    () => initialSessionRef.current?.zoomMode ?? '60m'
  );

  const [signalState, setSignalState] = useState<SignalState>({
    type: 'NEUTRAL',
    unpricedGap: 0,
    currentPrice: 0,
    delayedPrice: 0,
    net3sDelta: 0,
    spot3sDelta: 0,
    futures3sDelta: 0,
    buyAggressionPct: 50,
    sellAggressionPct: 50,
    isFakeoutRisk: false,
    message: 'CONNECTING LEAD...',
    timestamp: Date.now(),
  });

  const [telemetry, setTelemetry] = useState<TelemetryState>({
    fps: 60,
    tps: 0,
    exchangeLatencyMs: 0,
    spotConnected: false,
    futuresConnected: false,
    isSimulated: false,
    candleCountdownSec: 60,
    closingSide: 'neutral',
    bidImbalancePct: 50,
    futuresBasis: 0,
    trailPrices: { now: 0, s1: 0, s2: 0, s3: 0, s5: 0 },
    liquidity: {
      pools: [],
      nearestBsl: null,
      nearestSsl: null,
      activeSweep: null,
      approachingPool: null,
      atr1m: 0.9,
      bias: 'NEUTRAL',
      sweptCount: 0,
    },
  });

  // Pre-warmed 1m candle cache for 0ms instant switching & instant session restore on refresh
  const prewarmedCandlesRef = useRef<Record<MarketSymbol, Candle[]>>({
    XAUUSDT: initialSessionRef.current?.cachedCandles?.XAUUSDT ?? [],
    BTCUSDT: initialSessionRef.current?.cachedCandles?.BTCUSDT ?? [],
  });

  // Zero-allocation mutable refs for high-frequency data (zero React setState on WS frames)
  const ringBufferRef = useRef<RingPriceBuffer>(new RingPriceBuffer(16384));
  const initialMountCandlesRef = useRef<Candle[]>(
    initialSessionRef.current?.cachedCandles?.[
      initialSessionRef.current?.config?.symbol ?? DEFAULT_TERMINAL_CONFIG.symbol
    ] ?? []
  );
  const candleManagerRef = useRef<CandleManager>(
    new CandleManager(initialMountCandlesRef.current)
  );
  const deltaTrackerRef = useRef<RollingDeltaTracker>(new RollingDeltaTracker());
  const signalEvaluatorRef = useRef<SignalEvaluator>(new SignalEvaluator());
  const liquidityTrackerRef = useRef<LiquidityTracker>((() => {
    const tracker = new LiquidityTracker();
    if (initialSessionRef.current?.sweptPoolIds?.length) {
      tracker.setSweptPoolIds(initialSessionRef.current.sweptPoolIds);
    }
    if (initialSessionRef.current?.cachedGoldMtf) {
      tracker.setMultiTimeframeCandles(initialSessionRef.current.cachedGoldMtf);
    }
    return tracker;
  })());
  const streamManagerRef = useRef<MarketStreamManager | null>(null);
  const chartRef = useRef<ChartContainerRef | null>(null);
  const headerRef = useRef<UnifiedHeaderRef | null>(null);
  const bookTickerRef = useRef<BookTicker | null>(null);

  const lastSpotPriceRef = useRef<number>(0);
  const lastFuturesPriceRef = useRef<number>(0);
  const lastPrimaryTickLocalMsRef = useRef<number>(0);
  const lastExchangeLatencyRef = useRef<number>(0);
  const configRef = useRef<TerminalConfig>(config);
  configRef.current = config;
  const zoomModeRef = useRef<'15m' | '60m'>(zoomMode);
  zoomModeRef.current = zoomMode;
  const isDrawerOpenRef = useRef<boolean>(isDrawerOpen);
  isDrawerOpenRef.current = isDrawerOpen;

  const persistCurrentSession = useCallback(
    (
      overrideConfig?: TerminalConfig,
      overrideZoom?: '15m' | '60m',
      overrideDrawer?: boolean
    ) => {
      const activeCfg = overrideConfig ?? configRef.current;
      const activeCandles = candleManagerRef.current.getCandles();
      if (activeCandles.length > 0) {
        prewarmedCandlesRef.current[activeCfg.symbol] = activeCandles;
      }

      savePersistedSession({
        updatedAt: Date.now(),
        config: activeCfg,
        zoomMode: overrideZoom ?? zoomModeRef.current,
        isDrawerOpen: overrideDrawer ?? isDrawerOpenRef.current,
        sweptPoolIds: liquidityTrackerRef.current.getSweptPoolIds(),
        cachedCandles: {
          XAUUSDT: prewarmedCandlesRef.current.XAUUSDT,
          BTCUSDT: prewarmedCandlesRef.current.BTCUSDT,
        },
        cachedGoldMtf: liquidityTrackerRef.current.getMultiTimeframeCandles(),
      });
    },
    []
  );

  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const measuredFpsRef = useRef<number>(60);

  // Debounce config/zoom/drawer persistence so rapid slider drags never block the main thread
  useEffect(() => {
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistCurrentSession(config, zoomMode, isDrawerOpen);
    }, 220);
    return () => {
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    };
  }, [config, zoomMode, isDrawerOpen, persistCurrentSession]);

  const lastBackfillMsRef = useRef<number>(0);
  const backfillInFlightRef = useRef<boolean>(false);
  const wasHiddenOrBlurredRef = useRef<boolean>(false);

  const syncRecentBackfill = useCallback(
    (targetSymbol: MarketSymbol = configRef.current.symbol, force: boolean = false) => {
      const now = Date.now();
      if (backfillInFlightRef.current) return;
      if (!force && now - lastBackfillMsRef.current < 3000) return;

      lastBackfillMsRef.current = now;
      backfillInFlightRef.current = true;

      fetchRecentKlinesBackfill(targetSymbol, 90)
        .then((recent) => {
          if (recent.length === 0) return;
          if (configRef.current.symbol !== targetSymbol) {
            return;
          }
          const merged =
            candleManagerRef.current.getCandles().length > 0
              ? candleManagerRef.current.mergeRecentBackfill(recent)
              : (candleManagerRef.current.setCandles(recent),
                candleManagerRef.current.getCandles());
          prewarmedCandlesRef.current[targetSymbol] = merged;
          applyCandlesToActiveChart(merged, false);
          persistCurrentSession();
        })
        .finally(() => {
          backfillInFlightRef.current = false;
        });
    },
    [persistCurrentSession]
  );

  useEffect(() => {
    const handleWakeAndBackfill = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const hadAwayState = wasHiddenOrBlurredRef.current;
      wasHiddenOrBlurredRef.current = false;
      const exchangeNow = clockCalibrator.getServerNow();
      const gapExists = hasCandleTimelineGap(candleManagerRef.current.getCandles(), exchangeNow);
      const staleFeed = Date.now() - lastPrimaryTickLocalMsRef.current > 2000;

      if (hadAwayState || gapExists || staleFeed) {
        streamManagerRef.current?.verifyAndHealConnections();
        syncRecentBackfill(configRef.current.symbol, hadAwayState || gapExists);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        wasHiddenOrBlurredRef.current = true;
        persistCurrentSession();
      } else {
        handleWakeAndBackfill();
      }
    };

    const handleBlur = () => {
      wasHiddenOrBlurredRef.current = true;
    };

    const flushOnPageHide = () => {
      wasHiddenOrBlurredRef.current = true;
      persistCurrentSession();
    };

    window.addEventListener('pagehide', flushOnPageHide);
    window.addEventListener('pageshow', handleWakeAndBackfill);
    window.addEventListener('focus', handleWakeAndBackfill);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('online', handleWakeAndBackfill);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushOnPageHide);
      window.removeEventListener('pageshow', handleWakeAndBackfill);
      window.removeEventListener('focus', handleWakeAndBackfill);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('online', handleWakeAndBackfill);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [persistCurrentSession, syncRecentBackfill]);

  // Lightweight real FPS sampler (zero React state allocations)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return;
    let frameCount = 0;
    let windowStart = performance.now();
    let rafId = 0;
    const sample = (now: number) => {
      frameCount++;
      const elapsed = now - windowStart;
      if (elapsed >= 1000) {
        measuredFpsRef.current = Math.min(240, Math.max(1, Math.round((frameCount * 1000) / elapsed)));
        frameCount = 0;
        windowStart = now;
      }
      rafId = window.requestAnimationFrame(sample);
    };
    rafId = window.requestAnimationFrame(sample);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const syncGoldHtfCandles = (anchorPrice: number = 4131.5) => {
    fetchMultiTimeframeGoldCandles(anchorPrice).then((mtf) => {
      liquidityTrackerRef.current.setMultiTimeframeCandles(mtf);
      persistCurrentSession();
      if (hasLiquidityOverlay(configRef.current.symbol)) {
        const candles = candleManagerRef.current.getCandles();
        if (candles.length > 0) {
          const curPrice =
            ringBufferRef.current.getLatestPrice() || candles[candles.length - 1].close;
          const liqState = liquidityTrackerRef.current.evaluate(
            configRef.current.symbol,
            candles,
            curPrice,
            clockCalibrator.getServerNow()
          );
          chartRef.current?.updateLiquidity(liqState, configRef.current.showLiquidity !== false);
          setTelemetry((prev) => ({ ...prev, liquidity: liqState }));
        }
      }
    });
  };

  const applyCandlesToActiveChart = (candles: Candle[], forceFit: boolean) => {
    if (candles.length === 0) return;
    const latest = candles[candles.length - 1];
    const latestClose = latest?.close || 0;

    if (latestClose > 0) {
      streamManagerRef.current?.setAnchorPrice(latestClose);
      if (ringBufferRef.current.getSize() === 0) {
        ringBufferRef.current.push(clockCalibrator.getServerNow(), latestClose);
      }
      if (lastSpotPriceRef.current === 0) {
        lastSpotPriceRef.current = latestClose;
      }
      headerRef.current?.updateInstantReadout(
        latestClose,
        0,
        lastExchangeLatencyRef.current || 10
      );
      setSignalState((prev) => ({
        ...prev,
        currentPrice: latestClose,
        delayedPrice: latest.open,
        unpricedGap: wasmComputeGap(latestClose, latest.open),
      }));
    }

    chartRef.current?.setAllCandles(candles, forceFit && zoomModeRef.current === '60m');
    if (forceFit && zoomModeRef.current === '15m') {
      chartRef.current?.zoomLastCandles(15);
    }

    const showLiq = hasLiquidityOverlay(configRef.current.symbol);
    const liqState = showLiq
      ? liquidityTrackerRef.current.evaluate(
          configRef.current.symbol,
          candles,
          latestClose,
          clockCalibrator.getServerNow()
        )
      : EMPTY_LIQUIDITY_STATE;
    chartRef.current?.updateLiquidity(
      liqState,
      showLiq && configRef.current.showLiquidity !== false
    );
    setTelemetry((prev) => ({ ...prev, liquidity: liqState }));
  };

  const syncHistoricalCandles = (
    targetSymbol: MarketSymbol = configRef.current.symbol,
    forceFit: boolean = false
  ) => {
    const liveAnchor =
      configRef.current.symbol === targetSymbol
        ? ringBufferRef.current.getLatestPrice() || lastSpotPriceRef.current || 0
        : 0;
    fetchHistoricalBootstrap(targetSymbol, liveAnchor).then((candles) => {
      if (candles.length === 0) return;
      prewarmedCandlesRef.current[targetSymbol] = candles;
      if (hasLiquidityOverlay(targetSymbol)) {
        const lastClose = candles[candles.length - 1]?.close || 4066.5;
        setTimeout(() => syncGoldHtfCandles(lastClose), 120);
      }

      // Only apply to active chart if user is still viewing this symbol
      if (configRef.current.symbol !== targetSymbol) {
        persistCurrentSession();
        return;
      }

      const merged =
        candleManagerRef.current.getCandles().length > 0
          ? candleManagerRef.current.mergeHistoricalCandles(candles)
          : (candleManagerRef.current.setCandles(candles), candleManagerRef.current.getCandles());

      applyCandlesToActiveChart(merged, forceFit);
      persistCurrentSession();
    });
  };

  const handleSelectMarket = useCallback((nextSymbol: MarketSymbol) => {
    const isSameSymbol = configRef.current.symbol === nextSymbol;
    const preset = getMarketPreset(nextSymbol);

    const defaultZoomForSymbol: '15m' | '60m' = '60m';
    zoomModeRef.current = defaultZoomForSymbol;
    setZoomMode(defaultZoomForSymbol);

    if (isSameSymbol) {
      chartRef.current?.fitContent();
      streamManagerRef.current?.reconnectNow();
      syncHistoricalCandles(nextSymbol, true);
      return;
    }

    // Save current symbol's latest candles into pre-warmed cache before switching
    const currentCandles = candleManagerRef.current.getCandles();
    if (currentCandles.length > 0) {
      prewarmedCandlesRef.current[configRef.current.symbol] = currentCandles.map((c) => ({ ...c }));
    }

    const nextConfig: TerminalConfig = {
      ...configRef.current,
      symbol: nextSymbol,
      gapThreshold: preset.defaultGapThreshold,
      min3sVolume: preset.defaultMin3sVolume,
      activeFeed: 'spot',
    };
    configRef.current = nextConfig;
    setConfig(nextConfig);

    // Clear previous symbol's tick/CVD/liquidity buffers
    ringBufferRef.current.clear();
    deltaTrackerRef.current.clear();
    signalEvaluatorRef.current.reset();
    liquidityTrackerRef.current.reset();
    bookTickerRef.current = null;
    lastSpotPriceRef.current = 0;
    lastFuturesPriceRef.current = 0;
    lastPrimaryTickLocalMsRef.current = Date.now();

    // 0ms Instant Swap from pre-warmed cache if available
    const cached = prewarmedCandlesRef.current[nextSymbol] || [];

    let anchorPrice = 0;
    if (cached.length > 0) {
      candleManagerRef.current.setCandles(cached);
      anchorPrice = cached[cached.length - 1]?.close || 0;
      applyCandlesToActiveChart(candleManagerRef.current.getCandles(), true);
    } else {
      candleManagerRef.current.setCandles([]);
    }

    // Switch WebSocket streams to the fastest servers for nextSymbol immediately
    streamManagerRef.current?.setSymbol(nextSymbol, anchorPrice);

    // Fetch fresh 1-minute candles from fastest server & fit 1M chart
    syncHistoricalCandles(nextSymbol, true);
  }, []);

  const handleResetSession = useCallback(() => {
    clearPersistedSession();
    const defaultCfg: TerminalConfig = { ...DEFAULT_TERMINAL_CONFIG };
    const defaultZoom: '15m' | '60m' = '60m';
    configRef.current = defaultCfg;
    zoomModeRef.current = defaultZoom;
    isDrawerOpenRef.current = false;
    setConfig(defaultCfg);
    setZoomMode(defaultZoom);
    setIsDrawerOpen(false);

    ringBufferRef.current.clear();
    deltaTrackerRef.current.clear();
    signalEvaluatorRef.current.reset();
    liquidityTrackerRef.current.reset();
    bookTickerRef.current = null;
    lastSpotPriceRef.current = 0;
    lastFuturesPriceRef.current = 0;
    lastPrimaryTickLocalMsRef.current = Date.now();

    const cachedDefault = prewarmedCandlesRef.current[defaultCfg.symbol];
    if (cachedDefault.length > 0) {
      candleManagerRef.current.setCandles(cachedDefault);
      applyCandlesToActiveChart(candleManagerRef.current.getCandles(), true);
    }
    streamManagerRef.current?.setSymbol(
      defaultCfg.symbol,
      cachedDefault[cachedDefault.length - 1]?.close || 0
    );
    syncHistoricalCandles(defaultCfg.symbol, true);
  }, []);

  const handleToggleZoomMode = useCallback(() => {
    setZoomMode((prev) => {
      const next = prev === '60m' ? '15m' : '60m';
      zoomModeRef.current = next;
      if (chartRef.current) {
        if (next === '15m') {
          chartRef.current.zoomLastCandles(15);
        } else {
          chartRef.current.fitContent();
        }
      }
      return next;
    });
  }, []);

  const handleFitChart = useCallback(() => {
    zoomModeRef.current = '60m';
    setZoomMode('60m');
    chartRef.current?.fitContent();
  }, []);

  const handleReconnectStream = useCallback(() => {
    zoomModeRef.current = '60m';
    setZoomMode('60m');
    streamManagerRef.current?.reconnectNow();
    syncHistoricalCandles(configRef.current.symbol, true);
  }, []);

  // Keyboard hotkeys for instant execution reaction
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      if (e.key === '1' || e.key === 'g' || e.key === 'G') {
        handleSelectMarket('XAUUSDT');
      } else if (e.key === '2') {
        handleSelectMarket('BTCUSDT');
      } else if (e.key === 'r' || e.key === 'R') {
        setIsDrawerOpen((prev) => !prev);
      } else if (e.key === 'z' || e.key === 'Z') {
        handleToggleZoomMode();
      } else if (e.key === 'c' || e.key === 'C') {
        handleFitChart();
      } else if (e.key === 's' || e.key === 'S') {
        handleReconnectStream();
      } else if (e.key === 'f' || e.key === 'F') {
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen().catch(() => {});
        } else {
          document.exitFullscreen().catch(() => {});
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleSelectMarket, handleToggleZoomMode, handleFitChart, handleReconnectStream]);

  const handleConfigChange = useCallback(
    (newConfig: Partial<TerminalConfig>) => {
      if (newConfig.symbol && newConfig.symbol !== configRef.current.symbol) {
        handleSelectMarket(newConfig.symbol);
        return;
      }
      const merged = { ...configRef.current, ...newConfig };
      configRef.current = merged;
      setConfig(merged);
    },
    [handleSelectMarket]
  );

  const handleChangeLiquidityTfFilter = useCallback(
    (tf: 'ALL' | LiquidityTimeframe) => {
      handleConfigChange({ liquidityTfFilter: tf });
    },
    [handleConfigChange]
  );

  const handleToggleDrawer = useCallback(() => {
    setIsDrawerOpen((prev) => !prev);
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setIsDrawerOpen(false);
  }, []);

  // Bootstrap initial 60 1-minute candles for the active persisted symbol first (and pre-warm the secondary symbol)
  useEffect(() => {
    const initialSymbol = configRef.current.symbol;
    const secondarySymbol: MarketSymbol = isGoldSymbol(initialSymbol) ? 'BTCUSDT' : 'XAUUSDT';

    // Immediately render cached session candles if restored from localStorage
    const cachedActive = candleManagerRef.current.getCandles();
    if (cachedActive.length > 0) {
      applyCandlesToActiveChart(cachedActive, true);
    }

    syncHistoricalCandles(initialSymbol, true);
    fetchHistoricalBootstrap(secondarySymbol).then((secondaryCandles) => {
      if (secondaryCandles.length > 0) {
        prewarmedCandlesRef.current[secondarySymbol] = secondaryCandles;
        if (hasLiquidityOverlay(secondarySymbol)) {
          const anchor = secondaryCandles[secondaryCandles.length - 1]?.close || 4131.5;
          syncGoldHtfCandles(anchor);
        } else {
          persistCurrentSession();
        }
      } else if (hasLiquidityOverlay(secondarySymbol)) {
        syncGoldHtfCandles(4131.5);
      }
    });
  }, []);

  // Initialize WebSockets and Zero-Latency Data Pipeline
  useEffect(() => {
    clockCalibrator.start();

    const streamManager = new MarketStreamManager(
      {
        onTradeTick: (timeMs, price, qty, isBuyerMaker, source, exchangeTimeMs) => {
          if (exchangeTimeMs > 0) {
            lastExchangeLatencyRef.current = clockCalibrator.getCalibratedLatency(exchangeTimeMs);
          }

          if (source === 'spot') {
            lastSpotPriceRef.current = price;
          } else {
            lastFuturesPriceRef.current = price;
          }

          if (qty > 0) {
            deltaTrackerRef.current.addTrade(timeMs, price, qty, isBuyerMaker, source);
          }

          const localNow = Date.now();
          const activeSymbol = configRef.current.symbol;
          const activeFeed = configRef.current.activeFeed;
          const isPrimaryFeed = source === activeFeed;
          if (isPrimaryFeed) {
            lastPrimaryTickLocalMsRef.current = localNow;
          }

          // For Main GOLD (XAUUSD), all 4 parallel sockets (raw bookTicker, raw depth5@0ms, raw trade, and combined stream)
          // are monotonically deduplicated in MarketStreamManager — whichever socket arrives first drives the chart at 0ms!
          const shouldDriveChart =
            isGoldSymbol(activeSymbol)
              ? true
              : isPrimaryFeed || localNow - lastPrimaryTickLocalMsRef.current > 1200;

          if (shouldDriveChart) {
            ringBufferRef.current.push(timeMs, price);
            const { candle, gapMissedMinutes } = candleManagerRef.current.updateTick(
              timeMs,
              price,
              qty
            );
            if (isGoldSymbol(activeSymbol)) {
              liquidityTrackerRef.current.updateHtfWithLiveTick(timeMs, price, qty);
            }
            if (gapMissedMinutes > 0) {
              // Immediately render bridged timeline with zero holes & heal with official Binance klines
              chartRef.current?.setAllCandles(candleManagerRef.current.getCandles(), false);
              syncRecentBackfill(activeSymbol, true);
            } else {
              chartRef.current?.updateCurrentCandle(candle);
            }

            // 0ms Direct DOM Readout powered by Wasm gap kernel & 1.8s TradeRoyale Lead Window
            const refPrice = computeEffectiveLeadReferencePrice(
              ringBufferRef.current,
              timeMs,
              price,
              candle.open,
              configRef.current.lagSeconds
            );
            const instantGap = wasmComputeGap(price, refPrice);

            headerRef.current?.updateInstantReadout(
              price,
              instantGap,
              lastExchangeLatencyRef.current
            );
          }
        },
        onBookTicker: (bt) => {
          bookTickerRef.current = bt;
          const total = (bt.bidQty || 0) + (bt.askQty || 0);
          const bidPct = total > 0 ? ((bt.bidQty || 0) / total) * 100 : 50;
          chartRef.current?.updateBookPressure?.(bidPct, bt.bidPrice, bt.askPrice);
        },
        onConnectionChange: (stream, connected) => {
          if (stream === 'spot') setSpotConnected(connected);
          if (stream === 'futures') setFuturesConnected(connected);
        },
        onSimulationChange: (simulated) => {
          setIsSimulated(simulated);
        },
      },
      configRef.current.symbol
    );

    streamManagerRef.current = streamManager;
    streamManager.connect();

    return () => {
      clockCalibrator.stop();
      streamManager.disconnect();
    };
  }, []);

  const handleTriggerImpulse = useCallback((direction: 'long' | 'short' | 'take_profit') => {
    const now = clockCalibrator.getServerNow();
    const preset = getMarketPreset(configRef.current.symbol);
    const threshold = configRef.current.gapThreshold;
    const drillAmount =
      isGoldSymbol(configRef.current.symbol)
        ? Math.max(preset.defaultDrillGap, Number((threshold + 1.5).toFixed(2)))
        : Math.max(preset.defaultDrillGap, threshold + 15);

    if (direction === 'take_profit') {
      signalEvaluatorRef.current.forceDrillSignal('TAKE_PROFIT', now, drillAmount);
      return;
    }
    signalEvaluatorRef.current.forceDrillSignal(
      direction === 'long' ? 'LONG' : 'SHORT',
      now,
      drillAmount
    );
    streamManagerRef.current?.injectImpulse(direction, drillAmount);
  }, []);

  const handleTriggerSweepDrill = useCallback(() => {
    const now = clockCalibrator.getServerNow();
    const candles = candleManagerRef.current.getCandles();
    const curPrice =
      ringBufferRef.current.getLatestPrice() ||
      candleManagerRef.current.getCurrentCandle()?.close ||
      0;
    const drillLiqState = liquidityTrackerRef.current.triggerSweepDrill(
      configRef.current.symbol,
      candles,
      curPrice,
      now
    );
    chartRef.current?.updateLiquidity(drillLiqState, configRef.current.showLiquidity !== false);
    setTelemetry((prev) => ({ ...prev, liquidity: drillLiqState }));
    persistCurrentSession();

    if (drillLiqState.activeSweep) {
      const preset = getMarketPreset(configRef.current.symbol);
      signalEvaluatorRef.current.forceDrillSignal(
        drillLiqState.activeSweep.direction,
        now,
        preset.defaultDrillGap
      );
    }
  }, [persistCurrentSession]);

  const handleToggleLiquidity = useCallback(() => {
    const nextShow = configRef.current.showLiquidity === false;
    const nextConfig: TerminalConfig = { ...configRef.current, showLiquidity: nextShow };
    configRef.current = nextConfig;
    setConfig(nextConfig);

    const showLiq = hasLiquidityOverlay(nextConfig.symbol);
    const candles = candleManagerRef.current.getCandles();
    const curPrice =
      ringBufferRef.current.getLatestPrice() ||
      candleManagerRef.current.getCurrentCandle()?.close ||
      0;
    const liqState = showLiq
      ? liquidityTrackerRef.current.evaluate(
          nextConfig.symbol,
          candles,
          curPrice,
          clockCalibrator.getServerNow()
        )
      : EMPTY_LIQUIDITY_STATE;
    chartRef.current?.updateLiquidity(liqState, showLiq && nextShow);
  }, []);

  const handleToggleSimulation = useCallback((enabled: boolean) => {
    streamManagerRef.current?.setSimulationMode(enabled, true);
  }, []);

  // Fast 80ms engine loop with zero-render direct DOM updates & smart React reconciliation gating
  useEffect(() => {
    let lastPersistMs = Date.now();
    let lastSweptCount = liquidityTrackerRef.current.getSweptPoolIds().length;
    let lastDrawerFlushMs = 0;
    let lastSignalKey = '';
    let lastCommittedLiquidityRef: LiquidityState | null = null;

    const scheduleBackgroundPersist = () => {
      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        (window as Window & { requestIdleCallback: (cb: () => void) => void }).requestIdleCallback(
          () => persistCurrentSession()
        );
      } else {
        setTimeout(() => persistCurrentSession(), 0);
      }
    };

    let lastReconcileMs = Date.now();
    const tickTelemetry = () => {
      const exchangeNow = clockCalibrator.getServerNow();

      // Open the new 1-minute candle at exact 00:00.000 exchange server time
      const prevCount = candleManagerRef.current.getCandles().length;
      const rolledBar = candleManagerRef.current.ensureCurrentMinuteBar(exchangeNow);
      if (rolledBar && chartRef.current) {
        const nextCandles = candleManagerRef.current.getCandles();
        if (nextCandles.length - prevCount > 1) {
          chartRef.current.setAllCandles(nextCandles, false);
          syncRecentBackfill(configRef.current.symbol, true);
        } else {
          chartRef.current.updateCurrentCandle(rolledBar);
        }
      }

      // Continuous gap guard: if any minute hole is detected (or every 45s while visible),
      // silently reconcile with authoritative Binance 1m klines so zero candles are ever missed
      const checkNowMs = Date.now();
      const currentCandlesForCheck = candleManagerRef.current.getCandles();
      if (
        currentCandlesForCheck.length > 0 &&
        ((hasCandleTimelineGap(currentCandlesForCheck, exchangeNow) &&
          checkNowMs - lastReconcileMs > 4000) ||
          (typeof document !== 'undefined' &&
            !document.hidden &&
            checkNowMs - lastReconcileMs > 45000))
      ) {
        lastReconcileMs = checkNowMs;
        syncRecentBackfill(configRef.current.symbol, false);
      }

      const curPrice =
        ringBufferRef.current.getLatestPrice() ||
        candleManagerRef.current.getCurrentCandle()?.close ||
        0;

      const current1mOpen = candleManagerRef.current.getCurrentCandle()?.open || curPrice;
      const delPrice = computeEffectiveLeadReferencePrice(
        ringBufferRef.current,
        exchangeNow,
        curPrice,
        current1mOpen,
        configRef.current.lagSeconds
      );

      if (chartRef.current && curPrice > 0) {
        chartRef.current.updatePriceLines(curPrice, delPrice);
      }

      const deltaStats = deltaTrackerRef.current.computeStats(exchangeNow);
      const candles = candleManagerRef.current.getCandles();
      const hasLiq = hasLiquidityOverlay(configRef.current.symbol);
      const showGoldLiquidity = hasLiq && configRef.current.showLiquidity !== false;
      const liqState = hasLiq
        ? liquidityTrackerRef.current.evaluate(
            configRef.current.symbol,
            candles,
            curPrice,
            exchangeNow,
            deltaStats.net3sDelta
          )
        : EMPTY_LIQUIDITY_STATE;
      chartRef.current?.updateLiquidity(liqState, showGoldLiquidity);

      // Persist session off the hot path if a new liquidity sweep happened or every 15 seconds
      const nowMs = Date.now();
      if (liqState.sweptCount !== lastSweptCount || nowMs - lastPersistMs > 15000) {
        lastSweptCount = liqState.sweptCount;
        lastPersistMs = nowMs;
        scheduleBackgroundPersist();
      }

      const suppressWarnings = isGoldSymbol(configRef.current.symbol);
      const evaluatedSignal = signalEvaluatorRef.current.evaluate(
        exchangeNow,
        curPrice,
        delPrice,
        configRef.current.gapThreshold,
        configRef.current.min3sVolume,
        deltaStats,
        suppressWarnings
      );

      const currentSecInMin = (exchangeNow / 1000) % 60;
      const countdown = 60 - currentSecInMin;
      const { closingSide, bidImbalancePct } = computeClosingPressure(bookTickerRef.current);

      // Update header countdown + closing pressure directly in DOM (0 React renders)
      headerRef.current?.updateCountdown(countdown, closingSide);

      // Only trigger React signal state reconciliation when signal type/warning/message changes
      // or at 200ms cadence while Radar drawer is visible
      const drawerVisible = isDrawerOpenRef.current;
      const nextSignalKey = `${evaluatedSignal.type}:${evaluatedSignal.isFakeoutRisk ? 1 : 0}:${
        evaluatedSignal.type === 'NEUTRAL' ? '' : evaluatedSignal.message
      }`;
      const drawerDue = drawerVisible && nowMs - lastDrawerFlushMs >= 200;

      if (nextSignalKey !== lastSignalKey || drawerDue) {
        lastSignalKey = nextSignalKey;
        setSignalState(evaluatedSignal);
      }

      // Only commit telemetry object to React when Radar drawer is open (5Hz) or liquidity state changed
      const liquidityChanged = liqState !== lastCommittedLiquidityRef;
      if (drawerDue || (drawerVisible && liquidityChanged)) {
        lastDrawerFlushMs = nowMs;
        lastCommittedLiquidityRef = liqState;
        const spotP = lastSpotPriceRef.current;
        const futP = lastFuturesPriceRef.current;
        const futuresBasis = spotP > 0 && futP > 0 ? futP - spotP : 0;

        setTelemetry({
          fps: measuredFpsRef.current,
          tps: deltaStats.tps,
          exchangeLatencyMs: lastExchangeLatencyRef.current,
          spotConnected,
          futuresConnected,
          isSimulated,
          candleCountdownSec: countdown,
          closingSide,
          bidImbalancePct,
          futuresBasis,
          trailPrices: ringBufferRef.current.getTrailPrices(exchangeNow),
          liquidity: liqState,
        });
      }
    };

    const intervalId = setInterval(tickTelemetry, 80);

    return () => {
      clearInterval(intervalId);
    };
  }, [spotConnected, futuresConnected, isSimulated, persistCurrentSession]);

  let flashBorderClass = '';
  if (signalState.type === 'LONG') {
    flashBorderClass = 'flash-green';
  } else if (signalState.type === 'SHORT') {
    flashBorderClass = 'flash-red';
  } else if (signalState.type === 'TAKE_PROFIT') {
    flashBorderClass = 'flash-amber';
  }

  return (
    <div
      data-signal-state={signalState.type}
      data-active-symbol={config.symbol}
      className={`relative w-screen h-screen flex flex-col bg-[#06080D] text-white overflow-hidden select-none ${flashBorderClass}`}
    >
      <UnifiedHeader
        ref={headerRef}
        currentPrice={signalState.currentPrice}
        candleCountdownSec={telemetry.candleCountdownSec}
        closingSide={telemetry.closingSide}
        signalState={signalState}
        config={config}
        exchangeLatencyMs={telemetry.exchangeLatencyMs}
        spotConnected={spotConnected}
        futuresConnected={futuresConnected}
        isSimulated={isSimulated}
        zoomMode={zoomMode}
        onSelectMarket={handleSelectMarket}
        onToggleZoomMode={handleToggleZoomMode}
        onFitChart={handleFitChart}
        onReconnectStream={handleReconnectStream}
        onToggleLiquidity={handleToggleLiquidity}
        onToggleDrawer={handleToggleDrawer}
        isDrawerOpen={isDrawerOpen}
      />

      <main className="flex-1 w-full h-full relative min-h-0 overflow-hidden flex flex-row">
        <div className="flex-1 h-full min-w-0 relative">
          <ChartContainer
            ref={chartRef}
            symbol={config.symbol}
            candles={candleManagerRef.current.getCandles()}
            lagSeconds={config.lagSeconds}
            showLiquidity={hasLiquidityOverlay(config.symbol) && config.showLiquidity !== false}
            liquidityTfFilter={config.liquidityTfFilter || 'ALL'}
            onChangeLiquidityTfFilter={handleChangeLiquidityTfFilter}
            onToggleLiquidity={handleToggleLiquidity}
            onTriggerSweepDrill={handleTriggerSweepDrill}
          />
        </div>

        {isDrawerOpen && (
          <aside className="absolute inset-y-0 right-0 sm:static z-30 w-80 sm:w-96 h-full bg-[#080B11] border-l border-white/10 p-3 flex flex-col shadow-2xl shrink-0">
            <RightTelemetryPanel
              config={config}
              onChangeConfig={handleConfigChange}
              signalState={signalState}
              telemetry={telemetry}
              onTriggerImpulse={handleTriggerImpulse}
              onTriggerSweepDrill={handleTriggerSweepDrill}
              onToggleSimulation={handleToggleSimulation}
              onResetSession={handleResetSession}
              onClose={handleCloseDrawer}
            />
          </aside>
        )}
      </main>
    </div>
  );
}
