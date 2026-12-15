import { useEffect, useRef, useImperativeHandle, forwardRef, memo, useState } from 'react';
import {
  createChart,
  ColorType,
  IChartApi,
  ISeriesApi,
  IPriceLine,
  ISeriesPrimitive,
  IPrimitivePaneView,
  IPrimitivePaneRenderer,
  SeriesAttachedParameter,
  LineStyle,
  Time,
  CandlestickSeries,
  HistogramSeries,
} from 'lightweight-charts';
import {
  ActiveSweep5m,
  ActiveTradeCoach,
  AlphaRegime,
  Candle,
  hasLiquidityOverlay,
  isGoldSymbol,
  LiquidityState,
  LiquidityTimeframe,
  MarketSymbol,
  RenderMode,
  UpstreamLeadSignal,
} from '../types/terminal';
import {
  computeCandlePolarity,
  computePreservedLogicalRange,
  formatCompactUsd,
  RollingMedian3,
  stepAdaptiveSmoothClose,
  stepStableLeadClose,
  stepTurboCandleClose,
} from '../utils/engine';
import { Crosshair, Flame, Layers, Target } from 'lucide-react';

export type ChartTimeframe = '1s' | '5s' | '15s' | '1m';

export interface AlphaHudSnapshot {
  multiBookScore?: number;
  ofiCks3s?: number;
  whaleCvd10s?: number;
  wallEaterDirection?: 'LONG' | 'SHORT' | 'NEUTRAL';
  basisZ30m?: number;
  upstreamLead?: UpstreamLeadSignal;
  alphaRegime?: AlphaRegime;
  activeTradeCoach?: ActiveTradeCoach | null;
  activeSweep5m?: ActiveSweep5m | null;
}

export interface ChartContainerRef {
  updateCurrentCandle: (candle: Candle) => void;
  pushLiveTick?: (timeMs: number, price: number, qty: number) => void;
  updateBookPressure?: (bidImbalancePct: number, bidPrice: number, askPrice: number) => void;
  updateMicrostructureHud?: (
    er: number,
    activePeers: number,
    totalPeers: number,
    isDivergence: boolean,
    preMove?: { direction: 'LONG' | 'SHORT' | 'NEUTRAL'; strength: number; reason: string },
    atr1m?: number
  ) => void;
  updateAlphaHud?: (snapshot: AlphaHudSnapshot) => void;
  updatePriceLines: (currentPrice: number, delayedPrice: number) => void;
  updateLiquidity: (liquidity: LiquidityState, showLiquidity?: boolean) => void;
  setAllCandles: (candles: Candle[], forceFit?: boolean) => void;
  fitContent: () => void;
  zoomLastCandles: (count: number) => void;
}

interface ChartContainerProps {
  symbol: MarketSymbol;
  candles: Candle[];
  lagSeconds: number;
  renderMode?: RenderMode;
  showTradeRoyaleGhost?: boolean;
  onToggleRenderMode?: () => void;
  onToggleGhostLine?: () => void;
  showLiquidity?: boolean;
  liquidityTfFilter?: 'ALL' | LiquidityTimeframe;
  onChangeLiquidityTfFilter?: (tf: 'ALL' | LiquidityTimeframe) => void;
  onToggleLiquidity?: () => void;
  onTriggerSweepDrill?: () => void;
}

// Pre-allocated mutable payload objects for zero-GC canvas updates
const mutableCandleUpdate = {
  time: 0 as unknown as Time,
  open: 0,
  high: 0,
  low: 0,
  close: 0,
  color: '#00E599',
  borderColor: '#00FFAD',
  wickColor: '#00E599',
};

const mutableVolumeUpdate = {
  time: 0 as unknown as Time,
  value: 0,
  color: 'rgba(0, 229, 153, 0.22)',
};

const mutablePendingTurboCandle: Candle = {
  time: 0,
  open: 0,
  high: 0,
  low: 0,
  close: 0,
  volume: 0,
};

