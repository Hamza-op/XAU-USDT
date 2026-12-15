import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  ActiveTradeCoach,
  AlphaRegime,
  BookTicker,
  Candle,
  GoldMicrostructureState,
  hasLiquidityOverlay,
  isGoldSymbol,
  LiquidityState,
  LiquidityTimeframe,
  MarketSymbol,
  SignalState,
  TerminalConfig,
  TelemetryState,
  UpstreamLeadVenue,
} from './types/terminal';
import {
  RingPriceBuffer,
  CandleManager,
  RollingDeltaTracker,
  DeltaStats,
  SignalEvaluator,
  LiquidityTracker,
  TickEfficiencyTracker,
  OrderFlowImbalanceTracker,
  CrossVenueConsensusTracker,
  TradeRoyaleGhostTracker,
  IndexBasisTracker,
  Rolling5mSweepTracker,
  UpstreamLeadTracker,
  computePreMoveLead,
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
  WorkerStreamBridge,
  fetchHistoricalBootstrap,
  fetchRecentKlinesBackfill,
  fetchMultiTimeframeGoldCandles,
  clockCalibrator,
} from './utils/streams';
import { AudioSniperEngine } from './utils/audio';
import { UnifiedHeader, UnifiedHeaderRef } from './components/UnifiedHeader';
import { ChartContainer, ChartContainerRef } from './components/ChartContainer';
const RightTelemetryPanel = lazy(() =>
  import('./components/RightTelemetryPanel').then((m) => ({ default: m.RightTelemetryPanel }))
);

