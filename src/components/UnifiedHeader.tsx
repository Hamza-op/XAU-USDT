import { forwardRef, memo, useImperativeHandle, useRef } from 'react';
import {
  ActiveTradeCoach,
  AlphaRegime,
  hasLiquidityOverlay,
  isGoldSymbol,
  MarketSymbol,
  SignalState,
  TerminalConfig,
} from '../types/terminal';
import { formatFastUsdPrice } from '../utils/engine';
import {
  Sliders,
  Activity,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  Maximize2,
  ZoomIn,
  RefreshCw,
  Volume2,
  VolumeX,
} from 'lucide-react';

export interface UnifiedHeaderRef {
  updateInstantReadout: (price: number, gap: number, latencyMs: number) => void;
  updateCountdown: (candleCountdownSec: number, closingSide: 'bull' | 'bear' | 'neutral') => void;
  updateEdgeTelemetry?: (edgeUsd: number, activePeers: number, totalPeers: number, isDivergence: boolean) => void;
  updateTradeCoach?: (coach: ActiveTradeCoach | null) => void;
}

function formatRegimeBadge(regime?: AlphaRegime): string | null {
  switch (regime) {
    case 'UPSTREAM_LEAD':
      return 'UPSTREAM LEAD';
    case 'BOOK_PRESSURE':
      return 'BOOK PRESSURE';
    case 'WHALE_BREAKOUT':
      return 'WHALE BREAKOUT';
    case 'WALL_EATER':
      return 'WALL EATER';
    case 'SWEEP_REVERSAL':
      return '5M SWEEP REJ';
    case 'BLOWOFF_FADE':
      return 'BLOWOFF FADE';
    case 'BOOK_FLIP_EXIT':
      return 'BOOK FLIP EXIT';
    case 'TRAIL_EXIT':
      return 'TRAIL EXIT';
    default:
      return null;
  }
}

interface UnifiedHeaderProps {
  currentPrice: number;
  candleCountdownSec: number;
  closingSide: 'bull' | 'bear' | 'neutral';
  signalState: SignalState;
  config: TerminalConfig;
  exchangeLatencyMs: number;
  spotConnected: boolean;
  futuresConnected: boolean;
  isSimulated: boolean;
  zoomMode: '15m' | '60m';
  onSelectMarket: (symbol: MarketSymbol) => void;
  onToggleZoomMode: () => void;
  onFitChart: () => void;
  onReconnectStream: () => void;
  onToggleLiquidity: () => void;
  onToggleAudio?: () => void;
  audioAlerts?: boolean;
  workerActive?: boolean;
  onToggleDrawer: () => void;
  isDrawerOpen: boolean;
}