export const ChartContainer = memo(
  forwardRef<ChartContainerRef, ChartContainerProps>(
    (
      {
        symbol,
        candles: initialCandles,
        lagSeconds,
        renderMode = 'turbo',
        showTradeRoyaleGhost = true,
        onToggleRenderMode,
        onToggleGhostLine,
        showLiquidity = true,
        liquidityTfFilter = 'ALL',
        onChangeLiquidityTfFilter,
        onToggleLiquidity,
        onTriggerSweepDrill,
      },
      ref
    ) => {
      const chartContainerRef = useRef<HTMLDivElement>(null);
      const liquidityCanvasRef = useRef<HTMLCanvasElement>(null);
      const chartRef = useRef<IChartApi | null>(null);
      const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
      const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
      const ghostPriceLineRef = useRef<IPriceLine | null>(null);
      const sweepEntryLineRef = useRef<IPriceLine | null>(null);
      const sweepStopLineRef = useRef<IPriceLine | null>(null);
      const sweepTpLineRef = useRef<IPriceLine | null>(null);
      const lastLiquidityHashRef = useRef<string>('');
      const containerSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
      const rafDrawIdRef = useRef<number | null>(null);

      const activeLiquidityRef = useRef<LiquidityState>({
        pools: [],
        nearestBsl: null,
        nearestSsl: null,
        activeSweep: null,
        approachingPool: null,
        atr1m: 0.9,
        bias: 'NEUTRAL',
        sweptCount: 0,
      });
      const showLiquidityRef = useRef<boolean>(showLiquidity);
      showLiquidityRef.current = showLiquidity;
      const showVolOverlayRef = useRef<boolean>(true);
      const tfFilterRef = useRef<'ALL' | LiquidityTimeframe>(liquidityTfFilter);
      const noWicksRef = useRef<boolean>(isGoldSymbol(symbol));
      const freeYScaleRef = useRef<boolean>(false);

      const [noWicks, setNoWicks] = useState<boolean>(() => isGoldSymbol(symbol));
      const [freeYScale, setFreeYScale] = useState<boolean>(false);
      const [chartTf, setChartTf] = useState<ChartTimeframe>('1m');
      const chartTfRef = useRef<ChartTimeframe>('1m');
      const liveTicksRef = useRef<{ t: number; p: number; q: number }[]>([]);
      const subCandlesRef = useRef<Candle[]>([]);
      const bookGaugeFillRef = useRef<HTMLDivElement>(null);
      const lastGaugeUpdateMsRef = useRef<number>(0);
      const turboFrameLockedRef = useRef<boolean>(false);
      const turboPendingCandleRef = useRef<Candle | null>(null);
      const turboFrameRafIdRef = useRef<number | null>(null);
      const [showVolOverlay, setShowVolOverlay] = useState<boolean>(true);
      const [tfFilter, setTfFilter] = useState<'ALL' | LiquidityTimeframe>(liquidityTfFilter);
      const [hudLiquidity, setHudLiquidity] = useState<LiquidityState>({
        pools: [],
        nearestBsl: null,
        nearestSsl: null,
        peakTrappedPool: null,
        activeSweep: null,
        approachingPool: null,
        atr1m: 0.9,
        bias: 'NEUTRAL',
        sweptCount: 0,
      });

      // Direct DOM refs for zero-overhead live OHLCV telemetry bar
      const ohlcOpenRef = useRef<HTMLSpanElement>(null);
      const ohlcHighRef = useRef<HTMLSpanElement>(null);
      const ohlcLowRef = useRef<HTMLSpanElement>(null);
      const ohlcCloseRef = useRef<HTMLSpanElement>(null);
      const ohlcBodyRef = useRef<HTMLSpanElement>(null);
      const ohlcRangeRef = useRef<HTMLSpanElement>(null);
      const ohlcVolRef = useRef<HTMLSpanElement>(null);
      const bookPressureRef = useRef<HTMLSpanElement>(null);
      const erBadgeRef = useRef<HTMLSpanElement>(null);
      const syncBadgeRef = useRef<HTMLSpanElement>(null);
      const preMoveBadgeRef = useRef<HTMLSpanElement>(null);
      const alphaHudRef = useRef<HTMLSpanElement>(null);
      const mbBadgeRef = useRef<HTMLSpanElement>(null);
      const whaleBadgeRef = useRef<HTMLSpanElement>(null);
      const basisBadgeRef = useRef<HTMLSpanElement>(null);
      const upstreamBadgeRef = useRef<HTMLSpanElement>(null);
      const coachPillRef = useRef<HTMLSpanElement>(null);
      const mobileCoachPillRef = useRef<HTMLDivElement>(null);
      const lastErTextRef = useRef<string>('');
      const lastSyncTextRef = useRef<string>('');
      const lastPreMoveTextRef = useRef<string>('');
      const lastAlphaTextRef = useRef<string>('');
      const lastMbTextRef = useRef<string>('');
      const lastWhaleTextRef = useRef<string>('');
      const lastBasisTextRef = useRef<string>('');
      const lastUpstreamTextRef = useRef<string>('');
      const lastCoachTextRef = useRef<string>('');
      const lastDirectTurboCommitMsRef = useRef<number>(0);
      const lastOhlcDomUpdateMsRef = useRef<number>(0);
      const atr1mRef = useRef<number>(1.0);
      const medianFilterRef = useRef<RollingMedian3>(new RollingMedian3());
      const renderModeRef = useRef<RenderMode>(renderMode);
      renderModeRef.current = renderMode;
      const showGhostRef = useRef<boolean>(showTradeRoyaleGhost);
      showGhostRef.current = showTradeRoyaleGhost;
      const lastBookHudUpdateMsRef = useRef<number>(0);
      const isInspectingCrosshairRef = useRef<boolean>(false);

      const allCandlesRef = useRef<Candle[] | null>(null);
      if (allCandlesRef.current === null) {
        allCandlesRef.current = initialCandles.map((c) => ({ ...c }));
      }
      const latestCandleRef = useRef<Candle | null>(
        allCandlesRef.current.length > 0
          ? allCandlesRef.current[allCandlesRef.current.length - 1]
          : null
      );
      const lastRenderedTimeRef = useRef<number>(0);
      const lastRenderedCloseRef = useRef<number>(-1);
      const lastRenderedHighRef = useRef<number>(-1);
      const lastRenderedLowRef = useRef<number>(-1);
      const lastVolumeSyncMsRef = useRef<number>(0);

      const hasFittedOnceRef = useRef<boolean>(false);
      const userInteractedRef = useRef<boolean>(false);
      const prevSeriesCandlesRef = useRef<Candle[]>([]);
      const jumpLiveBtnRef = useRef<HTMLButtonElement>(null);
      const lastGhostPriceRef = useRef<number>(0);
      const lastGhostVisibleRef = useRef<boolean | null>(null);
      const lastPriceUpdateTimeRef = useRef<number>(0);
      const lagSecondsRef = useRef<number>(lagSeconds);
      const candleCountRef = useRef<number>(allCandlesRef.current.length);
      const flushCandleDirectRef = useRef<((c: Candle) => void) | null>(null);
      const syncFullSeriesFnRef = useRef<((preserveViewport?: boolean) => void) | null>(null);
      const needsFullSeriesResyncRef = useRef<boolean>(false);
      const drawLiquidityCanvasRef = useRef<((immediate?: boolean) => void) | null>(null);
      const renderOverlayFnRef = useRef<(() => void) | null>(null);
      const primitiveRequestUpdateRef = useRef<(() => void) | null>(null);
      const hasClearedCanvasRef = useRef<boolean>(false);
      const symbolRef = useRef<MarketSymbol>(symbol);
      symbolRef.current = symbol;
      const smoothTargetCandleRef = useRef<Candle | null>(null);
      const smoothDisplayedCloseRef = useRef<number>(0);
      const smoothLastBullRef = useRef<boolean>(true);
      const smoothRafIdRef = useRef<number | null>(null);
      const smoothLastFrameMsRef = useRef<number>(0);

      const updateOhlcHudDom = (c: Candle | null) => {
        if (!c) return;
        const isBull = c.close >= c.open;
        const colorClass = isBull ? 'text-[#00E599]' : 'text-[#FF2A55]';
        if (ohlcOpenRef.current) ohlcOpenRef.current.textContent = c.open.toFixed(2);
        if (ohlcHighRef.current) ohlcHighRef.current.textContent = c.high.toFixed(2);
        if (ohlcLowRef.current) ohlcLowRef.current.textContent = c.low.toFixed(2);
        if (ohlcCloseRef.current) {
          ohlcCloseRef.current.textContent = c.close.toFixed(2);
          ohlcCloseRef.current.className = `font-bold tabular-nums ${colorClass}`;
        }
        if (ohlcBodyRef.current) {
          const bodyDiff = c.close - c.open;
          const sign = bodyDiff >= 0 ? '+' : '-';
          ohlcBodyRef.current.textContent = `${sign}$${Math.abs(bodyDiff).toFixed(2)}`;
          ohlcBodyRef.current.className = `font-bold tabular-nums ${colorClass}`;
        }
        if (ohlcRangeRef.current) {
          const range = Math.max(0, c.high - c.low);
          ohlcRangeRef.current.textContent = `$${range.toFixed(2)}`;
        }
        if (ohlcVolRef.current) {
          ohlcVolRef.current.textContent = `${c.volume.toFixed(2)}`;
        }
      };

      /**
       * Renders institutional Higher-Timeframe (1D, 1H, 15M, 5M) Gold Thermal Liquidity Heatmap,
       * Bookmap-style right-edge density profile, collision-free pool labels, and active Risk/Reward
       * Entry / SL / TP1 / TP2 execution zones on a synchronized 2D Canvas.
       */
      const renderLiquidityOverlayCanvas = () => {
        const canvas = liquidityCanvasRef.current;
        const container = chartContainerRef.current;
        const chart = chartRef.current;
        const series = seriesRef.current;
        if (!canvas || !container || !chart || !series) return;

        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const cssWidth = container.clientWidth || containerSizeRef.current.width;
        const cssHeight = container.clientHeight || containerSizeRef.current.height;
        if (cssWidth <= 0 || cssHeight <= 0) return;

        const liq = activeLiquidityRef.current;
        const hasVisibleOverlay = showLiquidityRef.current && liq.pools.length > 0;
        if (!hasVisibleOverlay) {
          if (!hasClearedCanvasRef.current) {
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.setTransform(1, 0, 0, 1, 0, 0);
              ctx.clearRect(0, 0, canvas.width, canvas.height);
            }
            hasClearedCanvasRef.current = true;
          }
          return;
        }
        hasClearedCanvasRef.current = false;

        const targetW = Math.floor(cssWidth * dpr);
        const targetH = Math.floor(cssHeight * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssWidth, cssHeight);

        const priceScaleWidth = chart.priceScale('right').width() || 66;
        const plotRight = Math.max(60, cssWidth - priceScaleWidth);
        const isCompactMobile = cssWidth < 520;
        const filterTf = tfFilterRef.current;
        const volTrapActive = isGoldSymbol(symbolRef.current) && showVolOverlayRef.current;

        const filteredPools = liq.pools.filter(
          (p) => filterTf === 'ALL' || p.timeframe === filterTf
        );

        const nearestBslId = liq.nearestBsl?.id;
        const nearestSslId = liq.nearestSsl?.id;
        const approachingId = liq.approachingPool?.pool.id;
        const peakTrappedId = liq.peakTrappedPool?.id;

        // Sort so Imminent/Nearest + Whale-Trapped + Extreme Heat + Higher Timeframe pools get top priority
        const prioritizedPools = [...filteredPools].sort((a, b) => {
          const aPri =
            (a.id === approachingId ? 5 : 0) +
            (volTrapActive && a.id === peakTrappedId ? 3 : 0) +
            (a.id === nearestBslId || a.id === nearestSslId ? 2 : 0);
          const bPri =
            (b.id === approachingId ? 5 : 0) +
            (volTrapActive && b.id === peakTrappedId ? 3 : 0) +
            (b.id === nearestBslId || b.id === nearestSslId ? 2 : 0);
          if (aPri !== bPri) return bPri - aPri;
          if (volTrapActive) {
            const aInt = a.trappedIntensity ?? a.heatScore;
            const bInt = b.trappedIntensity ?? b.heatScore;
            if (aInt !== bInt) return bInt - aInt;
          }
          if (a.heatScore !== b.heatScore) return b.heatScore - a.heatScore;
          return b.strength - a.strength;
        });

        const occupiedRayY: number[] = [];
        const occupiedLabelY: number[] = [];
        const minRayGap = 11;
        const minLabelGap = isCompactMobile ? 21 : 20;
        const topSafeY = isCompactMobile
          ? liq.approachingPool || liq.activeSweep
            ? 84
            : 46
          : 74;

        ctx.font = `700 ${isCompactMobile ? 9.5 : 10}px "JetBrains Mono", monospace`;
        ctx.textBaseline = 'middle';

        for (const pool of prioritizedPools) {
          const rawY = series.priceToCoordinate(pool.price);
          if (rawY === null || rawY < topSafeY || rawY > cssHeight - 34) continue;
          const y = Math.round(rawY) + 0.5;

          // Skip only if a higher-priority ray sits on almost the exact same pixel row
          if (occupiedRayY.some((prevY) => Math.abs(prevY - y) < minRayGap)) {
            continue;
          }
          occupiedRayY.push(y);

          const isNearest = pool.id === nearestBslId || pool.id === nearestSslId;
          const isApproaching = pool.id === approachingId;
          const isHtfMajor = pool.timeframe === '1D' || pool.timeframe === '1H';
          const isEqualPool = pool.kind === 'EQUAL';
          const heatScore = pool.heatScore || 70;
          const isExtreme = heatScore >= 85;
          const heatNorm = Math.max(0.22, Math.min(1, (heatScore - 35) / 65));

          // XAUUSD Volume-Weighted Trapped-Participant intensity metrics
          const volWeight = volTrapActive ? Math.max(0.16, Math.min(1, pool.volumeWeight ?? heatNorm)) : heatNorm;
          const trapRatio = volTrapActive ? Math.max(0.22, Math.min(0.96, pool.trappedRatio ?? 0.58)) : 0;
          const isWhaleTrap = volTrapActive && Boolean(pool.whaleTrapped);
          const isTrappedLongs = (pool.trappedSide ?? (pool.side === 'BSL' ? 'LONGS' : 'SHORTS')) === 'LONGS';
          const isPeakTrap = volTrapActive && pool.id === peakTrappedId;

          const rawX = chart.timeScale().timeToCoordinate(pool.time as Time);
          const numRawX = rawX !== null ? Number(rawX) : null;
          // If the user panned left into history so this pool's origin is in the future (off-screen right), skip drawing backwards
          if (numRawX !== null && numRawX > plotRight - 4) {
            continue;
          }
          const wickVisibleOnScreen = numRawX !== null && numRawX >= 4 && numRawX <= plotRight - 6;
          const xStart = wickVisibleOnScreen ? Math.round(numRawX) : 0;

          // 0. Multi-Tier Volume-Weighted Thermal Liquidity Band behind the ray
          const bandHalfH = volTrapActive
            ? Math.round((isWhaleTrap ? 6.5 : 3.5) + volWeight * (isApproaching || isPeakTrap ? 8.5 : 6.5))
            : Math.round((isExtreme ? 7 : 4) + heatNorm * (isApproaching ? 7.5 : 5.5));

          if (plotRight > xStart + 10) {
            ctx.save();
            const hGrad = ctx.createLinearGradient(xStart, y, plotRight, y);
            const boost = isApproaching ? 0.08 : isPeakTrap ? 0.05 : 0;
            if (volTrapActive && isWhaleTrap) {
              if (isTrappedLongs) {
                // BSL Trapped Longs: crimson-rose absorption pocket -> molten amber -> solar gold
                hGrad.addColorStop(0, `rgba(244, 63, 94, ${(0.06 + volWeight * 0.11 + boost).toFixed(3)})`);
                hGrad.addColorStop(0.55, `rgba(249, 115, 22, ${(0.11 + volWeight * 0.14 + boost).toFixed(3)})`);
                hGrad.addColorStop(1, `rgba(251, 113, 133, ${(0.18 + volWeight * 0.18 + boost).toFixed(3)})`);
              } else {
                // SSL Trapped Shorts: emerald-cyan absorption pocket -> luminous gold -> bright mint
                hGrad.addColorStop(0, `rgba(16, 185, 129, ${(0.06 + volWeight * 0.1 + boost).toFixed(3)})`);
                hGrad.addColorStop(0.55, `rgba(250, 204, 21, ${(0.1 + volWeight * 0.12 + boost).toFixed(3)})`);
                hGrad.addColorStop(1, `rgba(0, 229, 153, ${(0.17 + volWeight * 0.17 + boost).toFixed(3)})`);
              }
            } else if (isExtreme) {
              // Molten orange-gold -> bright solar yellow core for 85%+ magnetic pools
              hGrad.addColorStop(0, `rgba(249, 115, 22, ${(0.06 + heatNorm * 0.09 + boost).toFixed(3)})`);
              hGrad.addColorStop(0.55, `rgba(250, 204, 21, ${(0.12 + heatNorm * 0.14 + boost).toFixed(3)})`);
              hGrad.addColorStop(1, `rgba(254, 249, 195, ${(0.18 + heatNorm * 0.18 + boost).toFixed(3)})`);
            } else {
              const alphaScale = volTrapActive ? volWeight : heatNorm;
              hGrad.addColorStop(0, `rgba(245, 158, 11, ${(0.03 + alphaScale * 0.06 + boost).toFixed(3)})`);
              hGrad.addColorStop(0.6, `rgba(250, 204, 21, ${(0.07 + alphaScale * 0.1 + boost).toFixed(3)})`);
              hGrad.addColorStop(1, `rgba(254, 240, 138, ${(0.11 + alphaScale * 0.14 + boost).toFixed(3)})`);
            }
            ctx.fillStyle = hGrad;
            ctx.fillRect(xStart, y - bandHalfH, plotRight - xStart, bandHalfH * 2);

            // Right-Edge Liquidity Density / Volume-Weighted Trapped Profile Histogram
            if (volTrapActive) {
              const maxProfileW = isCompactMobile ? 22 : 44;
              const totalBarW = Math.max(8, Math.round(8 + volWeight * (maxProfileW - 8)));
              const trappedBarW = Math.max(4, Math.round(totalBarW * trapRatio));
              const barHalfH = Math.max(3.5, Math.min(10, bandHalfH - 1.5));

              // Outer gold bar: total zone volume concentration
              ctx.fillStyle = isWhaleTrap
                ? 'rgba(250, 204, 21, 0.42)'
                : 'rgba(250, 204, 21, 0.28)';
              ctx.fillRect(plotRight - totalBarW, y - barHalfH, totalBarW, barHalfH * 2);

              // Inner high-contrast core: trapped breakout/breakdown volume (rose = trapped longs, emerald = trapped shorts)
              const innerHalfH = Math.max(2.5, barHalfH - 1.5);
              ctx.fillStyle = isTrappedLongs
                ? isWhaleTrap
                  ? 'rgba(244, 63, 94, 0.86)'
                  : 'rgba(251, 113, 133, 0.56)'
                : isWhaleTrap
                ? 'rgba(0, 229, 153, 0.82)'
                : 'rgba(52, 211, 153, 0.52)';
              ctx.fillRect(plotRight - trappedBarW, y - innerHalfH, trappedBarW, innerHalfH * 2);

              // Crisp leading cap on outer bar for immediate Bookmap depth comparison
              ctx.fillStyle = isWhaleTrap ? '#FEF08A' : 'rgba(250, 204, 21, 0.85)';
              ctx.fillRect(plotRight - totalBarW, y - barHalfH, 1.5, barHalfH * 2);
            } else {
              const profileW = Math.round(6 + heatNorm * (isCompactMobile ? 10 : 18));
              ctx.fillStyle = isExtreme
                ? 'rgba(251, 146, 60, 0.58)'
                : 'rgba(250, 204, 21, 0.36)';
              ctx.fillRect(
                plotRight - profileW,
                y - Math.max(3, bandHalfH - 2),
                profileW,
                Math.max(6, (bandHalfH - 2) * 2)
              );
            }
            ctx.restore();
          }

          // 1. Crisp Horizontal Liquidity Ray from exact candle wick (xStart, y) to plotRight
          ctx.save();
          ctx.strokeStyle = isApproaching
            ? '#FEF08A'
            : isWhaleTrap
            ? isTrappedLongs
              ? '#FB7185'
              : '#34D399'
            : isExtreme || isNearest || isEqualPool
            ? '#FACC15'
            : isHtfMajor
            ? 'rgba(250, 204, 21, 0.86)'
            : 'rgba(250, 204, 21, 0.68)';
          ctx.lineWidth = isApproaching
            ? 2.1
            : isWhaleTrap || isExtreme || isNearest || isEqualPool
            ? 1.65
            : 1.2;
          if (!wickVisibleOnScreen) {
            ctx.setLineDash([6, 4]);
          } else if (pool.timeframe === '5M' && !isNearest && !isEqualPool && !isWhaleTrap) {
            ctx.setLineDash([3, 4]);
          } else if (pool.timeframe === '15M' && !isNearest && !isEqualPool && !isWhaleTrap) {
            ctx.setLineDash([6, 4]);
          } else {
            ctx.setLineDash([]);
          }
          ctx.beginPath();
          ctx.moveTo(xStart, y);
          ctx.lineTo(plotRight, y);
          ctx.stroke();
          ctx.restore();

          // 2. Origin pivot dot & Volume-Weighted Trapped Absorption Halo directly on visible wick
          if (wickVisibleOnScreen) {
            ctx.save();
            if (volTrapActive) {
              const haloRadius = Math.round(5 + volWeight * (isWhaleTrap ? 10 : 6));
              ctx.fillStyle = isTrappedLongs
                ? `rgba(244, 63, 94, ${(isWhaleTrap ? 0.24 : 0.14).toFixed(2)})`
                : `rgba(0, 229, 153, ${(isWhaleTrap ? 0.22 : 0.13).toFixed(2)})`;
              ctx.beginPath();
              ctx.arc(xStart, y, haloRadius, 0, Math.PI * 2);
              ctx.fill();

              if (isWhaleTrap) {
                ctx.strokeStyle = isTrappedLongs
                  ? 'rgba(251, 113, 133, 0.72)'
                  : 'rgba(52, 211, 153, 0.72)';
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.arc(xStart, y, haloRadius, 0, Math.PI * 2);
                ctx.stroke();
              }
            }

            ctx.fillStyle = isExtreme || isApproaching ? '#FEF08A' : '#FACC15';
            ctx.shadowColor = isWhaleTrap
              ? isTrappedLongs
                ? 'rgba(244, 63, 94, 0.9)'
                : 'rgba(0, 229, 153, 0.9)'
              : isExtreme
              ? 'rgba(249, 115, 22, 0.9)'
              : 'rgba(250, 204, 21, 0.8)';
            ctx.shadowBlur = isApproaching || isExtreme || isWhaleTrap ? 8 : 4;
            ctx.beginPath();
            ctx.arc(xStart, y, isNearest || isEqualPool || isWhaleTrap ? 3.3 : 2.5, 0, Math.PI * 2);
            ctx.fill();

            if (pool.secondTime) {
              const rawX2 = chart.timeScale().timeToCoordinate(pool.secondTime as Time);
              if (rawX2 !== null) {
                const numX2 = Number(rawX2);
                if (numX2 >= 4 && numX2 <= plotRight - 6) {
                  ctx.beginPath();
                  ctx.arc(Math.round(numX2), y, 3.1, 0, Math.PI * 2);
                  ctx.fill();
                }
              }
            }
            ctx.restore();
          }

          // 3. Collision-free compact label tag (positioned left of right-edge volume-trapped histogram)
          let labelY = y;
          const hasLabelCollision = (candidateY: number) =>
            occupiedLabelY.some((prev) => Math.abs(prev - candidateY) < minLabelGap);

          if (hasLabelCollision(labelY)) {
            const offsets = [-minLabelGap, minLabelGap, -minLabelGap * 1.6, minLabelGap * 1.6];
            let placed = false;
            for (const off of offsets) {
              const tryY = y + off;
              if (tryY >= topSafeY + 2 && tryY <= cssHeight - 36 && !hasLabelCollision(tryY)) {
                labelY = tryY;
                placed = true;
                break;
              }
            }
            if (!placed) {
              continue; // Skip only label if viewport is ultra-cramped; ray & thermal band still drawn
            }
          }
          occupiedLabelY.push(labelY);

          const cleanDetail = pool.label.replace(`[${pool.timeframe}] ${pool.side} · `, '');
          const eqPrefix = isEqualPool ? '$$$ ' : '';
          const rndSuffix = !isCompactMobile && pool.isRoundLevel ? ' · RND' : '';
          const hasVolMult = volTrapActive && pool.volumeMultiple !== undefined;
          const volSuffix = hasVolMult
            ? ` · ${pool.volumeMultiple!.toFixed(1)}x${
                !isCompactMobile && isWhaleTrap ? (isTrappedLongs ? ' · TRAP L' : ' · TRAP S') : ''
              }`
            : ` · ${heatScore}%`;

          const pillText = isCompactMobile
            ? `${eqPrefix}${pool.timeframe} ${cleanDetail}${volSuffix}`
            : `${eqPrefix}[${pool.timeframe}] ${pool.side} · ${cleanDetail}${rndSuffix}${volSuffix}`;

          ctx.font = `700 ${isCompactMobile ? 9 : 10}px "JetBrains Mono", monospace`;
          const textW = ctx.measureText(pillText).width;
          const padLeft = volTrapActive && isWhaleTrap ? (isCompactMobile ? 7.5 : 9) : isCompactMobile ? 5 : 6.5;
          const padRight = isCompactMobile ? 5 : 6.5;
          const pillW = textW + padLeft + padRight;
          const pillH = isCompactMobile ? 15 : 17;
          const pillRightGap = volTrapActive ? (isCompactMobile ? 27 : 52) : isCompactMobile ? 14 : 26;
          const pillX = Math.max(12, plotRight - pillW - pillRightGap);
          const pillY = labelY - pillH / 2;

          // Subtle leader tick if label was nudged vertically away from its ray
          if (Math.abs(labelY - y) > 2) {
            ctx.save();
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.5)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(pillX + pillW + 2, y);
            ctx.lineTo(pillX + pillW + 2, labelY);
            ctx.stroke();
            ctx.restore();
          }

          ctx.save();
          ctx.fillStyle = isApproaching
            ? 'rgba(28, 20, 6, 0.96)'
            : isWhaleTrap
            ? isTrappedLongs
              ? 'rgba(24, 9, 16, 0.94)'
              : 'rgba(6, 22, 18, 0.94)'
            : isExtreme || isNearest
            ? 'rgba(10, 14, 23, 0.94)'
            : 'rgba(8, 11, 18, 0.86)';
          ctx.strokeStyle = isApproaching
            ? '#FEF08A'
            : isWhaleTrap
            ? isTrappedLongs
              ? '#FB7185'
              : '#34D399'
            : isExtreme
            ? '#F59E0B'
            : isNearest || isEqualPool
            ? '#FACC15'
            : 'rgba(250, 204, 21, 0.45)';
          ctx.lineWidth = isApproaching || isExtreme || isWhaleTrap ? 1.3 : 1;

          ctx.beginPath();
          ctx.roundRect(pillX, pillY, pillW, pillH, 3);
          ctx.fill();
          ctx.stroke();

          if (volTrapActive && isWhaleTrap) {
            ctx.fillStyle = isTrappedLongs ? '#F43F5E' : '#00E599';
            ctx.beginPath();
            ctx.roundRect(pillX + 1.5, pillY + 2, 2.5, pillH - 4, 1);
            ctx.fill();
          }

          ctx.fillStyle = isApproaching || isExtreme || isWhaleTrap ? '#FEF08A' : '#FACC15';
          ctx.fillText(pillText, pillX + padLeft, labelY + 0.5);
          ctx.restore();

          // 4. Synchronized right-axis yellow price tag inside the Y-axis column
          if (priceScaleWidth >= 48) {
            const axisText = pool.price.toFixed(2);
            const tagH = 16;
            const tagW = Math.max(46, priceScaleWidth - 4);
            const tagX = plotRight + 2;
            const tagY = y - tagH / 2;

            ctx.save();
            ctx.fillStyle = isApproaching || isExtreme ? '#FEF08A' : isNearest ? '#FACC15' : 'rgba(250, 204, 21, 0.85)';
            ctx.beginPath();
            ctx.roundRect(tagX, tagY, tagW, tagH, 2);
            ctx.fill();

            ctx.font = `800 ${isCompactMobile ? 9 : 10}px "JetBrains Mono", monospace`;
            ctx.fillStyle = '#06080D';
            ctx.fillText(axisText, tagX + 4, y + 0.5);
            ctx.restore();
          }
        }

        // 5. TradingView-Style Active Sweep Risk/Reward Execution Overlay (Entry Zone + SL + TP1 + TP2)
        if (liq.activeSweep) {
          const sw = liq.activeSweep;
          const entryY = series.priceToCoordinate(sw.entryPrice);
          const sweptY = series.priceToCoordinate(sw.sweptPrice);
          const slY = series.priceToCoordinate(sw.stopLoss);
          const tp1Y = series.priceToCoordinate(sw.takeProfit1);
          const tp2Y = series.priceToCoordinate(sw.takeProfit2);
          const isLong = sw.direction === 'LONG';
          const lastBarTime = latestCandleRef.current?.time;
          const rawLastX =
            lastBarTime !== undefined
              ? chart.timeScale().timeToCoordinate(lastBarTime as Time)
              : null;
          const numLastX = rawLastX !== null ? Number(rawLastX) : null;
          // Hide active execution box cleanly if user panned far back into historical bars
          const showExecBox = numLastX === null || numLastX <= plotRight + 40;
          const anchorX =
            numLastX !== null
              ? Math.round(numLastX) - (isCompactMobile ? 28 : 44)
              : Math.floor(plotRight * (isCompactMobile ? 0.52 : 0.72));
          const maxBoxW = isCompactMobile ? 150 : 230;
          const minBoxW = isCompactMobile ? 105 : 155;
          const zoneX = Math.max(
            Math.max(16, plotRight - maxBoxW),
            Math.min(plotRight - minBoxW, anchorX)
          );
          const zoneW = Math.max(40, plotRight - zoneX);

          const anchorEntryY = showExecBox ? (entryY ?? sweptY) : null;

          if (anchorEntryY !== null) {
            // Risk Box (Entry -> Stop Loss)
            if (slY !== null) {
              const riskTop = Math.min(anchorEntryY, slY);
              const riskH = Math.max(3, Math.abs(slY - anchorEntryY));
              ctx.save();
              ctx.fillStyle = 'rgba(244, 63, 94, 0.14)';
              ctx.fillRect(zoneX, riskTop, zoneW, riskH);
              ctx.strokeStyle = 'rgba(244, 63, 94, 0.55)';
              ctx.lineWidth = 1;
              ctx.strokeRect(zoneX + 0.5, riskTop + 0.5, zoneW - 1, riskH - 1);
              ctx.restore();
            }

            // Reward Box (Entry -> TP2)
            if (tp2Y !== null) {
              const rewTop = Math.min(anchorEntryY, tp2Y);
              const rewH = Math.max(3, Math.abs(tp2Y - anchorEntryY));
              ctx.save();
              ctx.fillStyle = 'rgba(0, 229, 153, 0.11)';
              ctx.fillRect(zoneX, rewTop, zoneW, rewH);
              ctx.strokeStyle = 'rgba(0, 229, 153, 0.45)';
              ctx.lineWidth = 1;
              ctx.strokeRect(zoneX + 0.5, rewTop + 0.5, zoneW - 1, rewH - 1);
              ctx.restore();
            }

            // TP1 Conservative Milestone Line
            if (tp1Y !== null && tp2Y !== null && Math.abs(tp1Y - tp2Y) > 14) {
              ctx.save();
              ctx.strokeStyle = 'rgba(52, 211, 153, 0.8)';
              ctx.lineWidth = 1.1;
              ctx.setLineDash([4, 4]);
              ctx.beginPath();
              ctx.moveTo(zoneX, Math.round(tp1Y) + 0.5);
              ctx.lineTo(plotRight, Math.round(tp1Y) + 0.5);
              ctx.stroke();

              ctx.font = `700 9.5px "JetBrains Mono", monospace`;
              ctx.fillStyle = '#34D399';
              ctx.fillText(`TP1 $${sw.takeProfit1.toFixed(2)}`, zoneX + 6, Math.round(tp1Y) - 7);
              ctx.restore();
            }

            // Crisp Execution Labels at Left Edge of Risk/Reward Box
            ctx.save();
            ctx.font = `800 9.5px "JetBrains Mono", monospace`;
            const drawZoneTag = (label: string, tagY: number, bg: string, fg: string) => {
              const w = ctx.measureText(label).width + 10;
              const h = 15;
              const clampedY = Math.max(44, Math.min(cssHeight - 36, tagY));
              ctx.fillStyle = bg;
              ctx.beginPath();
              ctx.roundRect(zoneX + 4, clampedY - h / 2, w, h, 3);
              ctx.fill();
              ctx.fillStyle = fg;
              ctx.fillText(label, zoneX + 9, clampedY + 0.5);
            };

            drawZoneTag(
              `${sw.grade} ${sw.direction} $${sw.entryPrice.toFixed(2)}`,
              anchorEntryY,
              isLong ? '#00E599' : '#FF2A55',
              isLong ? '#06080D' : '#FFFFFF'
            );
            if (slY !== null && Math.abs(slY - anchorEntryY) >= 16) {
              drawZoneTag(`SL $${sw.stopLoss.toFixed(2)}`, slY, '#F43F5E', '#FFFFFF');
            }
            if (tp2Y !== null && Math.abs(tp2Y - anchorEntryY) >= 18) {
              // Place TP2 badge cleanly inside the reward box with breathing room below/above the pool pill
              const innerTp2Y = isLong ? tp2Y + 19 : tp2Y - 19;
              drawZoneTag(
                `TP2 $${sw.takeProfit2.toFixed(2)} (1:${sw.riskReward.toFixed(1)})`,
                innerTp2Y,
                '#FACC15',
                '#06080D'
              );
            }
            ctx.restore();
          }
        }

        ctx.restore();
      };

      renderOverlayFnRef.current = renderLiquidityOverlayCanvas;

      const scheduleLiquidityCanvasDraw = (immediate: boolean = false) => {
        if (!showLiquidityRef.current) {
          if (!hasClearedCanvasRef.current) {
            renderLiquidityOverlayCanvas();
          }
          return;
        }
        if (immediate) {
          if (rafDrawIdRef.current !== null && typeof window !== 'undefined') {
            window.cancelAnimationFrame(rafDrawIdRef.current);
            rafDrawIdRef.current = null;
          }
          renderLiquidityOverlayCanvas();
          primitiveRequestUpdateRef.current?.();
          return;
        }
        // Trigger Lightweight Charts' native paint frame so primitive draw() executes after timeScale+priceScale update
        if (primitiveRequestUpdateRef.current) {
          primitiveRequestUpdateRef.current();
          return;
        }
        if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
          renderLiquidityOverlayCanvas();
          return;
        }
        if (rafDrawIdRef.current !== null) return;
        rafDrawIdRef.current = window.requestAnimationFrame(() => {
          rafDrawIdRef.current = null;
          renderLiquidityOverlayCanvas();
        });
      };

      drawLiquidityCanvasRef.current = scheduleLiquidityCanvasDraw;

      const getTfSec = (tf: ChartTimeframe): number =>
        tf === '1s' ? 1 : tf === '5s' ? 5 : tf === '15s' ? 15 : 60;

      const buildSubCandlesForTf = (tf: ChartTimeframe): Candle[] => {
        const tfSec = getTfSec(tf);
        const tfMs = tfSec * 1000;
        const ticks = liveTicksRef.current;
        const liveBars: Candle[] = [];
        for (let i = 0; i < ticks.length; i++) {
          const tk = ticks[i];
          const bucket = Math.floor(tk.t / tfMs) * tfSec;
          const last = liveBars.length > 0 ? liveBars[liveBars.length - 1] : null;
          if (!last || bucket > last.time) {
            const open = last ? last.close : tk.p;
            liveBars.push({
              time: bucket,
              open,
              high: open > tk.p ? open : tk.p,
              low: open < tk.p ? open : tk.p,
              close: tk.p,
              volume: tk.q,
            });
          } else if (bucket === last.time) {
            last.close = tk.p;
            if (tk.p > last.high) last.high = tk.p;
            if (tk.p < last.low) last.low = tk.p;
            last.volume += tk.q;
          }
        }

        // Pre-seed from recent 1M candles whenever live ticks have < 40 sub-bars so 1S/5S/15S is never empty
        const oneMinCandles = allCandlesRef.current || [];
        if (liveBars.length < 40 && oneMinCandles.length > 0) {
          const seedBars: Candle[] = [];
          const subCount = Math.max(1, Math.round(60 / tfSec));
          const cutoffTime =
            liveBars.length > 0
              ? liveBars[0].time
              : Math.floor(Date.now() / tfMs) * tfSec + tfSec;
          const lookbackMins = tfSec === 1 ? 2 : tfSec === 5 ? 5 : 10;
          const recent1m = oneMinCandles.slice(-lookbackMins);
          const round2 = (v: number) => Math.round(v * 100) / 100;

          for (let ci = 0; ci < recent1m.length; ci++) {
            const c = recent1m[ci];
            if (c.time >= cutoffTime) break;
            const prevSeed = seedBars.length > 0 ? seedBars[seedBars.length - 1] : null;
            let barOpen = prevSeed ? prevSeed.close : c.open;
            const bodySpan = c.close - barOpen;
            const activeSubCount = Math.max(
              1,
              Math.min(subCount, Math.floor((cutoffTime - c.time) / tfSec))
            );
            const volPerSub = c.volume / activeSubCount;
            const bullBar = c.close >= barOpen;
            const peak1 = bullBar ? c.low : c.high;
            const peak2 = bullBar ? c.high : c.low;

            for (let k = 0; k < activeSubCount; k++) {
              const bucketTime = c.time + k * tfSec;
              if (bucketTime >= cutoffTime) break;
              const frac = (k + 1) / activeSubCount;
              let subClose: number;
              if (k === activeSubCount - 1) {
                subClose = c.close;
              } else if (!noWicksRef.current && activeSubCount >= 4) {
                // Smooth realistic path visiting bar extremes before ending at c.close
                const pathFrac =
                  frac < 0.3
                    ? ((peak1 - barOpen) * (frac / 0.3))
                    : frac < 0.72
                    ? ((peak1 - barOpen) + (peak2 - peak1) * ((frac - 0.3) / 0.42))
                    : ((peak2 - barOpen) + (c.close - peak2) * ((frac - 0.72) / 0.28));
                subClose = round2(barOpen + pathFrac);
              } else {
                subClose = round2(barOpen + bodySpan * frac);
              }
              const subOpen = seedBars.length > 0 ? seedBars[seedBars.length - 1].close : barOpen;
              seedBars.push({
                time: bucketTime,
                open: subOpen,
                high: subOpen > subClose ? subOpen : subClose,
                low: subOpen < subClose ? subOpen : subClose,
                close: subClose,
                volume: volPerSub,
              });
              barOpen = subOpen;
            }
          }

          if (seedBars.length > 0) {
            if (liveBars.length > 0) {
              liveBars[0].open = seedBars[seedBars.length - 1].close;
              if (liveBars[0].open > liveBars[0].high) liveBars[0].high = liveBars[0].open;
              if (liveBars[0].open < liveBars[0].low) liveBars[0].low = liveBars[0].open;
            }
            return [...seedBars, ...liveBars].slice(-240);
          }
        }

        if (liveBars.length === 0 && latestCandleRef.current) {
          const seedPrice = latestCandleRef.current.close;
          const nowBucket = Math.floor(Date.now() / tfMs) * tfSec;
          liveBars.push({
            time: nowBucket,
            open: seedPrice,
            high: seedPrice,
            low: seedPrice,
            close: seedPrice,
            volume: 0,
          });
        }
        return liveBars.slice(-240);
      };

      const syncFullSeriesToChart = (preserveViewport: boolean = true) => {
        if (!seriesRef.current) return;
        const rawCandles =
          chartTfRef.current === '1m' ? allCandlesRef.current || [] : subCandlesRef.current || [];
        if (rawCandles.length === 0) return;

        // Capture user's exact zoom width & pan position before setData so background backfills
        // or mode toggles NEVER jump or lock the chart back to one spot
        const prevRange =
          preserveViewport && hasFittedOnceRef.current && chartRef.current
            ? chartRef.current.timeScale().getVisibleLogicalRange()
            : null;
        const preservedRange = prevRange
          ? computePreservedLogicalRange(prevRange, prevSeriesCandlesRef.current, rawCandles)
          : null;

        const bodyOnly = noWicksRef.current;
        seriesRef.current.applyOptions({
          wickVisible: !bodyOnly,
        });

        let prevClose = rawCandles[0].open;
        const formatted = rawCandles.map((c, idx) => {
          const openVal = bodyOnly && idx > 0 ? prevClose : c.open;
          const closeVal = c.close;
          prevClose = closeVal;
          const highVal = bodyOnly ? Math.max(openVal, closeVal) : c.high;
          const lowVal = bodyOnly ? Math.min(openVal, closeVal) : c.low;
          const isBull = closeVal >= openVal;
          const fillColor = isBull ? '#00E599' : '#FF2A55';
          const borderColor = isBull ? '#00FFAD' : '#FF3B65';
          return {
            time: c.time as Time,
            open: openVal,
            high: highVal,
            low: lowVal,
            close: closeVal,
            color: fillColor,
            borderColor,
            wickColor: bodyOnly ? 'transparent' : fillColor,
          };
        });

        seriesRef.current.setData(formatted);
        prevSeriesCandlesRef.current = rawCandles.map((c) => ({ ...c }));

        if (volumeSeriesRef.current) {
          const volFormatted = rawCandles.map((c) => ({
            time: c.time as Time,
            value: c.volume,
            color: c.close >= c.open ? 'rgba(0, 229, 153, 0.22)' : 'rgba(255, 42, 85, 0.22)',
          }));
          volumeSeriesRef.current.setData(volFormatted);
        }

        if (preservedRange && chartRef.current) {
          try {
            chartRef.current.timeScale().setVisibleLogicalRange(preservedRange);
          } catch {}
        }

        const last = rawCandles[rawCandles.length - 1];
        const lastFormatted = formatted[formatted.length - 1];
        const isGold = isGoldSymbol(symbolRef.current);
        const sameLiveBar =
          last.time === lastRenderedTimeRef.current &&
          smoothDisplayedCloseRef.current > 0 &&
          Math.abs(last.close - smoothDisplayedCloseRef.current) < (isGold ? 2.0 : 120);

        lastRenderedTimeRef.current = last.time;
        lastRenderedCloseRef.current = sameLiveBar ? smoothDisplayedCloseRef.current : last.close;
        lastRenderedHighRef.current = lastFormatted.high;
        lastRenderedLowRef.current = lastFormatted.low;
        smoothTargetCandleRef.current = {
          ...last,
          open: lastFormatted.open,
        };
        if (!sameLiveBar) {
          smoothDisplayedCloseRef.current = last.close;
          smoothLastBullRef.current = last.close >= lastFormatted.open;
        }
        if (smoothRafIdRef.current !== null && typeof window !== 'undefined') {
          window.cancelAnimationFrame(smoothRafIdRef.current);
          smoothRafIdRef.current = null;
        }
        if (turboFrameRafIdRef.current !== null && typeof window !== 'undefined') {
          window.cancelAnimationFrame(turboFrameRafIdRef.current);
          turboFrameRafIdRef.current = null;
        }
        turboFrameLockedRef.current = false;
        turboPendingCandleRef.current = null;
        if (!isInspectingCrosshairRef.current) {
          updateOhlcHudDom(last);
        }
        needsFullSeriesResyncRef.current = false;
        drawLiquidityCanvasRef.current?.();
      };
      syncFullSeriesFnRef.current = syncFullSeriesToChart;

      const handleSelectChartTf = (nextTf: ChartTimeframe) => {
        if (chartTfRef.current === nextTf) return;
        chartTfRef.current = nextTf;
        setChartTf(nextTf);
        chartRef.current?.timeScale().applyOptions({
          secondsVisible: nextTf !== '1m',
        });
        if (nextTf === '1m') {
          syncFullSeriesToChart(false);
          const total = (allCandlesRef.current || []).length;
          if (chartRef.current && total > 0) {
            if (total > 65) {
              chartRef.current.timeScale().setVisibleLogicalRange({
                from: Math.max(0, total - 60),
                to: total + 3,
              });
            } else {
              chartRef.current.timeScale().fitContent();
            }
          }
        } else {
          const bars = buildSubCandlesForTf(nextTf);
          subCandlesRef.current = bars;
          syncFullSeriesToChart(false);
          if (chartRef.current && bars.length > 0) {
            chartRef.current.timeScale().setVisibleLogicalRange({
              from: Math.max(0, bars.length - 45),
              to: bars.length + 3,
            });
          }
        }
      };

      const handleToggleNoWicks = () => {
        const next = !noWicksRef.current;
        noWicksRef.current = next;
        setNoWicks(next);
        seriesRef.current?.applyOptions({ wickVisible: !next });
        syncFullSeriesToChart(true);
      };

      const handleToggleFreeY = () => {
        const next = !freeYScaleRef.current;
        freeYScaleRef.current = next;
        setFreeYScale(next);
        chartRef.current?.priceScale('right').applyOptions({
          autoScale: !next,
        });
      };

      const handleJumpToLive = () => {
        if (!chartRef.current) return;
        freeYScaleRef.current = false;
        setFreeYScale(false);
        chartRef.current.priceScale('right').applyOptions({ autoScale: true });
        chartRef.current.timeScale().scrollToRealTime();
        if (jumpLiveBtnRef.current) {
          jumpLiveBtnRef.current.style.display = 'none';
        }
      };

      useEffect(() => {
        // Reset live tracking refs cleanly when switching between XAU/USDT and BTC/USDT
        const nextNoWicks = isGoldSymbol(symbol);
        noWicksRef.current = nextNoWicks;
        setNoWicks(nextNoWicks);
        freeYScaleRef.current = false;
        setFreeYScale(false);
        userInteractedRef.current = false;
        hasFittedOnceRef.current = false;
        prevSeriesCandlesRef.current = [];
        seriesRef.current?.applyOptions({ wickVisible: !nextNoWicks });
        chartRef.current?.priceScale('right').applyOptions({ autoScale: true });

        lastRenderedTimeRef.current = 0;
        lastRenderedCloseRef.current = -1;
        lastRenderedHighRef.current = -1;
        lastRenderedLowRef.current = -1;
        smoothDisplayedCloseRef.current = 0;
        medianFilterRef.current.reset();
        liveTicksRef.current = [];
        subCandlesRef.current = [];
        chartTfRef.current = '1m';
        setChartTf('1m');
        chartRef.current?.timeScale().applyOptions({ secondsVisible: false });
        if (bookPressureRef.current) {
          bookPressureRef.current.textContent = 'BID 50%';
        }
        lastAlphaTextRef.current = '';
        lastMbTextRef.current = '';
        lastWhaleTextRef.current = '';
        lastBasisTextRef.current = '';
        lastUpstreamTextRef.current = '';
        lastCoachTextRef.current = '';
        if (alphaHudRef.current) {
          alphaHudRef.current.textContent = isGoldSymbol(symbol) ? 'ALPHA: SCAN' : '';
          alphaHudRef.current.className = isGoldSymbol(symbol)
            ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300 font-bold text-[10px] tabular-nums'
            : 'hidden';
        }
        if (mbBadgeRef.current) mbBadgeRef.current.textContent = 'MB --';
        if (whaleBadgeRef.current) whaleBadgeRef.current.textContent = 'W10 $0k';
        if (basisBadgeRef.current) basisBadgeRef.current.textContent = 'BZ 0.0σ';
        if (upstreamBadgeRef.current) upstreamBadgeRef.current.textContent = 'UPSTREAM: SYNC';
        if (coachPillRef.current) coachPillRef.current.className = 'hidden';
        if (mobileCoachPillRef.current) mobileCoachPillRef.current.className = 'hidden';
      }, [symbol]);

      useEffect(() => {
        lagSecondsRef.current = lagSeconds;
        const shouldShow = lagSeconds > 0 || showTradeRoyaleGhost;
        if (ghostPriceLineRef.current && lastGhostVisibleRef.current !== shouldShow) {
          lastGhostVisibleRef.current = shouldShow;
          ghostPriceLineRef.current.applyOptions({
            lineVisible: shouldShow,
          });
        }
      }, [lagSeconds, showTradeRoyaleGhost]);

      useEffect(() => {
        if (liquidityTfFilter && liquidityTfFilter !== tfFilterRef.current) {
          tfFilterRef.current = liquidityTfFilter;
          setTfFilter(liquidityTfFilter);
          drawLiquidityCanvasRef.current?.();
        }
      }, [liquidityTfFilter]);

      const handleSelectTfFilter = (nextTf: 'ALL' | LiquidityTimeframe) => {
        tfFilterRef.current = nextTf;
        setTfFilter(nextTf);
        onChangeLiquidityTfFilter?.(nextTf);
        drawLiquidityCanvasRef.current?.(true);
      };

      const handleToggleVolOverlay = () => {
        const next = !showVolOverlayRef.current;
        showVolOverlayRef.current = next;
        setShowVolOverlay(next);
        drawLiquidityCanvasRef.current?.(true);
      };

      // Imperative 0ms Fast-Path API for WebSocket updates
      useImperativeHandle(ref, () => ({
        updateCurrentCandle: (candle: Candle) => {
          const list = allCandlesRef.current || (allCandlesRef.current = []);
          if (list.length === 0 || candle.time > list[list.length - 1].time) {
            list.push({
              time: candle.time,
              open: candle.open,
              high: candle.high,
              low: candle.low,
              close: candle.close,
              volume: candle.volume,
            });
            if (list.length > 1440) list.shift();
            candleCountRef.current = list.length;
          } else if (candle.time === list[list.length - 1].time) {
            const last = list[list.length - 1];
            last.open = candle.open;
            last.high = candle.high;
            last.low = candle.low;
            last.close = candle.close;
            last.volume = candle.volume;
          } else {
            // Ignore late out-of-order candle updates so older ticks never corrupt the active 1m bar
            return;
          }
          latestCandleRef.current = candle;
          if (chartTfRef.current === '1m') {
            flushCandleDirectRef.current?.(candle);
          }
        },
        pushLiveTick: (timeMs: number, price: number, qty: number) => {
          if (!Number.isFinite(price) || price <= 0) return;
          const ticks = liveTicksRef.current;
          ticks.push({ t: timeMs, p: price, q: qty });
          if (ticks.length > 3000) {
            liveTicksRef.current = ticks.slice(-2400);
          }
          const tf = chartTfRef.current;
          if (tf === '1m') return;
          const tfSec = getTfSec(tf);
          const bucket = Math.floor(timeMs / (tfSec * 1000)) * tfSec;
          const bars = subCandlesRef.current;
          const last = bars.length > 0 ? bars[bars.length - 1] : null;
          let activeBar: Candle;
          if (!last || bucket > last.time) {
            const open = last ? last.close : price;
            activeBar = {
              time: bucket,
              open,
              high: open > price ? open : price,
              low: open < price ? open : price,
              close: price,
              volume: qty,
            };
            bars.push(activeBar);
            if (bars.length > 240) bars.shift();
          } else if (bucket === last.time) {
            last.close = price;
            if (price > last.high) last.high = price;
            if (price < last.low) last.low = price;
            last.volume += qty;
            activeBar = last;
          } else {
            return;
          }
          flushCandleDirectRef.current?.(activeBar);
        },
        updateBookPressure: (bidImbalancePct: number, _bidPrice: number, _askPrice: number) => {
          const now = Date.now();
          const clamped = Math.max(0, Math.min(100, Math.round(bidImbalancePct)));
          if (bookGaugeFillRef.current && now - lastGaugeUpdateMsRef.current >= 16) {
            lastGaugeUpdateMsRef.current = now;
            const scale = Math.max(0.02, Math.min(1, clamped / 100));
            bookGaugeFillRef.current.style.transform = `scaleX(${scale.toFixed(3)})`;
            bookGaugeFillRef.current.style.backgroundColor =
              clamped >= 62
                ? '#00FFAD'
                : clamped <= 38
                ? '#FF2A55'
                : 'rgba(148, 163, 184, 0.55)';
          }
          if (now - lastBookHudUpdateMsRef.current < 120) return;
          lastBookHudUpdateMsRef.current = now;
          const el = bookPressureRef.current;
          if (!el) return;
          el.textContent = `BID ${clamped}%`;
          el.className =
            clamped >= 58
              ? 'hidden xl:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/35 text-[#00E599] font-extrabold text-[10px] tabular-nums'
              : clamped <= 42
              ? 'hidden xl:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-400/35 text-[#FF2A55] font-extrabold text-[10px] tabular-nums'
              : 'hidden xl:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300 font-bold text-[10px] tabular-nums';
        },
        updatePriceLines: (_currentPrice: number, delayedPrice: number) => {
          const now = Date.now();
          if (now - lastPriceUpdateTimeRef.current < 150) return;

          const currentLag = lagSecondsRef.current;
          const shouldShow = currentLag > 0 || showGhostRef.current;
          if (!ghostPriceLineRef.current) return;

          if (!shouldShow) {
            if (lastGhostVisibleRef.current !== false) {
              lastGhostVisibleRef.current = false;
              ghostPriceLineRef.current.applyOptions({ lineVisible: false });
            }
            return;
          }

          if (Math.abs(delayedPrice - lastGhostPriceRef.current) < 0.04 && lastGhostVisibleRef.current === true) {
            return;
          }

          lastPriceUpdateTimeRef.current = now;
          if (delayedPrice > 0) {
            lastGhostPriceRef.current = delayedPrice;
            lastGhostVisibleRef.current = true;
            ghostPriceLineRef.current.applyOptions({
              price: delayedPrice,
              lineVisible: true,
            });
          }
        },
        updateMicrostructureHud: (
          er: number,
          activePeers: number,
          totalPeers: number,
          isDivergence: boolean,
          preMove?: { direction: 'LONG' | 'SHORT' | 'NEUTRAL'; strength: number; reason: string },
          atr1m?: number
        ) => {
          if (typeof atr1m === 'number' && atr1m > 0) {
            atr1mRef.current = atr1m;
          }
          const erPct = Math.round(er * 100);
          const erTxt = `ER ${erPct}%`;
          if (erBadgeRef.current && erTxt !== lastErTextRef.current) {
            lastErTextRef.current = erTxt;
            erBadgeRef.current.textContent = erTxt;
            erBadgeRef.current.className =
              erPct >= 60
                ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/35 text-[#00E599] font-extrabold text-[10px] tabular-nums'
                : erPct < 45
                ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 font-extrabold text-[10px] tabular-nums'
                : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300 font-bold text-[10px] tabular-nums';
          }
          const syncTxt = isDivergence ? `DIV ${activePeers}/${totalPeers}` : `SYNC ${activePeers}/${totalPeers}`;
          if (syncBadgeRef.current && syncTxt !== lastSyncTextRef.current) {
            lastSyncTextRef.current = syncTxt;
            syncBadgeRef.current.textContent = syncTxt;
            syncBadgeRef.current.className = isDivergence
              ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-300 font-extrabold text-[10px] tabular-nums'
              : activePeers >= 2
              ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/35 text-[#00E599] font-extrabold text-[10px] tabular-nums'
              : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-400 font-bold text-[10px] tabular-nums';
          }
          if (preMoveBadgeRef.current && preMove) {
            const pmTxt =
              preMove.direction === 'LONG'
                ? `LEAD ▲ ${preMove.strength}%`
                : preMove.direction === 'SHORT'
                ? `LEAD ▼ ${preMove.strength}%`
                : '';
            if (pmTxt !== lastPreMoveTextRef.current) {
              lastPreMoveTextRef.current = pmTxt;
              preMoveBadgeRef.current.textContent = pmTxt;
              preMoveBadgeRef.current.className =
                preMove.direction === 'LONG'
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-[#00E599] font-extrabold text-[10px] tabular-nums'
                  : preMove.direction === 'SHORT'
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold text-[10px] tabular-nums'
                  : 'hidden';
            }
          }
        },
        updateAlphaHud: (snap: AlphaHudSnapshot) => {
          const mb = Math.round(snap.multiBookScore ?? 0);
          const ofi3s = Math.round(snap.ofiCks3s ?? 0);
          const whale10 = snap.whaleCvd10s ?? 0;
          const wallDir = snap.wallEaterDirection ?? 'NEUTRAL';
          const bz = snap.basisZ30m ?? 0;
          const ul = snap.upstreamLead;
          const regime = snap.alphaRegime ?? 'NEUTRAL';
          const coach = snap.activeTradeCoach ?? null;

          if (alphaHudRef.current) {
            let alphaText = `MB ${mb >= 0 ? '+' : ''}${mb} · OFI ${ofi3s >= 0 ? '+' : ''}${ofi3s}`;
            let alphaCls =
              'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300 font-bold text-[10px] tabular-nums';

            if (regime === 'BOOK_FLIP_EXIT' || regime === 'TRAIL_EXIT') {
              alphaText = regime === 'BOOK_FLIP_EXIT' ? 'BOOK FLIP EXIT' : 'TRAIL EXIT';
              alphaCls =
                'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-amber-500/25 border border-amber-400/70 text-amber-300 font-extrabold text-[10px] tabular-nums';
            } else if (regime === 'UPSTREAM_LEAD' || (ul && ul.direction !== 'NEUTRAL')) {
              const dir = ul?.direction === 'SHORT' ? '▼' : '▲';
              const ven = (ul?.venue || 'UPSTREAM').slice(0, 3).toUpperCase();
              const div = ul ? ` ${ul.divUsd >= 0 ? '+' : '-'}$${Math.abs(ul.divUsd).toFixed(2)}` : '';
              alphaText = `UPSTREAM ${dir} ${ven}${div}`;
              alphaCls =
                ul?.direction === 'SHORT'
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/25 border border-rose-400/60 text-[#FF2A55] font-extrabold text-[10px] tabular-nums'
                  : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-cyan-500/25 border border-cyan-400/60 text-cyan-300 font-extrabold text-[10px] tabular-nums';
            } else if (regime === 'SWEEP_REVERSAL') {
              const dir = snap.activeSweep5m?.direction === 'SHORT' ? '▼' : '▲';
              alphaText = `5M SWEEP REJ ${dir}`;
              alphaCls =
                snap.activeSweep5m?.direction === 'SHORT'
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold text-[10px] tabular-nums'
                  : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-[#00E599] font-extrabold text-[10px] tabular-nums';
            } else if (regime === 'BLOWOFF_FADE') {
              alphaText = `BLOWOFF FADE`;
              alphaCls =
                'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-300 font-extrabold text-[10px] tabular-nums';
            } else if (regime === 'BOOK_PRESSURE') {
              alphaText = `BOOK ${mb >= 0 ? '▲' : '▼'} ${mb >= 0 ? '+' : ''}${mb}`;
              alphaCls =
                mb >= 0
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-[#00E599] font-extrabold text-[10px] tabular-nums'
                  : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold text-[10px] tabular-nums';
            } else if (regime === 'WHALE_BREAKOUT') {
              alphaText = `WHALE ${whale10 >= 0 ? '+' : '-'}$${Math.round(Math.abs(whale10) / 1000)}k`;
              alphaCls =
                whale10 >= 0
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-[#00E599] font-extrabold text-[10px] tabular-nums'
                  : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold text-[10px] tabular-nums';
            } else if (regime === 'WALL_EATER') {
              alphaText = `WALL EATER ${wallDir === 'SHORT' ? '▼' : '▲'}`;
              alphaCls =
                wallDir === 'SHORT'
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold text-[10px] tabular-nums'
                  : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-[#00E599] font-extrabold text-[10px] tabular-nums';
            } else if (Math.abs(mb) >= 40) {
              alphaCls =
                mb > 0
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/35 text-[#00E599] font-bold text-[10px] tabular-nums'
                  : 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-400/35 text-[#FF2A55] font-bold text-[10px] tabular-nums';
            }

            const alphaKey = `${alphaText}|${alphaCls}`;
            if (alphaKey !== lastAlphaTextRef.current) {
              lastAlphaTextRef.current = alphaKey;
              alphaHudRef.current.textContent = alphaText;
              alphaHudRef.current.className = alphaCls;
            }
          }

          if (mbBadgeRef.current) {
            const mbTxt = `MB ${mb >= 0 ? '+' : ''}${mb}`;
            const mbKey = `${mbTxt}|${mb >= 45 ? 1 : mb <= -45 ? -1 : 0}`;
            if (mbKey !== lastMbTextRef.current) {
              lastMbTextRef.current = mbKey;
              mbBadgeRef.current.textContent = mbTxt;
              mbBadgeRef.current.className =
                mb >= 45
                  ? 'px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/45 text-[#00E599] font-extrabold tabular-nums'
                  : mb <= -45
                  ? 'px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/45 text-[#FF2A55] font-extrabold tabular-nums'
                  : 'px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-300 font-bold tabular-nums';
            }
          }

          if (whaleBadgeRef.current) {
            const wK = Math.round(Math.abs(whale10) / 1000);
            const wallTag = wallDir !== 'NEUTRAL' ? ` · WALL ${wallDir === 'LONG' ? '▲' : '▼'}` : '';
            const wTxt = `W10 ${whale10 >= 0 ? '+' : '-'}$${wK}k${wallTag}`;
            const wState = whale10 >= 75000 ? 2 : whale10 <= -75000 ? -2 : wallDir !== 'NEUTRAL' ? 1 : 0;
            const wKey = `${wTxt}|${wState}`;
            if (wKey !== lastWhaleTextRef.current) {
              lastWhaleTextRef.current = wKey;
              whaleBadgeRef.current.textContent = wTxt;
              whaleBadgeRef.current.className =
                whale10 >= 75000 || wallDir === 'LONG'
                  ? 'px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/45 text-[#00E599] font-extrabold tabular-nums'
                  : whale10 <= -75000 || wallDir === 'SHORT'
                  ? 'px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/45 text-[#FF2A55] font-extrabold tabular-nums'
                  : 'px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-300 font-bold tabular-nums';
            }
          }

          if (basisBadgeRef.current) {
            const bzTxt = `BZ ${bz >= 0 ? '+' : ''}${bz.toFixed(1)}σ`;
            const bzHot = Math.abs(bz) >= 1.2 ? (bz > 0 ? 1 : -1) : 0;
            const bzKey = `${bzTxt}|${bzHot}`;
            if (bzKey !== lastBasisTextRef.current) {
              lastBasisTextRef.current = bzKey;
              basisBadgeRef.current.textContent = bzTxt;
              basisBadgeRef.current.className =
                bzHot !== 0
                  ? 'px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/45 text-amber-300 font-extrabold tabular-nums'
                  : 'px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-400 font-bold tabular-nums';
            }
          }

          if (upstreamBadgeRef.current) {
            const hasUl = ul && ul.direction !== 'NEUTRAL';
            const uTxt = hasUl
              ? `UP ${ul.venue.toUpperCase()} ${ul.divUsd >= 0 ? '+' : '-'}$${Math.abs(ul.divUsd).toFixed(2)}`
              : 'UPSTREAM: LIVE';
            const uState = hasUl ? ul.direction : 'NEUTRAL';
            const uKey = `${uTxt}|${uState}`;
            if (uKey !== lastUpstreamTextRef.current) {
              lastUpstreamTextRef.current = uKey;
              upstreamBadgeRef.current.textContent = uTxt;
              upstreamBadgeRef.current.className =
                uState === 'LONG'
                  ? 'px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/50 text-cyan-300 font-extrabold tabular-nums'
                  : uState === 'SHORT'
                  ? 'px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold tabular-nums'
                  : 'px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-400 font-bold tabular-nums';
            }
          }

          if (coachPillRef.current || mobileCoachPillRef.current) {
            if (!coach) {
              if (lastCoachTextRef.current !== 'HIDDEN') {
                lastCoachTextRef.current = 'HIDDEN';
                if (coachPillRef.current) coachPillRef.current.className = 'hidden';
                if (mobileCoachPillRef.current) mobileCoachPillRef.current.className = 'hidden';
              }
            } else {
              const pnlSign = coach.pnlUsd >= 0 ? '+' : '-';
              const action = coach.shouldExit ? 'EXIT NOW' : 'HOLD';
              const cTxt = `${coach.direction} · ${pnlSign}$${Math.abs(coach.pnlUsd).toFixed(2)} · ${action} (${coach.ageSec.toFixed(0)}s)`;
              const cKey = `${cTxt}|${coach.shouldExit ? 1 : 0}|${coach.pnlUsd >= 0 ? 1 : -1}`;
              if (cKey !== lastCoachTextRef.current) {
                lastCoachTextRef.current = cKey;
                const desktopCls = coach.shouldExit
                  ? 'px-2 py-0.5 rounded bg-amber-500 text-black font-extrabold text-[10px] tabular-nums shadow-[0_0_12px_rgba(245,158,11,0.65)]'
                  : coach.pnlUsd >= 0
                  ? 'px-2 py-0.5 rounded bg-emerald-950/90 border border-[#00E599]/60 text-[#00E599] font-extrabold text-[10px] tabular-nums'
                  : 'px-2 py-0.5 rounded bg-rose-950/90 border border-[#FF2A55]/60 text-[#FF2A55] font-extrabold text-[10px] tabular-nums';
                const mobileCls = coach.shouldExit
                  ? 'sm:hidden absolute top-11 left-2 z-20 px-2 py-0.5 rounded bg-amber-500 text-black font-mono font-extrabold text-[10px] tabular-nums shadow-lg pointer-events-none'
                  : coach.pnlUsd >= 0
                  ? 'sm:hidden absolute top-11 left-2 z-20 px-2 py-0.5 rounded bg-emerald-950/90 border border-[#00E599]/60 text-[#00E599] font-mono font-extrabold text-[10px] tabular-nums pointer-events-none'
                  : 'sm:hidden absolute top-11 left-2 z-20 px-2 py-0.5 rounded bg-rose-950/90 border border-[#FF2A55]/60 text-[#FF2A55] font-mono font-extrabold text-[10px] tabular-nums pointer-events-none';
                if (coachPillRef.current) {
                  coachPillRef.current.textContent = cTxt;
                  coachPillRef.current.className = desktopCls;
                }
                if (mobileCoachPillRef.current) {
                  mobileCoachPillRef.current.textContent = cTxt;
                  mobileCoachPillRef.current.className = mobileCls;
                }
              }
            }
          }
        },
        updateLiquidity: (liquidity: LiquidityState, visible: boolean = true) => {
          if (!visible && lastLiquidityHashRef.current === 'hidden') {
            activeLiquidityRef.current = liquidity;
            showLiquidityRef.current = false;
            return;
          }
          activeLiquidityRef.current = liquidity;
          showLiquidityRef.current = visible;

          const poolKey = visible
            ? `${liquidity.pools
                .map(
                  (p) =>
                    `${p.id}:${p.timeframe}:${p.price}:${p.heatScore}:${p.trappedIntensity ?? 0}:${p.volumeMultiple ?? 0}`
                )
                .join('|')}#${
                liquidity.activeSweep
                  ? `${liquidity.activeSweep.direction}:${liquidity.activeSweep.entryPrice}:${liquidity.activeSweep.stopLoss}:${liquidity.activeSweep.takeProfit2}:${liquidity.activeSweep.grade}`
                  : 'none'
              }#${
                liquidity.approachingPool
                  ? `${liquidity.approachingPool.pool.id}:${liquidity.approachingPool.urgency}:${liquidity.approachingPool.distanceUsd}`
                  : 'noapp'
              }#${liquidity.sweptCount}`
            : 'hidden';

          if (poolKey !== lastLiquidityHashRef.current) {
            lastLiquidityHashRef.current = poolKey;
            setHudLiquidity(liquidity);

            if (!visible || !liquidity.activeSweep) {
              sweepEntryLineRef.current?.applyOptions({
                lineVisible: false,
                axisLabelVisible: false,
                title: '',
              });
              sweepStopLineRef.current?.applyOptions({
                lineVisible: false,
                axisLabelVisible: false,
                title: '',
              });
              sweepTpLineRef.current?.applyOptions({
                lineVisible: false,
                axisLabelVisible: false,
                title: '',
              });
            } else if (sweepEntryLineRef.current && sweepStopLineRef.current) {
              const sw = liquidity.activeSweep;
              const isLong = sw.direction === 'LONG';
              sweepEntryLineRef.current.applyOptions({
                price: sw.entryPrice,
                color: isLong ? '#00E599' : '#FF2A55',
                lineWidth: 1,
                lineStyle: LineStyle.Dotted,
                axisLabelVisible: false,
                title: '',
                lineVisible: true,
              });
              sweepStopLineRef.current.applyOptions({
                price: sw.stopLoss,
                color: 'rgba(244, 63, 94, 0.85)',
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: true,
                axisLabelColor: '#F43F5E',
                axisLabelTextColor: '#FFFFFF',
                title: '',
                lineVisible: true,
              });
              sweepTpLineRef.current?.applyOptions({
                price: sw.takeProfit2,
                color: 'rgba(250, 204, 21, 0.9)',
                lineWidth: 1,
                lineStyle: LineStyle.Dashed,
                axisLabelVisible: true,
                axisLabelColor: '#FACC15',
                axisLabelTextColor: '#06080D',
                title: '',
                lineVisible: true,
              });
            }

            drawLiquidityCanvasRef.current?.();
          }
        },
        setAllCandles: (allCandles: Candle[], forceFit: boolean = false) => {
          if (!seriesRef.current) return;
          try {
            allCandlesRef.current = allCandles.map((c) => ({ ...c }));
            candleCountRef.current = allCandles.length;
            if (allCandles.length > 0) {
              const latest = allCandles[allCandles.length - 1];
              latestCandleRef.current = latest;
              lastGhostPriceRef.current = latest.close;
              if (ghostPriceLineRef.current) {
                ghostPriceLineRef.current.applyOptions({
                  price: latest.close,
                  lineVisible: lagSecondsRef.current > 0,
                });
              }
            }
            const shouldFit =
              chartTfRef.current === '1m' &&
              (!hasFittedOnceRef.current || (forceFit && !userInteractedRef.current)) &&
              chartRef.current !== null &&
              allCandles.length > 0;
            if (chartTfRef.current === '1m') {
              syncFullSeriesToChart(!shouldFit);
            }

            if (shouldFit && chartRef.current) {
              hasFittedOnceRef.current = true;
              chartRef.current.priceScale('right').applyOptions({ autoScale: !freeYScaleRef.current });
              if (allCandles.length > 65) {
                // Keep 60M VIEW crisp on the latest 60 bars while allowing full 24-hour scroll & zoom
                chartRef.current.timeScale().setVisibleLogicalRange({
                  from: Math.max(0, allCandles.length - 60),
                  to: allCandles.length + 3,
                });
              } else {
                chartRef.current.timeScale().fitContent();
              }
            }
            drawLiquidityCanvasRef.current?.();
          } catch {}
        },
        fitContent: () => {
          if (chartRef.current) {
            userInteractedRef.current = false;
            freeYScaleRef.current = false;
            setFreeYScale(false);
            chartRef.current.priceScale('right').applyOptions({ autoScale: true });
            const total = candleCountRef.current || 0;
            if (total > 65) {
              chartRef.current.timeScale().setVisibleLogicalRange({
                from: Math.max(0, total - 60),
                to: total + 3,
              });
            } else {
              chartRef.current.timeScale().fitContent();
            }
            drawLiquidityCanvasRef.current?.();
          }
        },
        zoomLastCandles: (count: number) => {
          if (!chartRef.current) return;
          userInteractedRef.current = false;
          const total = Math.max(count, candleCountRef.current || 60);
          chartRef.current.timeScale().setVisibleLogicalRange({
            from: Math.max(0, total - count),
            to: total + 2,
          });
          drawLiquidityCanvasRef.current?.();
        },
      }));

      useEffect(() => {
        if (!chartContainerRef.current) return;

        const container = chartContainerRef.current;
        const chart = createChart(container, {
          layout: {
            background: { type: ColorType.Solid, color: '#06080D' },
            textColor: '#8C9BAE',
            fontFamily: "'JetBrains Mono', -apple-system, BlinkMacSystemFont, monospace",
            fontSize: 11,
          },
          grid: {
            vertLines: { color: 'rgba(255, 255, 255, 0.025)' },
            horzLines: { color: 'rgba(255, 255, 255, 0.025)' },
          },
          timeScale: {
            borderColor: 'rgba(255, 255, 255, 0.08)',
            timeVisible: true,
            secondsVisible: false,
            barSpacing: 16,
            minBarSpacing: 0.4,
            maxBarSpacing: 160,
            rightOffset: 6,
            fixLeftEdge: false,
            fixRightEdge: false,
            lockVisibleTimeRangeOnResize: false,
            shiftVisibleRangeOnNewBar: true,
            allowShiftVisibleRangeOnWhitespaceReplacement: false,
          },
          handleScale: {
            mouseWheel: true,
            pinch: true,
            axisPressedMouseMove: {
              time: true,
              price: true,
            },
            axisDoubleClickReset: {
              time: true,
              price: true,
            },
          },
          handleScroll: {
            mouseWheel: true,
            pressedMouseMove: true,
            horzTouchDrag: true,
            vertTouchDrag: true,
          },
          kineticScroll: {
            touch: true,
            mouse: true,
          },
          rightPriceScale: {
            borderColor: 'rgba(255, 255, 255, 0.08)',
            scaleMargins: {
              top: 0.12,
              bottom: 0.15,
            },
            autoScale: true,
            entireTextOnly: false,
          },
          crosshair: {
            vertLine: {
              color: 'rgba(0, 229, 255, 0.3)',
              width: 1,
              style: LineStyle.Dotted,
            },
            horzLine: {
              color: 'rgba(0, 229, 255, 0.3)',
              width: 1,
              style: LineStyle.Dotted,
            },
          },
        });

        const volumeSeries = chart.addSeries(HistogramSeries, {
          priceFormat: {
            type: 'volume',
          },
          priceScaleId: 'volume',
          priceLineVisible: false,
          lastValueVisible: false,
        });

        chart.priceScale('volume').applyOptions({
          scaleMargins: {
            top: 0.86,
            bottom: 0,
          },
        });

        const candlestickSeries = chart.addSeries(CandlestickSeries, {
          upColor: '#00E599',
          downColor: '#FF2A55',
          borderUpColor: '#00FFAD',
          borderDownColor: '#FF3B65',
          wickUpColor: '#00E599',
          wickDownColor: '#FF2A55',
          wickVisible: !noWicksRef.current,
          priceLineVisible: true,
          priceLineWidth: 1,
          priceLineStyle: LineStyle.Dashed,
          lastValueVisible: true,
          priceFormat: {
            type: 'price',
            precision: 2,
            minMove: 0.01,
          },
          autoscaleInfoProvider: (original: () => { priceRange: { minValue: number; maxValue: number } | null } | null) => {
            const res = original();
            if (!res || !res.priceRange) return res;
            const minVal = res.priceRange.minValue;
            const maxVal = res.priceRange.maxValue;
            const isSubMin = chartTfRef.current !== '1m';
            const minSpan = isGoldSymbol(symbolRef.current)
              ? isSubMin
                ? 1.2
                : 4.5
              : isSubMin
              ? 18
              : 45;
            const span = Math.max(minSpan, maxVal - minVal);
            const pad = span * 0.13;
            return {
              ...res,
              priceRange: {
                minValue: minVal - pad,
                maxValue: maxVal + pad,
              },
            };
          },
        });

        const latestPrice = initialCandles[initialCandles.length - 1]?.close || 96000;
        lastGhostPriceRef.current = latestPrice;
        const ghostLine = candlestickSeries.createPriceLine({
          price: latestPrice,
          color: 'rgba(251, 191, 36, 0.65)',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
          title: '',
          lineVisible: lagSecondsRef.current > 0,
        });

        sweepEntryLineRef.current = candlestickSeries.createPriceLine({
          price: latestPrice,
          color: '#FDE047',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: false,
          title: '',
          lineVisible: false,
        });

        sweepStopLineRef.current = candlestickSeries.createPriceLine({
          price: latestPrice,
          color: '#F43F5E',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
          title: '',
          lineVisible: false,
        });

        sweepTpLineRef.current = candlestickSeries.createPriceLine({
          price: latestPrice,
          color: '#FACC15',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
          title: '',
          lineVisible: false,
        });

        // Native Lightweight Charts v5 Series Primitive:
        // Executes synchronously inside LW-Charts' own paint frame AFTER timeScale & priceScale finish updating,
        // guaranteeing 0-frame lag during wheel zoom, pinch zoom, pan, Y-axis vertical drag, resize, and auto-scale.
        const syncRenderer: IPrimitivePaneRenderer = {
          draw: () => {
            if (!showLiquidityRef.current && hasClearedCanvasRef.current) return;
            renderOverlayFnRef.current?.();
          },
        };
        const syncPaneView: IPrimitivePaneView = {
          zOrder: () => 'top',
          renderer: () => syncRenderer,
        };
        const syncPrimitive: ISeriesPrimitive<Time> | null = hasLiquidityOverlay(symbolRef.current)
          ? {
              attached: (param: SeriesAttachedParameter<Time>) => {
                primitiveRequestUpdateRef.current = param.requestUpdate;
              },
              detached: () => {
                primitiveRequestUpdateRef.current = null;
              },
              paneViews: () => [syncPaneView],
            }
          : null;
        if (syncPrimitive) {
          candlestickSeries.attachPrimitive(syncPrimitive);
        }

        chartRef.current = chart;
        seriesRef.current = candlestickSeries;
        volumeSeriesRef.current = volumeSeries;
        ghostPriceLineRef.current = ghostLine;
        lastLiquidityHashRef.current = '';
        containerSizeRef.current = {
          width: container.clientWidth,
          height: container.clientHeight,
        };

        if (initialCandles.length > 0) {
          syncFullSeriesToChart(false);
          chart.timeScale().fitContent();
          hasFittedOnceRef.current = true;
        }

        chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
          if (showLiquidityRef.current) {
            primitiveRequestUpdateRef.current?.();
          }
          if (jumpLiveBtnRef.current) {
            const pos = chart.timeScale().scrollPosition();
            const isAway = pos < -3 || pos > 22;
            jumpLiveBtnRef.current.style.display = isAway ? 'inline-flex' : 'none';
          }
        });

        chart.subscribeCrosshairMove((param) => {
          const list = allCandlesRef.current || [];
          if (!param || !param.time || !seriesRef.current) {
            isInspectingCrosshairRef.current = false;
            if (list.length > 0) {
              updateOhlcHudDom(list[list.length - 1]);
            }
            return;
          }
          const hoveredTime = Number(param.time);
          // O(log N) binary search over sorted 1m candle timestamps
          let lo = 0;
          let hi = list.length - 1;
          let found: Candle | null = null;
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            const c = list[mid];
            if (c.time === hoveredTime) {
              found = c;
              break;
            } else if (c.time < hoveredTime) {
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          if (found) {
            isInspectingCrosshairRef.current = true;
            updateOhlcHudDom(found);
          }
        });

        // Smooth, Stable Frame-Synced Candle Renderer:
        // Coalesces high-frequency ticks onto requestAnimationFrame with exponential close damping & polarity hysteresis
        // so the live candlestick glides calmly without brutal up/down thrashing or green/red strobing.
        const renderSmoothedCandleFrame = (nowPerf: number) => {
          smoothRafIdRef.current = null;
          const series = seriesRef.current;
          const target = smoothTargetCandleRef.current;
          if (!series || !target) return;

          const isNewBar = target.time > lastRenderedTimeRef.current && lastRenderedTimeRef.current > 0;
          if (target.time < lastRenderedTimeRef.current) {
            syncFullSeriesToChart();
            return;
          }

          const dtMs =
            smoothLastFrameMsRef.current > 0 ? nowPerf - smoothLastFrameMsRef.current : 16.67;
          smoothLastFrameMsRef.current = nowPerf;

          const isGold = isGoldSymbol(symbolRef.current);
          const bodyOnly = noWicksRef.current;
          const snapEps = isGold ? 0.01 : 0.25;
          const breakoutThreshold = isGold ? 0.08 : 18;
          const fastTauMs = isGold ? 55 : 30;
          const calmTauMs = isGold ? 185 : 100;
          const polarityDeadband =
            renderModeRef.current === 'stable'
              ? isGold
                ? Math.max(0.10, Math.min(0.25, atr1mRef.current * 0.08))
                : 2.0
              : isGold
              ? 0.06
              : 1.5;

          const nextClose =
            isNewBar || smoothDisplayedCloseRef.current <= 0
              ? target.close
              : renderModeRef.current === 'stable'
              ? stepStableLeadClose(
                  smoothDisplayedCloseRef.current,
                  target.close,
                  target.open,
                  dtMs,
                  atr1mRef.current,
                  isGold
                )
              : renderModeRef.current === 'turbo'
              ? stepTurboCandleClose(
                  smoothDisplayedCloseRef.current,
                  target.close,
                  target.open,
                  isGold ? 0.01 : 0.25
                )
              : stepAdaptiveSmoothClose(
                  smoothDisplayedCloseRef.current,
                  target.close,
                  target.open,
                  dtMs,
                  snapEps,
                  breakoutThreshold,
                  fastTauMs,
                  calmTauMs
                );
          smoothDisplayedCloseRef.current = nextClose;

          const isBull = computeCandlePolarity(
            target.open,
            nextClose,
            smoothLastBullRef.current,
            polarityDeadband
          );
          smoothLastBullRef.current = isBull;

          const isSettled = Math.abs(target.close - nextClose) <= snapEps;
          let displayHigh: number;
          let displayLow: number;
          if (bodyOnly) {
            // Pure body-only candle: exact live close price with zero distracting wicks
            displayHigh = Math.max(target.open, nextClose);
            displayLow = Math.min(target.open, nextClose);
          } else if (
            isNewBar ||
            isSettled ||
            lastRenderedHighRef.current <= 0 ||
            lastRenderedLowRef.current <= 0
          ) {
            displayHigh = Math.max(target.high, target.open, nextClose);
            displayLow = Math.min(target.low, target.open, nextClose);
          } else {
            // Glide live wick expansion smoothly with the body so wicks never snap ahead of the bar
            displayHigh = Math.min(
              Math.max(target.high, target.open, nextClose),
              Math.max(lastRenderedHighRef.current, target.open, nextClose)
            );
            displayLow = Math.max(
              Math.min(target.low, target.open, nextClose),
              Math.min(lastRenderedLowRef.current, target.open, nextClose)
            );
          }

          const extremeChanged =
            displayHigh !== lastRenderedHighRef.current ||
            displayLow !== lastRenderedLowRef.current ||
            isNewBar;

          lastRenderedTimeRef.current = target.time;
          lastRenderedCloseRef.current = nextClose;
          lastRenderedHighRef.current = displayHigh;
          lastRenderedLowRef.current = displayLow;

          const fillColor = isBull ? '#00E599' : '#FF2A55';
          const borderColor = isBull ? '#00FFAD' : '#FF3B65';

          mutableCandleUpdate.time = target.time as Time;
          mutableCandleUpdate.open = target.open;
          mutableCandleUpdate.high = displayHigh;
          mutableCandleUpdate.low = displayLow;
          mutableCandleUpdate.close = nextClose;
          mutableCandleUpdate.color = fillColor;
          mutableCandleUpdate.borderColor = borderColor;
          mutableCandleUpdate.wickColor = bodyOnly ? 'transparent' : fillColor;

          try {
            series.update(mutableCandleUpdate);

            if (!isInspectingCrosshairRef.current) {
              updateOhlcHudDom(target);
            }

            if (volumeSeriesRef.current && (isNewBar || nowPerf - lastVolumeSyncMsRef.current >= 150)) {
              lastVolumeSyncMsRef.current = nowPerf;
              mutableVolumeUpdate.time = target.time as Time;
              mutableVolumeUpdate.value = target.volume;
              mutableVolumeUpdate.color = isBull
                ? 'rgba(0, 229, 153, 0.22)'
                : 'rgba(255, 42, 85, 0.22)';
              volumeSeriesRef.current.update(mutableVolumeUpdate);
            }

            if (extremeChanged && showLiquidityRef.current) {
              primitiveRequestUpdateRef.current?.();
            }
          } catch {
            syncFullSeriesFnRef.current?.(true);
          }

          // Continue gliding smoothly on the next display frame until settled on target.close
          if (
            Math.abs(target.close - nextClose) > snapEps &&
            typeof window !== 'undefined' &&
            typeof window.requestAnimationFrame === 'function'
          ) {
            smoothRafIdRef.current = window.requestAnimationFrame(renderSmoothedCandleFrame);
          }
        };

        // Synchronous bar commit helper used for:
        // (1) finalizing the previous closed minute bar on minute rollover so its true close is never truncated
        // (2) keeping Lightweight Charts 100% up-to-date while document.hidden === true (when rAF is paused!)
        const commitBarDirectly = (bar: Candle, openOverride?: number) => {
          const series = seriesRef.current;
          if (!series) return;
          const bodyOnly = noWicksRef.current;
          const openVal = openOverride !== undefined ? openOverride : bar.open;
          const closeVal = bar.close;
          const highVal = bodyOnly ? Math.max(openVal, closeVal) : Math.max(bar.high, openVal, closeVal);
          const lowVal = bodyOnly ? Math.min(openVal, closeVal) : Math.min(bar.low, openVal, closeVal);
          const isBull = closeVal >= openVal;
          const fillColor = isBull ? '#00E599' : '#FF2A55';
          const borderColor = isBull ? '#00FFAD' : '#FF3B65';

          mutableCandleUpdate.time = bar.time as Time;
          mutableCandleUpdate.open = openVal;
          mutableCandleUpdate.high = highVal;
          mutableCandleUpdate.low = lowVal;
          mutableCandleUpdate.close = closeVal;
          mutableCandleUpdate.color = fillColor;
          mutableCandleUpdate.borderColor = borderColor;
          mutableCandleUpdate.wickColor = bodyOnly ? 'transparent' : fillColor;

          try {
            series.update(mutableCandleUpdate);
            if (volumeSeriesRef.current) {
              mutableVolumeUpdate.time = bar.time as Time;
              mutableVolumeUpdate.value = bar.volume;
              mutableVolumeUpdate.color = isBull
                ? 'rgba(0, 229, 153, 0.22)'
                : 'rgba(255, 42, 85, 0.22)';
              volumeSeriesRef.current.update(mutableVolumeUpdate);
            }
            lastRenderedTimeRef.current = bar.time;
            lastRenderedCloseRef.current = closeVal;
            lastRenderedHighRef.current = highVal;
            lastRenderedLowRef.current = lowVal;
          } catch {
            syncFullSeriesFnRef.current?.();
          }
        };

        const commitTurboCandleNow = (c: Candle, isNewBar: boolean) => {
          const series = seriesRef.current;
          if (!series) return;
          const nowPerf = performance.now();
          const isGold = isGoldSymbol(symbolRef.current);
          const bodyOnly = noWicksRef.current;
          const snappedClose = isNewBar
            ? c.close
            : stepTurboCandleClose(
                lastRenderedCloseRef.current,
                c.close,
                c.open,
                isGold ? 0.01 : 0.25
              );
          const displayHigh = bodyOnly
            ? Math.max(c.open, snappedClose)
            : Math.max(c.high, c.open, snappedClose);
          const displayLow = bodyOnly
            ? Math.min(c.open, snappedClose)
            : Math.min(c.low, c.open, snappedClose);

          if (
            !isNewBar &&
            snappedClose === lastRenderedCloseRef.current &&
            displayHigh === lastRenderedHighRef.current &&
            displayLow === lastRenderedLowRef.current
          ) {
            return;
          }

          if (smoothRafIdRef.current !== null && typeof window !== 'undefined') {
            window.cancelAnimationFrame(smoothRafIdRef.current);
            smoothRafIdRef.current = null;
          }
          lastDirectTurboCommitMsRef.current = nowPerf;
          lastRenderedTimeRef.current = c.time;
          lastRenderedCloseRef.current = snappedClose;
          lastRenderedHighRef.current = displayHigh;
          lastRenderedLowRef.current = displayLow;
          smoothDisplayedCloseRef.current = snappedClose;
          const isBull = computeCandlePolarity(
            c.open,
            snappedClose,
            smoothLastBullRef.current,
            0
          );
          smoothLastBullRef.current = isBull;
          const fillColor = isBull ? '#00E599' : '#FF2A55';
          const borderColor = isBull ? '#00FFAD' : '#FF3B65';

          mutableCandleUpdate.time = c.time as Time;
          mutableCandleUpdate.open = c.open;
          mutableCandleUpdate.high = displayHigh;
          mutableCandleUpdate.low = displayLow;
          mutableCandleUpdate.close = snappedClose;
          mutableCandleUpdate.color = fillColor;
          mutableCandleUpdate.borderColor = borderColor;
          mutableCandleUpdate.wickColor = bodyOnly ? 'transparent' : fillColor;

          try {
            series.update(mutableCandleUpdate);
            if (volumeSeriesRef.current && (isNewBar || nowPerf - lastVolumeSyncMsRef.current >= 250)) {
              lastVolumeSyncMsRef.current = nowPerf;
              mutableVolumeUpdate.time = c.time as Time;
              mutableVolumeUpdate.value = c.volume;
              mutableVolumeUpdate.color = isBull
                ? 'rgba(0, 229, 153, 0.22)'
                : 'rgba(255, 42, 85, 0.22)';
              volumeSeriesRef.current.update(mutableVolumeUpdate);
            }
            if (!isInspectingCrosshairRef.current && nowPerf - lastOhlcDomUpdateMsRef.current >= 33) {
              lastOhlcDomUpdateMsRef.current = nowPerf;
              updateOhlcHudDom(c);
            }
          } catch {
            syncFullSeriesFnRef.current?.(true);
          }
        };

        const scheduleTurboFrameUnlock = () => {
          if (turboFrameRafIdRef.current !== null || typeof window === 'undefined') return;
          turboFrameRafIdRef.current = window.requestAnimationFrame(() => {
            turboFrameRafIdRef.current = null;
            turboFrameLockedRef.current = false;
            const pending = turboPendingCandleRef.current;
            turboPendingCandleRef.current = null;
            if (pending) {
              commitTurboCandleNow(pending, pending.time !== lastRenderedTimeRef.current);
            }
          });
        };

        flushCandleDirectRef.current = (c: Candle) => {
          if (!seriesRef.current) return;
          if (c.time < lastRenderedTimeRef.current) {
            syncFullSeriesFnRef.current?.();
            return;
          }

          const stepSec = getTfSec(chartTfRef.current);

          // If more than 1 bar elapsed since the last rendered bar (e.g., background wake/sleep),
          // immediately repaint the full series so not a single intermediate candle is ever skipped
          if (chartTfRef.current === '1m' && lastRenderedTimeRef.current > 0 && c.time > lastRenderedTimeRef.current + stepSec) {
            syncFullSeriesFnRef.current?.();
            return;
          }

          // On a normal bar rollover, synchronously commit the finalized previous bar's true close
          // before advancing to the new bar so an unfinished rAF never freezes a bar early
          if (lastRenderedTimeRef.current > 0 && c.time > lastRenderedTimeRef.current) {
            const list = chartTfRef.current === '1m' ? allCandlesRef.current : subCandlesRef.current;
            if (list && list.length >= 2) {
              const prevBar = list[list.length - 2];
              if (prevBar.time === lastRenderedTimeRef.current) {
                const prevPrev = list.length >= 3 ? list[list.length - 3] : null;
                const prevOpen = noWicksRef.current && prevPrev ? prevPrev.close : prevBar.open;
                commitBarDirectly(prevBar, prevOpen);
              }
            }
          }

          // When tab is hidden/backgrounded, requestAnimationFrame is paused by browsers.
          // Commit synchronously right into Lightweight Charts AND flag a clean resync on focus return!
          if (typeof document !== 'undefined' && document.hidden) {
            needsFullSeriesResyncRef.current = true;
            smoothTargetCandleRef.current = { ...c };
            smoothDisplayedCloseRef.current = c.close;
            smoothLastBullRef.current = c.close >= c.open;
            commitBarDirectly(c);
            return;
          }

          const existing = smoothTargetCandleRef.current;
          const useMedian = renderModeRef.current !== 'turbo';
          if (!existing || existing.time !== c.time) {
            medianFilterRef.current.reset();
            const filteredClose = useMedian ? medianFilterRef.current.push(c.close) : c.close;
            smoothTargetCandleRef.current = { ...c, close: filteredClose };
            // Snap cleanly on new candle open
            smoothDisplayedCloseRef.current = filteredClose;
            smoothLastFrameMsRef.current = performance.now();
          } else {
            const filteredClose = useMedian ? medianFilterRef.current.push(c.close) : c.close;
            existing.open = c.open;
            existing.high = c.high;
            existing.low = c.low;
            existing.close = filteredClose;
            existing.volume = c.volume;
          }

          // TURBO 0ms Vsync-Leading Coalesced Commit:
          // First tick of each display frame commits IMMEDIATELY (0ms latency to next vsync).
          // Subsequent intra-frame bursts coalesce into ONE flush on the next rAF (5x-10x less CPU).
          const isNewBar = c.time !== lastRenderedTimeRef.current;
          if (renderModeRef.current === 'turbo') {
            if (isNewBar || !turboFrameLockedRef.current) {
              turboPendingCandleRef.current = null;
              turboFrameLockedRef.current = true;
              commitTurboCandleNow(c, isNewBar);
              scheduleTurboFrameUnlock();
            } else {
              mutablePendingTurboCandle.time = c.time;
              mutablePendingTurboCandle.open = c.open;
              mutablePendingTurboCandle.high = c.high;
              mutablePendingTurboCandle.low = c.low;
              mutablePendingTurboCandle.close = c.close;
              mutablePendingTurboCandle.volume = c.volume;
              turboPendingCandleRef.current = mutablePendingTurboCandle;
              scheduleTurboFrameUnlock();
            }
            return;
          }

          if (smoothRafIdRef.current === null && typeof window !== 'undefined') {
            smoothRafIdRef.current = window.requestAnimationFrame(renderSmoothedCandleFrame);
          }
        };

        const handleWakeResync = () => {
          if (typeof document !== 'undefined' && document.hidden) return;
          const latest = latestCandleRef.current;
          if (
            needsFullSeriesResyncRef.current ||
            (latest && latest.time > lastRenderedTimeRef.current)
          ) {
            needsFullSeriesResyncRef.current = false;
            syncFullSeriesFnRef.current?.(true);
          }
        };

        const markUserInteracted = () => {
          userInteractedRef.current = true;
        };

        if (typeof window !== 'undefined') {
          document.addEventListener('visibilitychange', handleWakeResync);
          window.addEventListener('focus', handleWakeResync);
          window.addEventListener('pageshow', handleWakeResync);
        }
        container.addEventListener('pointerdown', markUserInteracted, { passive: true });
        container.addEventListener('wheel', markUserInteracted, { passive: true });
        container.addEventListener('touchstart', markUserInteracted, { passive: true });

        const resizeObserver = new ResizeObserver((entries) => {
          if (!entries || entries.length === 0 || !chartRef.current || !container) return;
          const entry = entries[0];
          const width = Math.floor(entry.contentRect.width || container.clientWidth);
          const height = Math.floor(entry.contentRect.height || container.clientHeight);
          if (width > 50 && height > 50) {
            containerSizeRef.current = { width, height };
            chartRef.current.applyOptions({ width, height });
            drawLiquidityCanvasRef.current?.(true);
          }
        });

        resizeObserver.observe(container);

        return () => {
          if (rafDrawIdRef.current !== null && typeof window !== 'undefined') {
            window.cancelAnimationFrame(rafDrawIdRef.current);
            rafDrawIdRef.current = null;
          }
          if (smoothRafIdRef.current !== null && typeof window !== 'undefined') {
            window.cancelAnimationFrame(smoothRafIdRef.current);
            smoothRafIdRef.current = null;
          }
          if (turboFrameRafIdRef.current !== null && typeof window !== 'undefined') {
            window.cancelAnimationFrame(turboFrameRafIdRef.current);
            turboFrameRafIdRef.current = null;
          }
          if (syncPrimitive) {
            try {
              candlestickSeries.detachPrimitive(syncPrimitive);
            } catch {}
          }
          primitiveRequestUpdateRef.current = null;
          flushCandleDirectRef.current = null;
          drawLiquidityCanvasRef.current = null;
          resizeObserver.disconnect();
          container.removeEventListener('pointerdown', markUserInteracted);
          container.removeEventListener('wheel', markUserInteracted);
          container.removeEventListener('touchstart', markUserInteracted);
          if (typeof window !== 'undefined') {
            document.removeEventListener('visibilitychange', handleWakeResync);
            window.removeEventListener('focus', handleWakeResync);
            window.removeEventListener('pageshow', handleWakeResync);
          }
          chart.remove();
          chartRef.current = null;
          seriesRef.current = null;
          volumeSeriesRef.current = null;
        };
      }, []);

      return (
        <div
          data-testid="chart-viewport"
          className="relative w-full h-full flex flex-col bg-[#06080D] overflow-hidden select-none"
        >
          {/* 0ms Direct-DOM MultiBook/L1+L5+L20 GPU-Composited Order-Book Pressure Strip */}
          <div
            aria-hidden="true"
            className="w-full h-[3px] bg-rose-500/35 shrink-0 overflow-hidden z-20"
            title="Live Order-Book Bid vs Ask Pressure"
          >
            <div
              ref={bookGaugeFillRef}
              className="w-full h-full will-change-transform transition-transform duration-75 ease-out"
              style={{
                transform: 'scaleX(0.5)',
                transformOrigin: 'left center',
                backgroundColor: 'rgba(148, 163, 184, 0.55)',
              }}
            />
          </div>

          {/* Stacked Top-Left Overlay Bars (OHLCV + 0ms Alpha Micro-HUD + Optional Liquidity HUD — zero overlap) */}
          <div className="absolute top-2.5 left-2.5 right-2 sm:right-20 z-20 flex flex-col items-start gap-1.5 pointer-events-none">
          {/* Minimal Zero-Overhead Live Candle OHLCV Overlay + Ultra-Fast 1S/5S/15S/1M Switcher */}
          <div
            data-testid="chart-ohlc-bar"
            className="hidden sm:flex flex-wrap items-center gap-2 bg-[#0A0E17]/85 border border-white/10 rounded-md px-2 py-1 font-mono text-[11px] text-slate-400 pointer-events-none"
          >
            <span
              className={`font-extrabold tracking-wider ${
                isGoldSymbol(symbol) ? 'text-amber-400' : 'text-[#00E599]'
              }`}
            >
              {symbol === 'XAUUSDT'
                ? `XAU/USDT · ${chartTf.toUpperCase()}`
                : `BTC/USDT · ${chartTf.toUpperCase()}`}
            </span>
            <div
              role="group"
              aria-label="Chart Timeframe"
              className="pointer-events-auto flex items-center bg-[#05070B] border border-white/10 rounded p-0.5 gap-0.5"
            >
              {(['1s', '5s', '15s', '1m'] as const).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  data-testid={`tf-btn-${tf}`}
                  onClick={() => handleSelectChartTf(tf)}
                  className={`px-1.5 py-0.5 rounded text-[9.5px] font-extrabold uppercase transition-colors cursor-pointer ${
                    chartTf === tf
                      ? 'bg-[#FACC15] text-black'
                      : 'text-slate-400 hover:text-white hover:bg-white/10'
                  }`}
                  title={`Switch to ${tf.toUpperCase()} live candles`}
                >
                  {tf}
                </button>
              ))}
            </div>
            <span className="text-white/15">·</span>
            <span>
              O <strong ref={ohlcOpenRef} className="text-slate-200 tabular-nums">---</strong>
            </span>
            <span>
              H <strong ref={ohlcHighRef} className="text-slate-200 tabular-nums">---</strong>
            </span>
            <span>
              L <strong ref={ohlcLowRef} className="text-slate-200 tabular-nums">---</strong>
            </span>
            <span>
              C <strong ref={ohlcCloseRef} className="text-[#00E599] tabular-nums">---</strong>
            </span>
            <span className="text-white/15">·</span>
            <span>
              BODY <strong ref={ohlcBodyRef} className="text-[#00E599] tabular-nums">+$0.00</strong>
            </span>
            <span>
              RNG <strong ref={ohlcRangeRef} className="text-cyan-300 tabular-nums">$0.00</strong>
            </span>
            <span className="hidden lg:inline">
              VOL <strong ref={ohlcVolRef} className="text-slate-200 tabular-nums">0.00</strong>
            </span>
            <span
              ref={bookPressureRef}
              data-testid="chart-book-pressure"
              className="hidden xl:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300 font-bold text-[10px] tabular-nums"
            >
              BID 50%
            </span>
            <span
              ref={erBadgeRef}
              data-testid="chart-er-badge"
              className="hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300 font-bold text-[10px] tabular-nums"
            >
              ER --%
            </span>
            <span
              ref={syncBadgeRef}
              data-testid="chart-sync-badge"
              className="hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-400 font-bold text-[10px] tabular-nums"
            >
              SYNC 0/4
            </span>
            <span
              ref={preMoveBadgeRef}
              data-testid="chart-premove-badge"
              className="hidden"
            />
            <span
              ref={alphaHudRef}
              data-testid="chart-alpha-hud"
              className={
                isGoldSymbol(symbol)
                  ? 'hidden md:inline-flex items-center px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300 font-bold text-[10px] tabular-nums'
                  : 'hidden'
              }
            >
              {isGoldSymbol(symbol) ? 'ALPHA: SCAN' : ''}
            </span>
            {onToggleRenderMode && (
              <button
                type="button"
                data-testid="toggle-render-mode-btn"
                onClick={onToggleRenderMode}
                aria-pressed={renderMode === 'stable'}
                title="Cycle Render Mode: STABLE (Anti-Jump Lead) → SMOOTH → RAW 0ms (Hotkey: T)"
                className={`pointer-events-auto inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-extrabold tracking-wide transition-colors cursor-pointer ${
                  renderMode === 'stable'
                    ? 'bg-emerald-500/20 border-emerald-400/50 text-[#00E599] hover:bg-emerald-500/30'
                    : renderMode === 'smooth'
                    ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-300 hover:bg-cyan-500/30'
                    : 'bg-amber-500/20 border-amber-400/50 text-amber-300 hover:bg-amber-500/30'
                }`}
              >
                {renderMode === 'stable' ? 'STABLE' : renderMode === 'smooth' ? 'SMOOTH' : 'RAW 0ms'}
              </button>
            )}
            {onToggleGhostLine && (
              <button
                type="button"
                data-testid="toggle-ghost-line-btn"
                onClick={onToggleGhostLine}
                aria-pressed={showTradeRoyaleGhost}
                title="Toggle TradeRoyale 1.8s Lag Ghost Price Line (Hotkey: L)"
                className={`pointer-events-auto hidden md:inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-extrabold tracking-wide transition-colors cursor-pointer ${
                  showTradeRoyaleGhost
                    ? 'bg-amber-500/20 border-amber-400/50 text-amber-300 hover:bg-amber-500/30'
                    : 'bg-white/5 border-white/15 text-slate-400 hover:text-white hover:bg-white/10'
                }`}
              >
                GHOST
              </button>
            )}
            <button
              type="button"
              data-testid="toggle-no-wicks-btn"
              onClick={handleToggleNoWicks}
              aria-pressed={noWicks}
              title="Toggle clean wickless body-only candles (exact live Binance Futures price, zero noisy wicks)"
              className={`pointer-events-auto inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-extrabold tracking-wide transition-colors cursor-pointer ${
                noWicks
                  ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/30'
                  : 'bg-white/5 border-white/15 text-slate-300 hover:text-white hover:bg-white/10'
              }`}
            >
              {noWicks ? 'NO WICKS: ON' : 'WICKS'}
            </button>
            <button
              type="button"
              data-testid="toggle-free-y-btn"
              onClick={handleToggleFreeY}
              aria-pressed={freeYScale}
              title="Toggle Free 360° Pan (drag chart up/down/left/right freely) vs Auto Y-Scale"
              className={`pointer-events-auto inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-extrabold tracking-wide transition-colors cursor-pointer ${
                freeYScale
                  ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-300 hover:bg-cyan-500/30'
                  : 'bg-white/5 border-white/15 text-slate-300 hover:text-white hover:bg-white/10'
              }`}
            >
              {freeYScale ? 'FREE MOVE' : 'AUTO Y'}
            </button>
          </div>

          {/* 0ms Direct-DOM Live Gold Quant Microstructure & Active Trade Coach Strip */}
          {isGoldSymbol(symbol) && (
            <div
              data-testid="chart-quant-strip"
              className="hidden sm:flex flex-wrap items-center gap-1.5 font-mono text-[10px] pointer-events-none"
            >
              <span
                ref={mbBadgeRef}
                data-testid="chart-multibook-badge"
                className="px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-300 font-bold tabular-nums"
              >
                MB --
              </span>
              <span
                ref={whaleBadgeRef}
                data-testid="chart-whale-badge"
                className="px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-300 font-bold tabular-nums"
              >
                W10 $0k
              </span>
              <span
                ref={basisBadgeRef}
                data-testid="chart-basis-badge"
                className="px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-400 font-bold tabular-nums"
              >
                BZ 0.0σ
              </span>
              <span
                ref={upstreamBadgeRef}
                data-testid="chart-upstream-badge"
                className="px-1.5 py-0.5 rounded bg-[#0A0E17]/85 border border-white/10 text-slate-400 font-bold tabular-nums"
              >
                UPSTREAM: SYNC
              </span>
              <span
                ref={coachPillRef}
                data-testid="chart-trade-coach-pill"
                className="hidden"
              />
            </div>
          )}

          {/* Higher-Timeframe (1D, 1H, 15M, 5M) Gold Thermal Liquidity Heatmap & Sniper Entry HUD (GOLD XAU/USD ONLY) */}
          {hasLiquidityOverlay(symbol) && (
            <div
              data-testid="chart-liquidity-hud"
              className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] sm:text-[11px] pointer-events-none"
            >
              <div className="flex flex-wrap sm:flex-nowrap items-center gap-1 sm:gap-1.5 bg-[#080B11]/90 backdrop-blur-sm border border-yellow-400/30 rounded-md px-1.5 sm:px-2 py-0.5 sm:py-1 text-slate-300 shadow-lg pointer-events-auto max-w-full">
                <button
                  type="button"
                  onClick={onToggleLiquidity}
                  aria-pressed={showLiquidity}
                  data-testid="hud-liquidity-toggle"
                  className={`px-1.5 py-0.5 rounded font-extrabold text-[9.5px] sm:text-[10px] tracking-wider transition-colors cursor-pointer flex items-center gap-1 whitespace-nowrap shrink-0 ${
                    showLiquidity
                      ? 'bg-[#FACC15] text-black'
                      : 'bg-white/10 border border-white/20 text-slate-300 hover:text-white'
                  }`}
                  title="Toggle Gold Multi-Timeframe (1D / 1H / 15M / 5M) Liquidity Heatmap & Yellow Lines ON or OFF"
                >
                  <Flame className="w-3 h-3 shrink-0" />
                  <span className="sm:hidden">{showLiquidity ? 'MAP' : 'OFF'}</span>
                  <span className="hidden sm:inline">{showLiquidity ? 'HEATMAP: ON' : 'HEATMAP: OFF'}</span>
                </button>

                {showLiquidity && (
                  <>
                    {/* Multi-Timeframe Filter Segmented Control (ALL | 1D | 1H | 15M | 5M) */}
                    <div
                      role="group"
                      aria-label="Liquidity Timeframe Filter"
                      className="flex items-center bg-[#05070B] border border-white/10 rounded p-0.5 gap-0.5"
                    >
                      {(['ALL', '1D', '1H', '15M', '5M'] as const).map((tf) => (
                        <button
                          key={tf}
                          type="button"
                          data-testid={`liq-tf-${tf}`}
                          onClick={() => handleSelectTfFilter(tf)}
                          className={`px-1 sm:px-1.5 py-0.5 rounded text-[9px] font-extrabold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            tfFilter === tf
                              ? 'bg-amber-400/25 text-[#FACC15] border border-yellow-400/50'
                              : 'text-slate-400 hover:text-white'
                          }`}
                          title={
                            tf === 'ALL'
                              ? 'Show All Higher-Timeframe (1D, 1H, 15M, 5M) Liquidity Pools'
                              : `Filter for ${tf} Timeframe Liquidity Only`
                          }
                        >
                          {tf}
                        </button>
                      ))}
                    </div>

                    {/* XAUUSD Volume-Weighted Trapped-Participant Intensity Overlay Toggle */}
                    <button
                      type="button"
                      onClick={handleToggleVolOverlay}
                      aria-pressed={showVolOverlay}
                      data-testid="hud-vol-trap-toggle"
                      className={`px-1.5 py-0.5 rounded font-extrabold text-[9px] sm:text-[10px] tracking-wide transition-colors cursor-pointer flex items-center gap-1 whitespace-nowrap shrink-0 ${
                        showVolOverlay
                          ? 'bg-rose-500/20 border border-rose-400/55 text-rose-200 hover:bg-rose-500/30'
                          : 'bg-white/5 border border-white/15 text-slate-400 hover:text-white'
                      }`}
                      title="Toggle XAUUSD Volume-Weighted Trapped-Participant Intensity Overlay (Rose = Trapped Longs at BSL, Emerald = Trapped Shorts at SSL)"
                    >
                      <Layers className="w-3 h-3 shrink-0" />
                      <span className="sm:hidden">{showVolOverlay ? 'TRAP: ON' : 'TRAP: OFF'}</span>
                      <span className="hidden sm:inline">{showVolOverlay ? 'VOL TRAP: ON' : 'VOL TRAP: OFF'}</span>
                    </button>

                    <span className="hidden md:inline text-white/20">·</span>
                    <span className="hidden md:inline text-slate-400">
                      BSL{' '}
                      <strong className="text-[#FACC15] tabular-nums">
                        {hudLiquidity.nearestBsl
                          ? `$${hudLiquidity.nearestBsl.price.toFixed(2)}`
                          : '---'}
                      </strong>
                      {hudLiquidity.nearestBsl?.distanceUsd !== undefined && (
                        <span className="text-slate-500 ml-1 tabular-nums">
                          (+${Math.abs(hudLiquidity.nearestBsl.distanceUsd).toFixed(2)})
                        </span>
                      )}
                    </span>
                    <span className="hidden md:inline text-white/20">·</span>
                    <span className="hidden md:inline text-slate-400">
                      SSL{' '}
                      <strong className="text-[#FACC15] tabular-nums">
                        {hudLiquidity.nearestSsl
                          ? `$${hudLiquidity.nearestSsl.price.toFixed(2)}`
                          : '---'}
                      </strong>
                      {hudLiquidity.nearestSsl?.distanceUsd !== undefined && (
                        <span className="text-slate-500 ml-1 tabular-nums">
                          (-${Math.abs(hudLiquidity.nearestSsl.distanceUsd).toFixed(2)})
                        </span>
                      )}
                    </span>
                    <span className="hidden xl:inline text-white/20">·</span>
                    <span className="hidden xl:inline text-slate-400 tabular-nums">
                      ATR <strong className="text-slate-200">${(hudLiquidity.atr1m || 0.9).toFixed(2)}</strong>
                    </span>
                    {showVolOverlay && hudLiquidity.peakTrappedPool && (
                      <>
                        <span className="hidden 2xl:inline text-white/20">·</span>
                        <span
                          data-testid="hud-peak-trap"
                          className="hidden 2xl:inline text-slate-300 tabular-nums"
                        >
                          TRAP{' '}
                          <strong
                            className={
                              hudLiquidity.peakTrappedPool.trappedSide === 'LONGS'
                                ? 'text-rose-400'
                                : 'text-[#00E599]'
                            }
                          >
                            {hudLiquidity.peakTrappedPool.trappedSide === 'LONGS' ? 'L' : 'S'} $
                            {hudLiquidity.peakTrappedPool.price.toFixed(2)}
                          </strong>
                          <span className="text-amber-300 ml-1">
                            {(hudLiquidity.peakTrappedPool.volumeMultiple ?? 1).toFixed(1)}x (
                            {formatCompactUsd(hudLiquidity.peakTrappedPool.trappedNotionalUsd ?? 0)})
                          </span>
                        </span>
                      </>
                    )}
                    {onTriggerSweepDrill && (
                      <button
                        type="button"
                        data-testid="sweep-drill-btn"
                        onClick={onTriggerSweepDrill}
                        className="px-1.5 py-0.5 rounded bg-yellow-400/15 hover:bg-yellow-400/30 border border-yellow-400/45 text-[#FACC15] font-extrabold text-[9px] sm:text-[10px] tracking-wide transition-colors cursor-pointer flex items-center gap-1 whitespace-nowrap shrink-0"
                        title="Simulate an HTF Liquidity Sweep & Auto-Discover Next HTF Liquidity Pool"
                      >
                        <Crosshair className="w-3 h-3" />
                        <span>SWEEP</span>
                      </button>
                    )}
                  </>
                )}
              </div>

              {/* Pre-Sweep Magnet Approach Watch (Arms trader before Gold sweeps a high-heat pool) */}
              {showLiquidity && !hudLiquidity.activeSweep && hudLiquidity.approachingPool && (
                <div
                  data-testid="liquidity-approach-banner"
                  className={`flex items-center gap-1.5 rounded-md px-2 py-0.5 sm:py-1 font-bold text-[10px] sm:text-[11px] border pointer-events-auto whitespace-nowrap ${
                    hudLiquidity.approachingPool.urgency === 'IMMINENT'
                      ? 'bg-amber-950/90 border-[#FACC15] text-[#FEF08A]'
                      : 'bg-[#080B11]/90 border-amber-400/40 text-amber-200'
                  }`}
                >
                  <Target className="w-3 h-3 text-[#FACC15] shrink-0" />
                  <span>
                    {hudLiquidity.approachingPool.urgency === 'IMMINENT' ? 'IMMINENT' : 'MAGNET'}{' '}
                    ${hudLiquidity.approachingPool.distanceUsd.toFixed(2)} TO{' '}
                    {hudLiquidity.approachingPool.pool.side} @ $
                    {hudLiquidity.approachingPool.pool.price.toFixed(2)}
                  </span>
                  <span className="text-white/25">·</span>
                  <span
                    className={
                      hudLiquidity.approachingPool.expectedDirection === 'LONG'
                        ? 'text-[#00E599]'
                        : 'text-[#FF2A55]'
                    }
                  >
                    WATCH {hudLiquidity.approachingPool.expectedDirection}
                  </span>
                </div>
              )}

              {/* Active HTF Liquidity Sweep Sniper Entry Banner */}
              {showLiquidity && hudLiquidity.activeSweep && (
                <div
                  data-testid="liquidity-sweep-entry-banner"
                  className={`flex flex-wrap items-center gap-1.5 rounded-md px-2 py-1 font-extrabold text-[10px] sm:text-[11px] shadow-lg border pointer-events-auto ${
                    hudLiquidity.activeSweep.direction === 'LONG'
                      ? 'bg-emerald-950/95 border-[#00E599] text-[#00E599]'
                      : 'bg-rose-950/95 border-[#FF2A55] text-[#FF2A55]'
                  }`}
                >
                  <span className="text-black bg-[#FACC15] px-1 rounded text-[9.5px]">
                    {hudLiquidity.activeSweep.grade}
                  </span>
                  <span className="text-[#FACC15]">
                    [{hudLiquidity.activeSweep.timeframe}] {hudLiquidity.activeSweep.sweptSide} SWEPT
                  </span>
                  <span>→</span>
                  <span className="underline decoration-2">
                    {hudLiquidity.activeSweep.direction} $
                    {hudLiquidity.activeSweep.entryZoneLow.toFixed(2)}–$
                    {hudLiquidity.activeSweep.entryZoneHigh.toFixed(2)}
                  </span>
                  <span className="text-white/30">·</span>
                  <span className="text-rose-300">
                    SL ${hudLiquidity.activeSweep.stopLoss.toFixed(2)}
                  </span>
                  <span className="text-white/30">·</span>
                  <span className="text-emerald-300">
                    TP1 ${hudLiquidity.activeSweep.takeProfit1.toFixed(2)}
                  </span>
                  <span className="text-white/30">·</span>
                  <span className="text-[#FACC15]">
                    TP2 ${hudLiquidity.activeSweep.takeProfit2.toFixed(2)}
                  </span>
                  <span className="text-white/30">·</span>
                  <span className="text-white text-[10px]">
                    1:{hudLiquidity.activeSweep.riskReward.toFixed(1)} ({hudLiquidity.activeSweep.confidence}%)
                  </span>
                </div>
              )}
            </div>
          )}
          </div>

          {/* Mobile Compact Chart Controls (Timeframe + No-Wicks + Free Move) */}
          <div className="sm:hidden absolute top-2.5 left-2 z-20 flex items-center gap-1">
            <div className="flex items-center bg-[#0A0E17]/90 border border-white/15 rounded p-0.5 gap-0.5">
              {(['1s', '5s', '15s', '1m'] as const).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => handleSelectChartTf(tf)}
                  className={`px-1.5 py-0.5 rounded font-mono text-[9.5px] font-extrabold uppercase ${
                    chartTf === tf ? 'bg-[#FACC15] text-black' : 'text-slate-300'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
            <button
              type="button"
              data-testid="toggle-no-wicks-mobile-btn"
              onClick={handleToggleNoWicks}
              aria-pressed={noWicks}
              className={`px-2 py-0.5 rounded border font-mono text-[10px] font-extrabold tracking-wide backdrop-blur-sm transition-colors ${
                noWicks
                  ? 'bg-[#0A0E17]/90 border-emerald-400/50 text-emerald-300'
                  : 'bg-[#0A0E17]/90 border-white/15 text-slate-300'
              }`}
            >
              {noWicks ? 'NO WICKS: ON' : 'WICKS'}
            </button>
            <button
              type="button"
              data-testid="toggle-free-y-mobile-btn"
              onClick={handleToggleFreeY}
              aria-pressed={freeYScale}
              className={`px-2 py-0.5 rounded border font-mono text-[10px] font-extrabold tracking-wide backdrop-blur-sm transition-colors ${
                freeYScale
                  ? 'bg-[#0A0E17]/90 border-cyan-400/50 text-cyan-300'
                  : 'bg-[#0A0E17]/90 border-white/15 text-slate-300'
              }`}
            >
              {freeYScale ? 'FREE MOVE' : 'AUTO Y'}
            </button>
          </div>

          {/* Mobile 0ms Active Trade Coach Pill */}
          <div ref={mobileCoachPillRef} className="hidden" />

          {/* Non-Intrusive Jump-to-Live Pill (Only shown when user scrolled away from live candle) */}
          <button
            ref={jumpLiveBtnRef}
            type="button"
            data-testid="jump-live-btn"
            onClick={handleJumpToLive}
            style={{ display: 'none' }}
            title="Jump back to live candle (keeps your current zoom)"
            className="absolute bottom-9 right-18 z-20 items-center gap-1 px-2.5 py-1 rounded-md bg-[#0A0E17]/95 border border-cyan-400/40 text-cyan-300 hover:bg-cyan-500/20 font-mono text-[10px] font-extrabold tracking-wider shadow-lg cursor-pointer transition-colors"
          >
            <span>LIVE ⟫</span>
          </button>

          {/* Synchronized 2D Canvas Overlay for Crisp HTF Yellow Liquidity Rays (mounted only when enabled) */}
          {hasLiquidityOverlay(symbol) && (
            <canvas
              ref={liquidityCanvasRef}
              data-testid="liquidity-overlay-canvas"
              className="absolute inset-0 w-full h-full z-15 pointer-events-none"
            />
          )}

          <div ref={chartContainerRef} className="w-full flex-1 h-full z-10 touch-none" />
        </div>
      );
    }
  )
);

ChartContainer.displayName = 'ChartContainer';