const SWISSQUOTE_PROXY_STORAGE_KEY = 'arena_swissquote_proxy_url';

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
  const [swissquoteProxyUrl, setSwissquoteProxyUrl] = useState<string>(() => {
    try {
      return typeof window !== 'undefined'
        ? window.localStorage.getItem(SWISSQUOTE_PROXY_STORAGE_KEY) || ''
        : '';
    } catch {
      return '';
    }
  });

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
  const efficiencyTrackerRef = useRef<TickEfficiencyTracker>(new TickEfficiencyTracker());
  const ofiTrackerRef = useRef<OrderFlowImbalanceTracker>(new OrderFlowImbalanceTracker());
  const consensusTrackerRef = useRef<CrossVenueConsensusTracker>(new CrossVenueConsensusTracker());
  const ghostTrackerRef = useRef<TradeRoyaleGhostTracker>(new TradeRoyaleGhostTracker());
  const indexBasisTrackerRef = useRef<IndexBasisTracker>(new IndexBasisTracker());
  const rolling5mSweepTrackerRef = useRef<Rolling5mSweepTracker>(new Rolling5mSweepTracker());
  const upstreamLeadTrackerRef = useRef<UpstreamLeadTracker>(new UpstreamLeadTracker());
  const latestIndexPriceRef = useRef<number>(0);
  const latestMarkPriceRef = useRef<number>(0);
  const upstreamConnectedRef = useRef<Record<UpstreamLeadVenue, boolean>>({
    extended: false,
    lighter: false,
    swissquote: false,
  });
  const audioSniperRef = useRef<AudioSniperEngine>(new AudioSniperEngine());
  const lastZeroMsEvalRef = useRef<number>(0);
  const lastSignalTypeRef = useRef<string>('NEUTRAL');
  const lastSignalRegimeRef = useRef<AlphaRegime>('NEUTRAL');
  const lastTradeCoachRef = useRef<ActiveTradeCoach | null>(null);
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
  const streamManagerRef = useRef<WorkerStreamBridge | null>(null);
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
  const swissquoteProxyUrlRef = useRef<string>(swissquoteProxyUrl);
  swissquoteProxyUrlRef.current = swissquoteProxyUrl;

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
  const wasHiddenRef = useRef<boolean>(false);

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
      const wasHidden = wasHiddenRef.current;
      wasHiddenRef.current = false;
      const exchangeNow = clockCalibrator.getServerNow();
      const gapExists = hasCandleTimelineGap(candleManagerRef.current.getCandles(), exchangeNow);
      const staleFeed = Date.now() - lastPrimaryTickLocalMsRef.current > 2000;

      if (wasHidden || gapExists || staleFeed) {
        streamManagerRef.current?.verifyAndHealConnections();
        if (gapExists || staleFeed) {
          syncRecentBackfill(configRef.current.symbol, gapExists);
        }
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        wasHiddenRef.current = true;
        persistCurrentSession();
      } else {
        handleWakeAndBackfill();
      }
    };

    const flushOnPageHide = () => {
      wasHiddenRef.current = true;
      persistCurrentSession();
    };

    window.addEventListener('pagehide', flushOnPageHide);
    window.addEventListener('pageshow', handleWakeAndBackfill);
    window.addEventListener('focus', handleWakeAndBackfill);
    window.addEventListener('online', handleWakeAndBackfill);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushOnPageHide);
      window.removeEventListener('pageshow', handleWakeAndBackfill);
      window.removeEventListener('focus', handleWakeAndBackfill);
      window.removeEventListener('online', handleWakeAndBackfill);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [persistCurrentSession, syncRecentBackfill]);

  // Lightweight real FPS sampler (zero React state allocations; only runs when Radar drawer is open)
  useEffect(() => {
    if (!isDrawerOpen) return;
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
  }, [isDrawerOpen]);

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

    if (isGoldSymbol(configRef.current.symbol)) {
      rolling5mSweepTrackerRef.current.seedFromCandles(candles);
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

    const applyFetched = (candles: Candle[], shouldFit: boolean) => {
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

      applyCandlesToActiveChart(merged, shouldFit);
      persistCurrentSession();
    };

    // 2-Stage Instant Bootstrap for Gold: fetch fast 90-bar window (~9KB) first for instant chart paint,
    // then lazily backfill the full 1,440-bar 24h history in the background without blocking startup.
    if (isGoldSymbol(targetSymbol)) {
      fetchHistoricalBootstrap(targetSymbol, liveAnchor, 90).then((fastCandles) => {
        applyFetched(fastCandles, forceFit);
        setTimeout(() => {
          if (configRef.current.symbol !== targetSymbol) return;
          const anchor =
            ringBufferRef.current.getLatestPrice() ||
            fastCandles[fastCandles.length - 1]?.close ||
            liveAnchor;
          fetchHistoricalBootstrap(targetSymbol, anchor, 1440).then((fullCandles) => {
            applyFetched(fullCandles, false);
          });
        }, 1500);
      });
      return;
    }

    fetchHistoricalBootstrap(targetSymbol, liveAnchor).then((candles) => {
      applyFetched(candles, forceFit);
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
    efficiencyTrackerRef.current.clear();
    ofiTrackerRef.current.clear();
    consensusTrackerRef.current.clear();
    ghostTrackerRef.current.reset();
    indexBasisTrackerRef.current.clear();
    rolling5mSweepTrackerRef.current.clear();
    upstreamLeadTrackerRef.current.clear();
    liquidityTrackerRef.current.reset();
    bookTickerRef.current = null;
    lastSpotPriceRef.current = 0;
    lastFuturesPriceRef.current = 0;
    latestIndexPriceRef.current = 0;
    latestMarkPriceRef.current = 0;
    lastSignalTypeRef.current = 'NEUTRAL';
    lastSignalRegimeRef.current = 'NEUTRAL';
    lastTradeCoachRef.current = null;
    if (!isGoldSymbol(nextSymbol)) {
      upstreamConnectedRef.current = { extended: false, lighter: false, swissquote: false };
    }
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
    efficiencyTrackerRef.current.clear();
    ofiTrackerRef.current.clear();
    consensusTrackerRef.current.clear();
    ghostTrackerRef.current.reset();
    indexBasisTrackerRef.current.clear();
    rolling5mSweepTrackerRef.current.clear();
    upstreamLeadTrackerRef.current.clear();
    liquidityTrackerRef.current.reset();
    bookTickerRef.current = null;
    lastSpotPriceRef.current = 0;
    lastFuturesPriceRef.current = 0;
    latestIndexPriceRef.current = 0;
    latestMarkPriceRef.current = 0;
    lastSignalTypeRef.current = 'NEUTRAL';
    lastSignalRegimeRef.current = 'NEUTRAL';
    lastTradeCoachRef.current = null;
    upstreamConnectedRef.current = { extended: false, lighter: false, swissquote: false };
    try {
      window.localStorage.removeItem(SWISSQUOTE_PROXY_STORAGE_KEY);
    } catch {}
    swissquoteProxyUrlRef.current = '';
    setSwissquoteProxyUrl('');
    streamManagerRef.current?.setSwissquoteProxyUrl(null);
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
      } else if (e.key === 'm' || e.key === 'M') {
        const nextAudio = !(configRef.current.audioAlerts === true);
        audioSniperRef.current.setEnabled(nextAudio);
        const merged = { ...configRef.current, audioAlerts: nextAudio };
        configRef.current = merged;
        setConfig(merged);
      } else if (e.key === 't' || e.key === 'T') {
        const cur = configRef.current.renderMode || 'turbo';
        const nextMode = cur === 'turbo' ? 'stable' : cur === 'stable' ? 'smooth' : 'turbo';
        const merged = { ...configRef.current, renderMode: nextMode as 'stable' | 'smooth' | 'turbo' };
        configRef.current = merged;
        setConfig(merged);
      } else if (e.key === 'l' || e.key === 'L') {
        const nextGhost = configRef.current.showTradeRoyaleGhost === false;
        const merged = { ...configRef.current, showTradeRoyaleGhost: nextGhost };
        configRef.current = merged;
        setConfig(merged);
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

  const handleChangeSwissquoteProxyUrl = useCallback((rawUrl: string) => {
    const trimmed = rawUrl.trim();
    swissquoteProxyUrlRef.current = trimmed;
    setSwissquoteProxyUrl(trimmed);
    try {
      if (trimmed) {
        window.localStorage.setItem(SWISSQUOTE_PROXY_STORAGE_KEY, trimmed);
      } else {
        window.localStorage.removeItem(SWISSQUOTE_PROXY_STORAGE_KEY);
      }
    } catch {}
    streamManagerRef.current?.setSwissquoteProxyUrl(trimmed || null);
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
    // Defer secondary symbol pre-warm so active XAUUSDT startup gets 100% of network & CPU
    const secondaryTimer = setTimeout(() => {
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
    }, 4000);
    return () => clearTimeout(secondaryTimer);
  }, []);

  // Sync audio engine state with persisted config
  useEffect(() => {
    audioSniperRef.current.setEnabled(config.audioAlerts === true);
  }, [config.audioAlerts]);

  const atrCacheRef = useRef<{ len: number; time: number; high: number; low: number; atr1m: number }>({
    len: 0,
    time: 0,
    high: 0,
    low: 0,
    atr1m: 0.9,
  });

  const computeMicrostructure = useCallback(
    (
      nowMs: number,
      price: number,
      includeVenues: boolean = false,
      deltaStatsOverride?: DeltaStats
    ): GoldMicrostructureState => {
      const localNow = Date.now();
      const cfg = configRef.current;
      const eff = efficiencyTrackerRef.current.compute(localNow, 2000);
      const ofi = ofiTrackerRef.current.computeOfi(localNow, 3000);
      const bt = bookTickerRef.current;
      const multiBook = ofiTrackerRef.current.computeMultiBook(bt?.bidQty, bt?.askQty, localNow);
      const consensus = consensusTrackerRef.current.getConsensus(localNow, eff.netMove, includeVenues);
      const closing = computeClosingPressure(bt);
      const preMoveLead = computePreMoveLead(
        ofi.ofiScore,
        consensus.leadDeltaUsd,
        closing.bidImbalancePct,
        consensus.activePeerCount,
        multiBook.multiBookScore
      );
      const ghost = ghostTrackerRef.current.update(
        nowMs,
        price,
        ringBufferRef.current,
        cfg.lagSeconds
      );
      const dStats = deltaStatsOverride ?? deltaTrackerRef.current.computeStats(nowMs);
      const basisState = indexBasisTrackerRef.current.getState();
      const sweepLevels = rolling5mSweepTrackerRef.current.getLevels(nowMs);
      const upstreamLead = upstreamLeadTrackerRef.current.evaluate(localNow);
      const price60sAgo =
        ringBufferRef.current.getSize() >= 2
          ? ringBufferRef.current.getPriceSecondsAgo(nowMs, 60)
          : null;
      const priceMove60s =
        price60sAgo && price60sAgo > 0
          ? Math.round((price - price60sAgo) * 1000) / 1000
          : 0;
      const activeTradeCoach =
        signalEvaluatorRef.current.getActiveTradeCoach(nowMs, price) ?? lastTradeCoachRef.current;

      const candles = candleManagerRef.current.getCandles();
      const lastCandle = candles.length > 0 ? candles[candles.length - 1] : null;
      const atrCache = atrCacheRef.current;
      let atr1m = atrCache.atr1m;
      if (
        lastCandle &&
        (candles.length !== atrCache.len ||
          lastCandle.time !== atrCache.time ||
          lastCandle.high !== atrCache.high ||
          lastCandle.low !== atrCache.low)
      ) {
        let atrSum = 0;
        let atrCount = 0;
        const start = Math.max(0, candles.length - 14);
        for (let i = start; i < candles.length; i++) {
          const c = candles[i];
          const prevClose = i > 0 ? candles[i - 1].close : c.open;
          const tr = Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
          atrSum += tr;
          atrCount++;
        }
        atr1m = atrCount > 0 ? Math.round((atrSum / atrCount) * 100) / 100 : 0.9;
        atrCache.len = candles.length;
        atrCache.time = lastCandle.time;
        atrCache.high = lastCandle.high;
        atrCache.low = lastCandle.low;
        atrCache.atr1m = atr1m;
      }
      const volatilityRegime: GoldMicrostructureState['volatilityRegime'] =
        atr1m >= 3.2 ? 'EXTREME' : atr1m >= 2.0 ? 'HIGH' : atr1m >= 0.8 ? 'NORMAL' : 'CALM';
      const effectiveThreshold =
        cfg.adaptiveAtrThreshold !== false
          ? Math.round(Math.max(cfg.gapThreshold, Math.min(cfg.gapThreshold * 2.2, atr1m * 0.85)) * 100) / 100
          : cfg.gapThreshold;

      return {
        efficiencyRatio: eff.efficiencyRatio,
        reversals2s: eff.reversals,
        velocityUsdPerSec: eff.velocityUsdPerSec,
        ofiScore: ofi.ofiScore,
        spreadUsd: ofi.spreadUsd,
        spreadRatio: ofi.spreadRatio,
        atr1m,
        volatilityRegime,
        effectiveThreshold,
        tradeRoyaleGhostPrice: ghost.ghostPrice,
        tradeRoyaleEdgeUsd: ghost.edgeUsd,
        consensus,
        preMoveLead,
        multiBookScore: multiBook.multiBookScore,
        l5Imb: multiBook.l5Imb,
        l20Imb: multiBook.l20Imb,
        ofiCks3s: ofi.ofiScore,
        whaleCvd10s: dStats.whaleCvd10s,
        whaleCvd5s: dStats.whaleCvd5s,
        wallEaterDirection: dStats.wallEaterDirection,
        indexPrice: basisState.indexPrice,
        basisUsd: basisState.basisUsd,
        basisZ30m: basisState.basisZ30m,
        activeSweep5m: sweepLevels.activeSweep,
        upstreamLead,
        alphaRegime: lastSignalRegimeRef.current,
        activeTradeCoach,
        priceMove60s,
      };
    },
    []
  );

  // Initialize WebSockets and Zero-Latency Data Pipeline (inside Dedicated Web Worker)
  useEffect(() => {
    const streamManager = new WorkerStreamBridge(
      {
        onTradeTick: (
          timeMs,
          price,
          qty,
          isBuyerMaker,
          source,
          exchangeTimeMs,
          isBookLead,
          workerLatencyMs
        ) => {
          // WorkerStreamBridge already syncs Worker clockSkewMs & transportFloorMs via applyExternalCalibration
          if (typeof workerLatencyMs === 'number' && Number.isFinite(workerLatencyMs) && workerLatencyMs > 0) {
            lastExchangeLatencyRef.current = workerLatencyMs;
          } else if (exchangeTimeMs > 0) {
            lastExchangeLatencyRef.current = clockCalibrator.getCalibratedLatency(exchangeTimeMs);
          }

          if (source === 'spot') {
            lastSpotPriceRef.current = price;
          } else {
            lastFuturesPriceRef.current = price;
          }

          // Strictly separate real @trade executions from @bookTicker/@depth5@0ms BBO lead
          if (!isBookLead && qty > 0) {
            deltaTrackerRef.current.addTrade(timeMs, price, qty, isBuyerMaker, source);
          }

          const localNow = Date.now();
          const activeSymbol = configRef.current.symbol;
          const activeFeed = configRef.current.activeFeed;
          const isPrimaryFeed = source === activeFeed;
          if (isPrimaryFeed) {
            lastPrimaryTickLocalMsRef.current = localNow;
          }

          const shouldDriveChart =
            isGoldSymbol(activeSymbol)
              ? true
              : isPrimaryFeed || localNow - lastPrimaryTickLocalMsRef.current > 1200;

          if (shouldDriveChart) {
            ringBufferRef.current.push(timeMs, price);
            efficiencyTrackerRef.current.push(localNow, price);
            consensusTrackerRef.current.updateBinance(
              price,
              bookTickerRef.current?.bidPrice || price,
              bookTickerRef.current?.askPrice || price,
              localNow
            );
            if (isGoldSymbol(activeSymbol)) {
              upstreamLeadTrackerRef.current.updateBinance(price, localNow);
              rolling5mSweepTrackerRef.current.update(timeMs, price);
              if (latestIndexPriceRef.current > 0) {
                const bt = bookTickerRef.current;
                const perpMid =
                  bt && bt.bidPrice > 0 && bt.askPrice >= bt.bidPrice
                    ? (bt.bidPrice + bt.askPrice) * 0.5
                    : price;
                indexBasisTrackerRef.current.update(
                  perpMid,
                  latestIndexPriceRef.current,
                  localNow,
                  latestMarkPriceRef.current || undefined
                );
              }
            }

            const { candle, gapMissedMinutes } = candleManagerRef.current.updateTick(
              timeMs,
              price,
              isBookLead ? 0 : qty
            );
            if (hasLiquidityOverlay(activeSymbol)) {
              liquidityTrackerRef.current.updateHtfWithLiveTick(timeMs, price, isBookLead ? 0 : qty);
            }
            if (gapMissedMinutes > 0) {
              chartRef.current?.setAllCandles(candleManagerRef.current.getCandles(), false);
              syncRecentBackfill(activeSymbol, true);
            } else {
              chartRef.current?.updateCurrentCandle(candle);
            }
            chartRef.current?.pushLiveTick?.(timeMs, price, isBookLead ? 0 : qty);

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

            // 0ms Event-Driven Signal Evaluation Fast-Path (fires immediately on real moves, skips calm-tick CPU burn)
            const isNeutral = lastSignalTypeRef.current === 'NEUTRAL';
            const evalElapsed = localNow - lastZeroMsEvalRef.current;
            const nearTrigger = Math.abs(instantGap) >= configRef.current.gapThreshold * 0.65;
            const shouldEval = isNeutral
              ? (nearTrigger && evalElapsed >= 8) || evalElapsed >= 80
              : evalElapsed >= 35;
            if (shouldEval) {
              lastZeroMsEvalRef.current = localNow;
              const isGold = isGoldSymbol(activeSymbol);
              const deltaStats = deltaTrackerRef.current.computeStats(timeMs);
              const micro = isGold ? computeMicrostructure(timeMs, price, false, deltaStats) : undefined;
              const evaluated = signalEvaluatorRef.current.evaluate(
                timeMs,
                price,
                refPrice,
                configRef.current.gapThreshold,
                configRef.current.min3sVolume,
                deltaStats,
                false,
                micro
                  ? {
                      ...micro,
                      antiFakeoutShield: configRef.current.antiFakeoutShield !== false,
                      adaptiveAtrThreshold: configRef.current.adaptiveAtrThreshold !== false,
                    }
                  : undefined
              );
              const prevType = lastSignalTypeRef.current;
              const prevRegime = lastSignalRegimeRef.current;
              const nextRegime = evaluated.regime ?? 'NEUTRAL';
              const nextCoach = evaluated.activeTradeCoach ?? null;
              lastSignalRegimeRef.current = nextRegime;
              lastTradeCoachRef.current = nextCoach?.shouldExit ? nextCoach : null;
              if (micro) {
                micro.alphaRegime = nextRegime;
                micro.activeTradeCoach = nextCoach;
                chartRef.current?.updateAlphaHud?.({
                  multiBookScore: micro.multiBookScore,
                  ofiCks3s: micro.ofiCks3s,
                  whaleCvd10s: micro.whaleCvd10s,
                  wallEaterDirection: micro.wallEaterDirection,
                  basisZ30m: micro.basisZ30m,
                  upstreamLead: micro.upstreamLead,
                  alphaRegime: nextRegime,
                  activeTradeCoach: nextCoach,
                  activeSweep5m: micro.activeSweep5m,
                });
              }
              headerRef.current?.updateTradeCoach?.(nextCoach);

              const typeChanged = evaluated.type !== prevType;
              const regimeChanged = nextRegime !== prevRegime;
              if (typeChanged || (regimeChanged && evaluated.type !== 'NEUTRAL')) {
                lastSignalTypeRef.current = evaluated.type;
                setSignalState(evaluated);
                if (configRef.current.audioAlerts) {
                  audioSniperRef.current.playSignal(evaluated.type, evaluated.regime);
                }
              }
            }
          }
        },
        onBookTicker: (bt) => {
          bookTickerRef.current = bt;
          if (isGoldSymbol(configRef.current.symbol)) {
            const mb = ofiTrackerRef.current.computeMultiBook(bt.bidQty || 0, bt.askQty || 0, Date.now());
            const mbPct = Math.max(0, Math.min(100, (mb.multiBook + 1) * 50));
            chartRef.current?.updateBookPressure?.(mbPct, bt.bidPrice, bt.askPrice);
          } else {
            const total = (bt.bidQty || 0) + (bt.askQty || 0);
            const bidPct = total > 0 ? ((bt.bidQty || 0) / total) * 100 : 50;
            chartRef.current?.updateBookPressure?.(bidPct, bt.bidPrice, bt.askPrice);
          }
        },
        onDepthSnapshot: (
          bidPrice,
          bidQty,
          askPrice,
          askQty,
          bidDepth5,
          askDepth5,
          _timeMs,
          bids5,
          asks5
        ) => {
          ofiTrackerRef.current.updateBook(
            Date.now(),
            bidPrice,
            bidQty,
            askPrice,
            askQty,
            bidDepth5,
            askDepth5,
            bids5,
            asks5
          );
        },
        onDepth20: (l20Imb) => {
          const localNow = Date.now();
          ofiTrackerRef.current.updateDepth20(l20Imb, localNow);
          const bt = bookTickerRef.current;
          const mb = ofiTrackerRef.current.computeMultiBook(bt?.bidQty, bt?.askQty, localNow);
          const mbPct = Math.max(0, Math.min(100, (mb.multiBook + 1) * 50));
          chartRef.current?.updateBookPressure?.(mbPct, bt?.bidPrice || 0, bt?.askPrice || 0);
        },
        onMarkIndex: (markPrice, indexPrice) => {
          latestMarkPriceRef.current = markPrice;
          latestIndexPriceRef.current = indexPrice;
          const bt = bookTickerRef.current;
          const perpMid =
            bt && bt.bidPrice > 0 && bt.askPrice >= bt.bidPrice
              ? (bt.bidPrice + bt.askPrice) * 0.5
              : lastFuturesPriceRef.current ||
                lastSpotPriceRef.current ||
                ringBufferRef.current.getLatestPrice() ||
                0;
          if (perpMid > 0 && indexPrice > 0) {
            indexBasisTrackerRef.current.update(perpMid, indexPrice, Date.now(), markPrice);
          }
        },
        onPeerQuote: (id, bid, ask, _timeMs) => {
          consensusTrackerRef.current.updatePeer(id, bid, ask, Date.now());
        },
        onPeerConnection: (id, connected) => {
          consensusTrackerRef.current.setPeerConnected(id, connected);
        },
        onUpstreamLeadQuote: (venue, bid, ask) => {
          const localNow = Date.now();
          upstreamConnectedRef.current[venue] = true;
          const binanceMid =
            lastFuturesPriceRef.current ||
            lastSpotPriceRef.current ||
            ringBufferRef.current.getLatestPrice() ||
            0;
          if (binanceMid > 0) {
            upstreamLeadTrackerRef.current.updateBinance(binanceMid, localNow);
          }
          upstreamLeadTrackerRef.current.updateLeader(venue, bid, ask, localNow);
        },
        onUpstreamLeadConnection: (venue, connected) => {
          upstreamConnectedRef.current[venue] = connected;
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

    if (swissquoteProxyUrlRef.current) {
      streamManager.setSwissquoteProxyUrl(swissquoteProxyUrlRef.current);
    }
    streamManagerRef.current = streamManager;
    streamManager.connect();

    return () => {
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

      // Continuous gap guard: if any minute hole is detected,
      // silently reconcile with authoritative Binance 1m klines so zero candles are ever missed
      const checkNowMs = Date.now();
      const currentCandlesForCheck = candleManagerRef.current.getCandles();
      if (
        currentCandlesForCheck.length > 0 &&
        hasCandleTimelineGap(currentCandlesForCheck, exchangeNow) &&
        checkNowMs - lastReconcileMs > 4000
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

      const deltaStats = deltaTrackerRef.current.computeStats(exchangeNow);
      const isGold = isGoldSymbol(configRef.current.symbol);
      const drawerVisibleNow = isDrawerOpenRef.current;
      const micro =
        isGold && curPrice > 0
          ? computeMicrostructure(exchangeNow, curPrice, drawerVisibleNow, deltaStats)
          : undefined;
      const ghostOrDelayedPrice =
        isGold && configRef.current.showTradeRoyaleGhost !== false && micro && micro.tradeRoyaleGhostPrice > 0
          ? micro.tradeRoyaleGhostPrice
          : delPrice;

      if (chartRef.current && curPrice > 0) {
        chartRef.current.updatePriceLines(curPrice, ghostOrDelayedPrice);
        if (micro) {
          chartRef.current.updateMicrostructureHud?.(
            micro.efficiencyRatio,
            micro.consensus.activePeerCount,
            micro.consensus.totalPeerCount,
            micro.consensus.isSingleVenueDivergence,
            micro.preMoveLead,
            micro.atr1m
          );
          headerRef.current?.updateEdgeTelemetry?.(
            micro.tradeRoyaleEdgeUsd,
            micro.consensus.activePeerCount,
            micro.consensus.totalPeerCount,
            micro.consensus.isSingleVenueDivergence
          );
        }
      }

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

      const suppressWarnings = isGold && configRef.current.antiFakeoutShield === false;
      const evaluatedSignal = signalEvaluatorRef.current.evaluate(
        exchangeNow,
        curPrice,
        delPrice,
        configRef.current.gapThreshold,
        configRef.current.min3sVolume,
        deltaStats,
        suppressWarnings,
        micro
          ? {
              ...micro,
              antiFakeoutShield: configRef.current.antiFakeoutShield !== false,
              adaptiveAtrThreshold: configRef.current.adaptiveAtrThreshold !== false,
            }
          : undefined
      );
      const prevSignalType = lastSignalTypeRef.current;
      const prevSignalRegime = lastSignalRegimeRef.current;
      const nextRegime = evaluatedSignal.regime ?? 'NEUTRAL';
      const nextCoach = evaluatedSignal.activeTradeCoach ?? null;
      lastSignalTypeRef.current = evaluatedSignal.type;
      lastSignalRegimeRef.current = nextRegime;
      lastTradeCoachRef.current = nextCoach?.shouldExit ? nextCoach : null;
      if (micro) {
        micro.alphaRegime = nextRegime;
        micro.activeTradeCoach = nextCoach;
        chartRef.current?.updateAlphaHud?.({
          multiBookScore: micro.multiBookScore,
          ofiCks3s: micro.ofiCks3s,
          whaleCvd10s: micro.whaleCvd10s,
          wallEaterDirection: micro.wallEaterDirection,
          basisZ30m: micro.basisZ30m,
          upstreamLead: micro.upstreamLead,
          alphaRegime: nextRegime,
          activeTradeCoach: nextCoach,
          activeSweep5m: micro.activeSweep5m,
        });
      }
      headerRef.current?.updateTradeCoach?.(nextCoach);
      if (
        configRef.current.audioAlerts &&
        (evaluatedSignal.type !== prevSignalType ||
          (evaluatedSignal.type !== 'NEUTRAL' && nextRegime !== prevSignalRegime))
      ) {
        audioSniperRef.current.playSignal(evaluatedSignal.type, evaluatedSignal.regime);
      }

      const currentSecInMin = (exchangeNow / 1000) % 60;
      const countdown = 60 - currentSecInMin;
      const { closingSide, bidImbalancePct } = computeClosingPressure(bookTickerRef.current);

      // Update header countdown + closing pressure directly in DOM (0 React renders)
      headerRef.current?.updateCountdown(countdown, closingSide);

      // Only trigger React signal state reconciliation when signal type/regime/warning/message changes
      // or at 200ms cadence while Radar drawer is visible
      const drawerVisible = isDrawerOpenRef.current;
      const nextSignalKey = `${evaluatedSignal.type}:${nextRegime}:${
        evaluatedSignal.isFakeoutRisk ? 1 : 0
      }:${evaluatedSignal.type === 'NEUTRAL' ? (nextCoach ? nextCoach.direction : '') : evaluatedSignal.message}`;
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
          microstructure: micro,
          workerActive: streamManagerRef.current?.isUsingWorker() ?? false,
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
        onToggleAudio={() => handleConfigChange({ audioAlerts: !(configRef.current.audioAlerts === true) })}
        audioAlerts={config.audioAlerts === true}
        workerActive={telemetry.workerActive ?? false}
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
            renderMode={config.renderMode || 'turbo'}
            showTradeRoyaleGhost={config.showTradeRoyaleGhost !== false}
            onToggleRenderMode={() => {
              const cur = configRef.current.renderMode || 'turbo';
              const nextMode = cur === 'turbo' ? 'stable' : cur === 'stable' ? 'smooth' : 'turbo';
              handleConfigChange({ renderMode: nextMode });
            }}
            onToggleGhostLine={() =>
              handleConfigChange({ showTradeRoyaleGhost: configRef.current.showTradeRoyaleGhost === false })
            }
            showLiquidity={hasLiquidityOverlay(config.symbol) && config.showLiquidity !== false}
            liquidityTfFilter={config.liquidityTfFilter || 'ALL'}
            onChangeLiquidityTfFilter={handleChangeLiquidityTfFilter}
            onToggleLiquidity={handleToggleLiquidity}
            onTriggerSweepDrill={handleTriggerSweepDrill}
          />
        </div>

        {isDrawerOpen && (
          <aside className="absolute inset-y-0 right-0 sm:static z-30 w-80 sm:w-96 h-full bg-[#080B11] border-l border-white/10 p-3 flex flex-col shadow-2xl shrink-0">
            <Suspense fallback={null}>
              <RightTelemetryPanel
                config={config}
                onChangeConfig={handleConfigChange}
                signalState={signalState}
                telemetry={telemetry}
                upstreamConnected={{ ...upstreamConnectedRef.current }}
                swissquoteProxyUrl={swissquoteProxyUrl}
                onChangeSwissquoteProxyUrl={handleChangeSwissquoteProxyUrl}
                onTriggerImpulse={handleTriggerImpulse}
                onTriggerSweepDrill={handleTriggerSweepDrill}
                onToggleSimulation={handleToggleSimulation}
                onResetSession={handleResetSession}
                onClose={handleCloseDrawer}
              />
            </Suspense>
          </aside>
        )}
      </main>
    </div>
  );
}