export const UnifiedHeader = memo(
  forwardRef<UnifiedHeaderRef, UnifiedHeaderProps>(
    (
      {
        currentPrice,
        candleCountdownSec,
        closingSide,
        signalState,
        config,
        exchangeLatencyMs,
        spotConnected,
        futuresConnected,
        isSimulated,
        zoomMode,
        onSelectMarket,
        onToggleZoomMode,
        onFitChart,
        onReconnectStream,
        onToggleLiquidity,
        onToggleAudio,
        audioAlerts = false,
        workerActive = false,
        onToggleDrawer,
        isDrawerOpen,
      },
      ref
    ) => {
      const priceSpanRef = useRef<HTMLSpanElement>(null);
      const gapSpanRef = useRef<HTMLSpanElement>(null);
      const edgeSpanRef = useRef<HTMLSpanElement>(null);
      const latencySpanRef = useRef<HTMLSpanElement>(null);
      const coachActiveSpanRef = useRef<HTMLSpanElement>(null);
      const neutralCoachSpanRef = useRef<HTMLSpanElement>(null);
      const countdownWrapRef = useRef<HTMLDivElement>(null);
      const countdownTextRef = useRef<HTMLSpanElement>(null);
      const closingSideRef = useRef<HTMLSpanElement>(null);
      const liveFastPriceRef = useRef<number>(currentPrice);
      const liveFastGapRef = useRef<number>(signalState.unpricedGap);
      const liveFastLatencyRef = useRef<number>(exchangeLatencyMs);
      const lastPriceStrRef = useRef<string>('');
      const lastGapStrRef = useRef<string>('');
      const lastGapSignRef = useRef<number>(99);
      const lastLatencyRef = useRef<number>(-1);
      const lastLatencyTierRef = useRef<number>(-1);
      const lastClosingUiRef = useRef<boolean>(false);
      const lastCoachStrRef = useRef<string>('');

      if (currentPrice > 0 && liveFastPriceRef.current === 0) {
        liveFastPriceRef.current = currentPrice;
      }

      // 0ms Direct DOM Fast-Path: updates price, gap, latency, and 1M clock without React reconciliation
      useImperativeHandle(ref, () => ({
        updateInstantReadout: (price: number, gap: number, latencyMs: number) => {
          if (price > 0) {
            liveFastPriceRef.current = price;
            if (priceSpanRef.current) {
              const formatted = formatFastUsdPrice(price);
              if (formatted !== lastPriceStrRef.current) {
                lastPriceStrRef.current = formatted;
                priceSpanRef.current.textContent = formatted;
              }
            }
          }
          liveFastGapRef.current = gap;
          if (gapSpanRef.current) {
            const sign = gap >= 0 ? '+' : '-';
            const gapStr = `${sign}$${Math.abs(gap).toFixed(2)}`;
            if (gapStr !== lastGapStrRef.current) {
              lastGapStrRef.current = gapStr;
              gapSpanRef.current.textContent = gapStr;
            }
            const signState = gap > 0 ? 1 : gap < 0 ? -1 : 0;
            if (signState !== lastGapSignRef.current) {
              lastGapSignRef.current = signState;
              gapSpanRef.current.className = `font-bold tabular-nums ${
                signState > 0 ? 'text-emerald-400' : signState < 0 ? 'text-rose-400' : 'text-slate-300'
              }`;
            }
          }
          if (latencyMs > 0) {
            const roundedLat = Math.round(latencyMs);
            liveFastLatencyRef.current = roundedLat;
            if (latencySpanRef.current) {
              if (roundedLat !== lastLatencyRef.current) {
                lastLatencyRef.current = roundedLat;
                latencySpanRef.current.textContent = `${roundedLat}ms`;
              }
              const tier = roundedLat <= 95 ? 0 : roundedLat <= 160 ? 1 : 2;
              if (tier !== lastLatencyTierRef.current) {
                lastLatencyTierRef.current = tier;
                latencySpanRef.current.className = `font-bold tabular-nums ${
                  tier === 0 ? 'text-[#10B981]' : tier === 1 ? 'text-cyan-300' : 'text-amber-300'
                }`;
              }
            }
          }
        },
        updateCountdown: (sec: number, side: 'bull' | 'bear' | 'neutral') => {
          const closing = sec <= 5.0;
          const formatted = closing
            ? sec.toFixed(1).padStart(4, '0')
            : Math.min(59, Math.ceil(sec)).toString().padStart(2, '0');
          if (countdownTextRef.current) {
            countdownTextRef.current.textContent = `00:${formatted}`;
          }
          if (countdownWrapRef.current && closing !== lastClosingUiRef.current) {
            lastClosingUiRef.current = closing;
            countdownWrapRef.current.className = `hidden sm:flex px-2 py-0.5 rounded text-[11px] font-bold tracking-wider transition-colors items-center gap-1.5 whitespace-nowrap shrink-0 ${
              closing
                ? 'bg-cyan-950/90 border border-[#00E5FF] text-[#00E5FF]'
                : 'bg-white/5 border border-white/10 text-slate-300'
            }`;
          }
          if (closingSideRef.current) {
            if (closing && side !== 'neutral') {
              closingSideRef.current.textContent =
                side === 'bull' ? '· BULL CLOSE' : '· BEAR CLOSE';
              closingSideRef.current.className = `text-[10px] font-extrabold uppercase ${
                side === 'bull' ? 'text-[#10B981]' : 'text-[#F43F5E]'
              }`;
            } else if (closingSideRef.current.textContent !== '') {
              closingSideRef.current.textContent = '';
            }
          }
        },
        updateEdgeTelemetry: (edgeUsd: number, activePeers: number, totalPeers: number, isDivergence: boolean) => {
          if (edgeSpanRef.current) {
            const sign = edgeUsd >= 0 ? '+' : '-';
            edgeSpanRef.current.textContent = `EDGE ${sign}$${Math.abs(edgeUsd).toFixed(2)} · ${
              isDivergence ? `DIV ${activePeers}/${totalPeers}` : `${activePeers}/${totalPeers} SYNC`
            }`;
            edgeSpanRef.current.className = isDivergence
              ? 'text-[10px] font-bold text-amber-300 tabular-nums'
              : activePeers >= 2
              ? 'text-[10px] font-bold text-cyan-300 tabular-nums'
              : 'text-[10px] text-slate-400 tabular-nums';
          }
        },
        updateTradeCoach: (coach: ActiveTradeCoach | null) => {
          if (!coach) {
            if (lastCoachStrRef.current !== 'HIDDEN') {
              lastCoachStrRef.current = 'HIDDEN';
              if (coachActiveSpanRef.current) coachActiveSpanRef.current.textContent = '';
              if (neutralCoachSpanRef.current) neutralCoachSpanRef.current.className = 'hidden';
            }
            return;
          }
          const pnlSign = coach.pnlUsd >= 0 ? '+' : '-';
          const pnlTxt = `${pnlSign}$${Math.abs(coach.pnlUsd).toFixed(2)}`;
          const activeTxt = ` · ${pnlTxt}`;
          const neutralTxt = `${coach.direction} ${pnlTxt} ${coach.shouldExit ? 'EXIT' : 'HOLD'}`;
          const key = `${neutralTxt}|${coach.shouldExit ? 1 : 0}|${coach.pnlUsd >= 0 ? 1 : -1}`;
          if (key === lastCoachStrRef.current) return;
          lastCoachStrRef.current = key;
          if (coachActiveSpanRef.current) {
            coachActiveSpanRef.current.textContent = activeTxt;
          }
          if (neutralCoachSpanRef.current) {
            neutralCoachSpanRef.current.textContent = neutralTxt;
            neutralCoachSpanRef.current.className = coach.shouldExit
              ? 'px-1.5 py-0.5 rounded bg-amber-500 text-black font-extrabold text-[10px] tabular-nums'
              : coach.pnlUsd >= 0
              ? 'px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-[#00E599] font-extrabold text-[10px] tabular-nums'
              : 'px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold text-[10px] tabular-nums';
          }
        },
      }));

      const { type, unpricedGap, regime, exitReason, activeTradeCoach } = signalState;
      const regimeBadge = formatRegimeBadge(regime);
      const coachPnlText = activeTradeCoach
        ? ` · ${activeTradeCoach.pnlUsd >= 0 ? '+' : '-'}$${Math.abs(activeTradeCoach.pnlUsd).toFixed(2)}`
        : '';
      const isClosing = candleCountdownSec <= 5.0;
      const formattedSec = isClosing
        ? candleCountdownSec.toFixed(1).padStart(4, '0')
        : Math.min(59, Math.ceil(candleCountdownSec)).toString().padStart(2, '0');

      const isLong = type === 'LONG';
      const isShort = type === 'SHORT';
      const isTakeProfit = type === 'TAKE_PROFIT';
      const isFakeout = type === 'FAKEOUT';

      const displayPrice = liveFastPriceRef.current > 0 ? liveFastPriceRef.current : currentPrice;
      const displayGap = liveFastPriceRef.current > 0 ? liveFastGapRef.current : unpricedGap;
      const gapSign = displayGap >= 0 ? '+' : '-';
      const formattedGap = `${gapSign}$${Math.abs(displayGap).toFixed(2)}`;
      const isStreamLive = spotConnected || futuresConnected;
      const isGold = isGoldSymbol(config.symbol);
      const showLiqControls = hasLiquidityOverlay(config.symbol);
      const isBtc = config.symbol === 'BTCUSDT';
      const isXauUsdt = config.symbol === 'XAUUSDT';

    return (
      <header className="w-full bg-[#080B11] border-b border-white/10 px-2 sm:px-3 h-10 flex items-center justify-between gap-1.5 sm:gap-2 text-xs font-mono shrink-0 select-none z-20 overflow-x-auto no-scrollbar">
        {/* Left: Two-Option Fastest Market Switcher (Main XAU/USDT + BTC/USDT), Live Price, and 1M Clock */}
        <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
          {/* 2-Option Fast Market Switcher */}
          <div
            role="group"
            aria-label="Market Selector"
            className="flex items-center bg-[#04060A] border border-white/10 rounded-md p-0.5 gap-0.5 shrink-0"
          >
            <button
              type="button"
              onClick={() => onSelectMarket('XAUUSDT')}
              aria-pressed={isXauUsdt}
              data-testid="market-btn-xauusdt"
              className={`px-1.5 sm:px-2 py-0.5 rounded text-[10px] sm:text-[11px] font-extrabold tracking-wide transition-all flex items-center gap-1 sm:gap-1.5 whitespace-nowrap shrink-0 ${
                isXauUsdt
                  ? 'bg-[#FACC15] text-black shadow-[0_0_12px_rgba(250,204,21,0.45)]'
                  : 'text-yellow-300/85 hover:text-yellow-200 hover:bg-yellow-500/10'
              }`}
              title="Main XAU/USDT Fast & Stable 1-Minute Chart (Hotkey: 1 or G)"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  isXauUsdt
                    ? isSimulated
                      ? 'bg-amber-800'
                      : isStreamLive
                      ? 'bg-black'
                      : 'bg-rose-600'
                    : 'bg-yellow-400/60'
                }`}
              />
              <span>XAU/USDT</span>
            </button>

            <button
              type="button"
              onClick={() => onSelectMarket('BTCUSDT')}
              aria-pressed={isBtc}
              data-testid="market-btn-btcusdt"
              className={`px-1.5 sm:px-2 py-0.5 rounded text-[10px] sm:text-[11px] font-extrabold tracking-wide transition-all flex items-center gap-1 sm:gap-1.5 whitespace-nowrap shrink-0 ${
                isBtc
                  ? 'bg-[#10B981] text-black shadow-[0_0_10px_rgba(16,185,129,0.35)]'
                  : 'text-slate-400 hover:text-white hover:bg-white/5'
              }`}
              title="Switch to BTC/USDT Fast & Stable 1-Minute Chart (Hotkey: 2)"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  isBtc
                    ? isSimulated
                      ? 'bg-amber-700'
                      : isStreamLive
                      ? 'bg-black'
                      : 'bg-rose-600'
                    : 'bg-slate-600'
                }`}
              />
              <span>BTC/USDT</span>
            </button>
          </div>

          <div className="flex items-center gap-1 whitespace-nowrap shrink-0">
            <span
              ref={priceSpanRef}
              data-testid="live-price-readout"
              className={`text-xs sm:text-sm font-bold tabular-nums ${
                isGold ? 'text-amber-300' : 'text-slate-100'
              }`}
            >
              {formatFastUsdPrice(displayPrice)}
            </span>
          </div>

          {/* 1M Candle Close Sniper Timer (:55 to :00 highlight + closing pressure) */}
          <div
            ref={countdownWrapRef}
            data-testid="candle-countdown"
            className={`hidden sm:flex px-2 py-0.5 rounded text-[11px] font-bold tracking-wider transition-colors items-center gap-1.5 whitespace-nowrap shrink-0 ${
              isClosing
                ? 'bg-cyan-950/90 border border-[#00E5FF] text-[#00E5FF]'
                : 'bg-white/5 border border-white/10 text-slate-300'
            }`}
            title="1-Minute Candle Close Countdown (Highlights final 5s with Book Pressure)"
          >
            <span>
              1M:{' '}
              <span ref={countdownTextRef} className="tabular-nums">
                00:{formattedSec}
              </span>
            </span>
            <span
              ref={closingSideRef}
              className={`text-[10px] font-extrabold uppercase ${
                closingSide === 'bull' ? 'text-[#10B981]' : 'text-[#F43F5E]'
              }`}
            >
              {isClosing && closingSide !== 'neutral'
                ? closingSide === 'bull'
                  ? '· BULL CLOSE'
                  : '· BEAR CLOSE'
                : ''}
            </span>
          </div>
        </div>

        {/* Center: Rapid Reaction Signal Readout (Desktop/Tablet inline; Mobile uses full-screen border flash + HUD banner) */}
        <div className="hidden sm:flex items-center justify-center min-w-0">
          {isLong ? (
            <div
              data-testid="signal-banner"
              className="flex items-center gap-2 px-3 py-1 rounded-md bg-[#10B981] text-black font-extrabold text-xs tracking-wider shadow-[0_0_16px_rgba(16,185,129,0.7)] whitespace-nowrap shrink-0"
            >
              <TrendingUp className="w-4 h-4 stroke-[3]" />
              {regimeBadge && (
                <span className="px-1.5 py-0.5 rounded bg-black/85 text-[#00E599] text-[10px] font-black tracking-wider">
                  {regimeBadge}
                </span>
              )}
              <span>
                CLICK LONG NOW {formattedGap}
                {signalState.convictionScore ? ` · ${signalState.convictionScore}%` : ''}
                {signalState.activePeerVenues ? ` · ${signalState.confirmingVenues ?? 0}/${signalState.activePeerVenues}` : ''}
                <span ref={coachActiveSpanRef} className="tabular-nums">
                  {coachPnlText}
                </span>
              </span>
            </div>
          ) : isShort ? (
            <div
              data-testid="signal-banner"
              className="flex items-center gap-2 px-3 py-1 rounded-md bg-[#F43F5E] text-white font-extrabold text-xs tracking-wider shadow-[0_0_16px_rgba(244,63,94,0.7)] whitespace-nowrap shrink-0"
            >
              <TrendingDown className="w-4 h-4 stroke-[3]" />
              {regimeBadge && (
                <span className="px-1.5 py-0.5 rounded bg-black/75 text-rose-200 text-[10px] font-black tracking-wider">
                  {regimeBadge}
                </span>
              )}
              <span>
                CLICK SHORT NOW {formattedGap}
                {signalState.convictionScore ? ` · ${signalState.convictionScore}%` : ''}
                {signalState.activePeerVenues ? ` · ${signalState.confirmingVenues ?? 0}/${signalState.activePeerVenues}` : ''}
                <span ref={coachActiveSpanRef} className="tabular-nums">
                  {coachPnlText}
                </span>
              </span>
            </div>
          ) : isTakeProfit ? (
            <div
              data-testid="signal-banner"
              className="flex items-center gap-2 px-3 py-1 rounded-md bg-[#F59E0B] text-black font-extrabold text-xs tracking-wider shadow-[0_0_16px_rgba(245,158,11,0.7)] whitespace-nowrap shrink-0"
            >
              <AlertTriangle className="w-4 h-4 stroke-[3]" />
              <span>
                {regime === 'BOOK_FLIP_EXIT'
                  ? 'BOOK FLIP EXIT'
                  : regime === 'TRAIL_EXIT'
                  ? 'TRAIL EXIT'
                  : 'MOMENTUM DYING — TAKE PROFIT'}
                {activeTradeCoach
                  ? ` · ${activeTradeCoach.pnlUsd >= 0 ? '+' : '-'}$${Math.abs(activeTradeCoach.pnlUsd).toFixed(2)}`
                  : ''}
                {exitReason ? ` · ${exitReason}` : ''}
              </span>
            </div>
          ) : isFakeout ? (
            <div
              data-testid="signal-banner"
              className="flex items-center gap-2 px-2.5 py-1 rounded-md bg-amber-950/80 border border-amber-400/60 text-amber-300 font-extrabold text-xs tracking-wider whitespace-nowrap shrink-0"
            >
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
              <span>{signalState.message || `FAKEOUT SHIELD ${formattedGap}`}</span>
            </div>
          ) : (
            <div
              data-testid="signal-banner"
              className="hidden sm:flex items-center gap-2 text-slate-400 text-xs whitespace-nowrap shrink-0"
            >
              <span className="text-[11px] text-slate-400">
                {config.lagSeconds === 0 ? 'ZERO DELAY' : `LAG -${config.lagSeconds.toFixed(1)}s`}
              </span>
              <span aria-hidden="true">·</span>
              <span
                ref={gapSpanRef}
                className={`font-bold tabular-nums ${
                  unpricedGap > 0
                    ? 'text-emerald-400'
                    : unpricedGap < 0
                    ? 'text-rose-400'
                    : 'text-slate-300'
                }`}
              >
                {formattedGap}
              </span>
              <span aria-hidden="true">·</span>
              <span ref={edgeSpanRef} className="text-[10px] text-slate-400 tabular-nums">
                ±${isGold ? config.gapThreshold.toFixed(1) : config.gapThreshold.toFixed(0)}
              </span>
              <span
                ref={neutralCoachSpanRef}
                className={
                  activeTradeCoach
                    ? activeTradeCoach.shouldExit
                      ? 'px-1.5 py-0.5 rounded bg-amber-500 text-black font-extrabold text-[10px] tabular-nums'
                      : activeTradeCoach.pnlUsd >= 0
                      ? 'px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-[#00E599] font-extrabold text-[10px] tabular-nums'
                      : 'px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 text-[#FF2A55] font-extrabold text-[10px] tabular-nums'
                    : 'hidden'
                }
              >
                {activeTradeCoach
                  ? `${activeTradeCoach.direction} ${activeTradeCoach.pnlUsd >= 0 ? '+' : '-'}$${Math.abs(activeTradeCoach.pnlUsd).toFixed(2)} ${activeTradeCoach.shouldExit ? 'EXIT' : 'HOLD'}`
                  : ''}
              </span>
            </div>
          )}
        </div>

        {/* Right: Latency, Stream Re-Sync, Chart Zoom, and Radar Drawer Trigger */}
        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          {/* Latency */}
          <div
            className="hidden lg:flex items-center gap-1 text-[11px] text-slate-400 whitespace-nowrap shrink-0"
            title="Calibrated One-Way Exchange Wire Latency (Tokyo ws-fapi Synced)"
          >
            <Activity className="w-3 h-3 text-cyan-400" />
            <span
              ref={latencySpanRef}
              className={`font-bold tabular-nums ${
                exchangeLatencyMs <= 0
                  ? 'text-slate-400'
                  : exchangeLatencyMs <= 95
                  ? 'text-[#10B981]'
                  : exchangeLatencyMs <= 160
                  ? 'text-cyan-300'
                  : 'text-amber-300'
              }`}
            >
              {exchangeLatencyMs > 0 ? `${Math.round(exchangeLatencyMs)}ms` : '--ms'}
            </span>
            {workerActive && (
              <span className="text-[9px] font-bold text-cyan-400/80 ml-0.5">WKR</span>
            )}
          </div>

          {/* Sub-10ms Web Audio Sniper Cues Toggle */}
          {onToggleAudio && (
            <button
              type="button"
              data-testid="toggle-audio-btn"
              onClick={onToggleAudio}
              aria-pressed={audioAlerts}
              className={`hidden sm:flex px-2 py-1 rounded border text-[10px] font-bold transition-colors items-center gap-1 whitespace-nowrap shrink-0 ${
                audioAlerts
                  ? 'bg-emerald-500/20 border-emerald-400/50 text-[#00E599]'
                  : 'bg-white/5 border-white/10 text-slate-400 hover:text-white hover:bg-white/10'
              }`}
              title="Toggle Sub-10ms Audio Sniper Cues (Hotkey: M)"
            >
              {audioAlerts ? <Volume2 className="w-3 h-3" /> : <VolumeX className="w-3 h-3" />}
              <span>{audioAlerts ? 'AUDIO' : 'MUTE'}</span>
            </button>
          )}

          {/* Instant Stream Reconnect / Resync */}
          <button
            type="button"
            onClick={onReconnectStream}
            className="hidden sm:flex px-2 py-1 rounded bg-white/5 border border-white/10 text-[10px] font-bold text-slate-300 hover:text-white hover:bg-white/10 transition-colors items-center gap-1 whitespace-nowrap shrink-0"
            title="Force Fresh WebSocket & Historical Candle Sync"
            aria-label="Reconnect Stream"
          >
            <RefreshCw className="w-3 h-3 text-[#10B981]" />
            <span>SYNC</span>
          </button>

          {/* Yellow Liquidity Heatmap ON/OFF Toggle (GOLD XAU/USD Only) */}
          {showLiqControls && (
            <button
              type="button"
              onClick={onToggleLiquidity}
              aria-pressed={config.showLiquidity !== false}
              data-testid="gold-liquidity-toggle"
              className={`hidden sm:flex px-2 py-1 rounded border text-[10px] font-extrabold transition-colors items-center gap-1.5 whitespace-nowrap shrink-0 ${
                config.showLiquidity !== false
                  ? 'bg-[#FACC15] border-[#FACC15] text-black shadow-[0_0_10px_rgba(250,204,21,0.35)]'
                  : 'bg-white/5 border-white/15 text-slate-400 hover:text-white'
              }`}
              title="Turn Gold (XAU/USD) Liquidity Heatmap & Yellow Lines ON or OFF"
            >
              <span
                className={`inline-block w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full ${
                  config.showLiquidity !== false ? 'bg-black' : 'bg-slate-500'
                }`}
              />
              <span>{config.showLiquidity !== false ? 'LIQ: ON' : 'LIQ: OFF'}</span>
            </button>
          )}

          {/* Chart Wick Zoom & Auto-Fit Controls */}
          <div className="hidden md:flex items-center bg-white/5 border border-white/10 rounded p-0.5 whitespace-nowrap shrink-0">
            <button
              type="button"
              onClick={onToggleZoomMode}
              className={`px-1.5 py-0.5 rounded text-[10px] font-bold transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 ${
                zoomMode === '15m'
                  ? 'bg-[#00E5FF]/20 text-[#00E5FF]'
                  : 'text-slate-300 hover:text-white hover:bg-white/10'
              }`}
              title="Toggle 15-Minute Zoom vs 60-Minute View (Hotkey: Z)"
              aria-label="Toggle 15m Zoom"
            >
              <ZoomIn className="w-3 h-3" />
              <span>{zoomMode === '15m' ? '15M ZOOM' : '60M VIEW'}</span>
            </button>
            <button
              type="button"
              onClick={onFitChart}
              className="p-1 rounded text-slate-300 hover:text-white hover:bg-white/10 transition-colors"
              title="Re-Center & Auto-Fit 60m Chart (Hotkey: C or Double-Click)"
              aria-label="Re-Center Chart"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
          </div>

          {/* Radar & Tuning Drawer Toggle */}
          <button
            type="button"
            data-testid="toggle-radar-btn"
            onClick={onToggleDrawer}
            className={`px-2 sm:px-2.5 py-1 rounded border text-[10px] sm:text-[11px] font-bold flex items-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
              isDrawerOpen
                ? 'bg-[#00E5FF]/20 border-[#00E5FF] text-[#00E5FF]'
                : 'bg-white/5 border-white/10 text-slate-200 hover:text-white hover:border-white/25'
            }`}
            title="Open Arena Radar & Lag Calibrator (Hotkey: R)"
            aria-expanded={isDrawerOpen}
          >
            <Sliders className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
            <span>RADAR</span>
          </button>
        </div>
      </header>
    );
  })
);

UnifiedHeader.displayName = 'UnifiedHeader';
