import React, { memo, useEffect, useState } from 'react';
import {
  hasLiquidityOverlay,
  isGoldSymbol,
  TerminalConfig,
  SignalState,
  TelemetryState,
  UpstreamLeadVenue,
} from '../types/terminal';
import { formatCompactUsd, getMarketPreset } from '../utils/engine';
import {
  Zap,
  Clock,
  Sliders,
  ChevronDown,
  ChevronUp,
  X,
  ShieldAlert,
  Radio,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  Crosshair,
  Flame,
  Layers,
  Target,
} from 'lucide-react';

interface RightTelemetryPanelProps {
  config: TerminalConfig;
  onChangeConfig: (newConfig: Partial<TerminalConfig>) => void;
  signalState: SignalState;
  telemetry: TelemetryState;
  upstreamConnected?: Partial<Record<UpstreamLeadVenue, boolean>>;
  swissquoteProxyUrl?: string;
  onChangeSwissquoteProxyUrl?: (url: string) => void;
  onTriggerImpulse: (direction: 'long' | 'short' | 'take_profit') => void;
  onTriggerSweepDrill?: () => void;
  onToggleSimulation: (enabled: boolean) => void;
  onResetSession?: () => void;
  onClose: () => void;
}

export const RightTelemetryPanel: React.FC<RightTelemetryPanelProps> = memo(({
  config,
  onChangeConfig,
  signalState,
  telemetry,
  upstreamConnected,
  swissquoteProxyUrl = '',
  onChangeSwissquoteProxyUrl,
  onTriggerImpulse,
  onTriggerSweepDrill,
  onToggleSimulation,
  onResetSession,
  onClose,
}) => {
  const {
    net3sDelta,
    spot3sDelta,
    futures3sDelta,
    buyAggressionPct,
    sellAggressionPct,
    isFakeoutRisk,
  } = signalState;
  const {
    trailPrices,
    tps,
    fps,
    exchangeLatencyMs,
    spotConnected,
    futuresConnected,
    isSimulated,
    bidImbalancePct,
    closingSide,
    futuresBasis,
    liquidity,
  } = telemetry;

  const [showSliders, setShowSliders] = useState(true);
  const [proxyDraft, setProxyDraft] = useState(swissquoteProxyUrl);
  useEffect(() => {
    setProxyDraft(swissquoteProxyUrl);
  }, [swissquoteProxyUrl]);
  const preset = getMarketPreset(config.symbol);
  const isGold = isGoldSymbol(config.symbol);
  const showLiqControls = hasLiquidityOverlay(config.symbol);
  const micro = telemetry.microstructure;
  const mbScore = Math.round(micro?.multiBookScore ?? 0);
  const ofiCks3s = Math.round(micro?.ofiCks3s ?? micro?.ofiScore ?? 0);
  const whale10s = micro?.whaleCvd10s ?? 0;
  const whale5s = micro?.whaleCvd5s ?? 0;
  const wallDir = micro?.wallEaterDirection ?? 'NEUTRAL';
  const indexPrice = micro?.indexPrice ?? 0;
  const basisUsd = micro?.basisUsd ?? 0;
  const basisZ30m = micro?.basisZ30m ?? 0;
  const activeSweep5m = micro?.activeSweep5m ?? null;
  const upstreamLead = micro?.upstreamLead;
  const coach = signalState.activeTradeCoach ?? micro?.activeTradeCoach ?? null;
  const priceMove60s = micro?.priceMove60s ?? 0;

  const formatDelta = (val: number) =>
    val >= 0 ? `+$${(val / 1000).toFixed(1)}k` : `-$${(Math.abs(val) / 1000).toFixed(1)}k`;

  const trailEntries: { label: string; seconds: number; price: number }[] = [
    { label: '1.0s', seconds: 1.0, price: trailPrices.s1 },
    { label: '2.0s', seconds: 2.0, price: trailPrices.s2 },
    { label: '3.0s', seconds: 3.0, price: trailPrices.s3 },
    { label: '5.0s', seconds: 5.0, price: trailPrices.s5 },
  ];

  return (
    <div className="w-full h-full flex flex-col gap-2.5 font-mono text-xs overflow-y-auto pr-0.5 select-none">
      {/* Top Header with Hard Reset & Close Button */}
      <div className="flex items-center justify-between text-slate-400 pb-1.5 border-b border-white/10 shrink-0">
        <span className="text-[11px] font-bold tracking-wider uppercase flex items-center gap-1.5 text-white">
          <Zap className="w-3.5 h-3.5 text-amber-400" />
          ARENA RADAR & TELEMETRY
        </span>
        <div className="flex items-center gap-1">
          {onResetSession && (
            <button
              type="button"
              onClick={onResetSession}
              className="px-1.5 py-0.5 rounded bg-white/5 hover:bg-rose-500/20 border border-white/10 hover:border-rose-500/40 text-[9px] font-bold text-slate-300 hover:text-rose-300 transition-colors"
              title="Hard Reset Session & Clear Cached Settings"
            >
              HARD RESET
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-white/10 text-slate-400 hover:text-white transition-colors"
            title="Close Radar Panel (Hotkey: R)"
            aria-label="Close panel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* STREAM HEALTH & FEED SOURCE SWITCHER */}
      <div className="bg-[#0C1017] border border-white/10 rounded-xl p-2.5 flex flex-col gap-2 shrink-0">
        <div className="flex items-center justify-between text-[10px] text-slate-400">
          <span className="font-bold text-slate-200 flex items-center gap-1.5">
            <Radio className="w-3 h-3 text-cyan-400" />
            PRIMARY FEED SOURCE
          </span>
          <span className="tabular-nums text-slate-400">
            {tps} TPS · {Math.round(fps)} FPS · {exchangeLatencyMs > 0 ? `${Math.round(exchangeLatencyMs)}ms` : '--ms'}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-1 bg-[#06080D] p-1 rounded-lg border border-white/10">
          <button
            type="button"
            onClick={() => onChangeConfig({ activeFeed: 'spot' })}
            className={`py-1.5 px-2 rounded text-[10px] font-bold transition-colors whitespace-nowrap shrink-0 ${
              config.activeFeed === 'spot'
                ? 'bg-[#10B981] text-black'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            SPOT ({spotConnected ? 'ONLINE' : 'SYNCING'})
          </button>
          <button
            type="button"
            onClick={() => onChangeConfig({ activeFeed: 'futures' })}
            className={`py-1.5 px-2 rounded text-[10px] font-bold transition-colors whitespace-nowrap shrink-0 ${
              config.activeFeed === 'futures'
                ? 'bg-[#00E5FF] text-black'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            PERP LEAD ({futuresConnected ? 'ONLINE' : 'SYNCING'})
          </button>
        </div>

        <div className="flex items-center justify-between text-[10px] text-slate-400 px-0.5">
          <span>PERP vs SPOT BASIS:</span>
          <span
            className={`font-bold tabular-nums ${
              futuresBasis >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {futuresBasis >= 0 ? '+' : '-'}${Math.abs(futuresBasis).toFixed(2)}
          </span>
        </div>

        {isGold && (
          <div
            data-testid="radar-ecmp-race"
            className="flex items-center justify-between text-[9.5px] text-slate-400 px-0.5 pt-1 border-t border-white/5 tabular-nums"
          >
            <span>ECMP PORT RACE:</span>
            <span className="font-bold text-cyan-300">
              {telemetry.workerActive ? 'WKR' : 'MAIN'} · 3x BOOK + D5/D20/MARK ·{' '}
              {exchangeLatencyMs > 0 ? `${Math.round(exchangeLatencyMs)}ms` : 'SYNC'}
            </span>
          </div>
        )}
      </div>

      {/* 3S WHALE CVD AGGRESSION & BOOK IMBALANCE */}
      <div className="bg-[#0C1017] border border-white/10 rounded-xl p-3 flex flex-col gap-2 shrink-0">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-bold text-slate-300 uppercase tracking-wider">
            3S ORDER FLOW CVD
          </span>
          <span
            className={`font-black text-sm tabular-nums ${
              net3sDelta >= 0 ? 'text-[#10B981]' : 'text-[#F43F5E]'
            }`}
          >
            {formatDelta(net3sDelta)}
          </span>
        </div>

        {/* Tug-of-war meter */}
        <div className="flex flex-col gap-1.5">
          <div className="w-full h-2.5 bg-[#06080D] rounded-full overflow-hidden flex border border-white/10 p-0.5">
            <div
              className="h-full bg-[#10B981] rounded-l-full"
              style={{ width: `${Math.max(5, Math.min(95, buyAggressionPct))}%` }}
            />
            <div
              className="h-full bg-[#F43F5E] rounded-r-full"
              style={{ width: `${Math.max(5, Math.min(95, sellAggressionPct))}%` }}
            />
          </div>

          <div className="flex items-center justify-between text-[11px] font-bold tabular-nums">
            <span className="text-emerald-400">{buyAggressionPct.toFixed(0)}% BUY TAKER</span>
            <span className="text-rose-400">{sellAggressionPct.toFixed(0)}% SELL TAKER</span>
          </div>
        </div>

        {/* Spot vs Perp Futures Delta Breakdown */}
        <div className="flex items-center justify-between text-[10px] text-slate-400 pt-1 border-t border-white/5 tabular-nums">
          <span>
            SPOT 3S:{' '}
            <strong className={spot3sDelta >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
              {formatDelta(spot3sDelta)}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            PERP 3S:{' '}
            <strong className={futures3sDelta >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
              {formatDelta(futures3sDelta)}
            </strong>
          </span>
        </div>

        {/* Top-of-book Closing Pressure */}
        <div className="flex items-center justify-between text-[10px] text-slate-400 tabular-nums">
          <span>BOOK IMBALANCE:</span>
          <span
            className={`font-bold ${
              closingSide === 'bull'
                ? 'text-[#10B981]'
                : closingSide === 'bear'
                ? 'text-[#F43F5E]'
                : 'text-slate-300'
            }`}
          >
            {bidImbalancePct.toFixed(0)}% BID / {(100 - bidImbalancePct).toFixed(0)}% ASK
          </span>
        </div>

        {isFakeoutRisk ? (
            <div className="flex items-center justify-center gap-1.5 px-2 py-1 rounded-md bg-yellow-500/10 border border-yellow-500/30 text-yellow-300 text-[10px] font-bold">
              <ShieldAlert className="w-3 h-3 text-yellow-400 shrink-0" />
              <span>{signalState.message.startsWith('FAKEOUT') ? signalState.message : 'LOW VOLUME / FAKEOUT RISK'}</span>
            </div>
          ) : (
            <div className="flex items-center justify-between text-[10px] text-slate-400 pt-0.5">
              <span>VOLUME FILTER:</span>
              <span className="text-emerald-400 font-bold">WHALE CONFIRMED</span>
            </div>
          )}
      </div>

      {/* MULTI-VENUE GOLD ORACLE & ANTI-FAKEOUT SHIELD (XAU/USDT) */}
      {isGold && (
        <>
          {/* QUANT ALPHA ENGINE: MULTIBOOK, CKS OFI, WHALE CVD, WALL EATER & INDEX BASIS Z */}
          <div
            data-testid="radar-gold-alpha"
            className="bg-[#0C1017] border border-emerald-500/25 rounded-xl p-2.5 flex flex-col gap-2 shrink-0"
          >
            <div className="flex items-center justify-between text-[10px]">
              <span className="font-bold text-[#00E599] uppercase tracking-wider flex items-center gap-1.5">
                <Zap className="w-3 h-3 text-[#00E599]" />
                GOLD ALPHA TELEMETRY
              </span>
              <span
                className={`font-extrabold text-[9px] px-1.5 py-0.5 rounded ${
                  micro?.alphaRegime && micro.alphaRegime !== 'NEUTRAL'
                    ? 'bg-emerald-500/20 text-[#00E599]'
                    : 'bg-white/5 text-slate-400'
                }`}
              >
                {micro?.alphaRegime && micro.alphaRegime !== 'NEUTRAL'
                  ? micro.alphaRegime.replace(/_/g, ' ')
                  : 'SCANNING'}
              </span>
            </div>

            {coach && (
              <div
                className={`flex items-center justify-between px-2 py-1 rounded border text-[10px] font-extrabold tabular-nums ${
                  coach.shouldExit
                    ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                    : coach.pnlUsd >= 0
                    ? 'bg-emerald-950/50 border-[#00E599]/50 text-[#00E599]'
                    : 'bg-rose-950/50 border-[#FF2A55]/50 text-[#FF2A55]'
                }`}
              >
                <span>
                  COACH {coach.direction} @ ${coach.entryPrice.toFixed(2)} ({coach.ageSec.toFixed(0)}s)
                </span>
                <span>
                  {coach.pnlUsd >= 0 ? '+' : '-'}${Math.abs(coach.pnlUsd).toFixed(2)} ·{' '}
                  {coach.shouldExit ? 'EXIT' : 'HOLD'}
                </span>
              </div>
            )}

            {/* MULTI-BOOK (L1+L5+L20) Bar */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[10px] tabular-nums">
                <span className="text-slate-400 font-bold">MULTI-BOOK (L1+L5+L20)</span>
                <span
                  className={`font-extrabold ${
                    mbScore >= 35
                      ? 'text-[#00E599]'
                      : mbScore <= -35
                      ? 'text-[#FF2A55]'
                      : 'text-slate-200'
                  }`}
                >
                  {mbScore >= 0 ? '+' : ''}
                  {mbScore}
                </span>
              </div>
              <div className="relative w-full h-2 bg-[#06080D] rounded-full overflow-hidden border border-white/10">
                <div className="absolute left-1/2 top-0 bottom-0 w-px bg-white/25 z-10" />
                <div
                  className={`h-full transition-all duration-75 ${
                    mbScore >= 0 ? 'bg-[#00E599]' : 'bg-[#FF2A55]'
                  }`}
                  style={{
                    width: `${Math.max(4, Math.min(96, (mbScore + 100) / 2))}%`,
                  }}
                />
              </div>
              <div className="flex items-center justify-between text-[9px] text-slate-400 tabular-nums">
                <span>L5: {((micro?.l5Imb ?? 0) * 100).toFixed(0)}%</span>
                <span>L20: {((micro?.l20Imb ?? 0) * 100).toFixed(0)}%</span>
                <span>60S: {priceMove60s >= 0 ? '+' : '-'}${Math.abs(priceMove60s).toFixed(2)}</span>
              </div>
            </div>

            {/* CKS OFI (3S) Bar */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[10px] tabular-nums">
                <span className="text-slate-400 font-bold">CKS OFI (3S)</span>
                <span
                  className={`font-extrabold ${
                    ofiCks3s >= 35
                      ? 'text-[#00E599]'
                      : ofiCks3s <= -35
                      ? 'text-[#FF2A55]'
                      : 'text-slate-200'
                  }`}
                >
                  {ofiCks3s >= 0 ? '+' : ''}
                  {ofiCks3s}
                </span>
              </div>
              <div className="w-full h-2 bg-[#06080D] rounded-full overflow-hidden border border-white/10">
                <div
                  className={`h-full transition-all duration-75 ${
                    ofiCks3s >= 0 ? 'bg-cyan-400' : 'bg-rose-400'
                  }`}
                  style={{
                    width: `${Math.max(4, Math.min(96, (ofiCks3s + 100) / 2))}%`,
                  }}
                />
              </div>
            </div>

            {/* WHALE CVD (10S) & WALL EATER */}
            <div className="grid grid-cols-2 gap-1.5 text-[10px] tabular-nums">
              <div className="bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex flex-col gap-0.5">
                <span className="text-slate-400 text-[9px]">WHALE CVD (10S)</span>
                <strong
                  className={
                    whale10s >= 75000
                      ? 'text-[#00E599]'
                      : whale10s <= -75000
                      ? 'text-[#FF2A55]'
                      : whale10s >= 0
                      ? 'text-emerald-300'
                      : 'text-rose-300'
                  }
                >
                  {formatDelta(whale10s)}
                </strong>
                <span className="text-[8.5px] text-slate-500">5S: {formatDelta(whale5s)}</span>
              </div>
              <div className="bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex flex-col gap-0.5">
                <span className="text-slate-400 text-[9px]">WALL EATER</span>
                <strong
                  className={
                    wallDir === 'LONG'
                      ? 'text-[#00E599]'
                      : wallDir === 'SHORT'
                      ? 'text-[#FF2A55]'
                      : 'text-slate-300'
                  }
                >
                  {wallDir === 'NEUTRAL' ? 'BALANCED' : `EAT → ${wallDir}`}
                </strong>
                <span className="text-[8.5px] text-slate-500">
                  {activeSweep5m
                    ? `5M ${activeSweep5m.direction} $${activeSweep5m.sweptLevel.toFixed(2)}`
                    : '5M SWEEP: CLEAR'}
                </span>
              </div>
            </div>

            {/* PERP vs INDEX BASIS Z */}
            <div className="bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex items-center justify-between text-[10px] tabular-nums">
              <span className="text-slate-400 font-bold">PERP vs INDEX BASIS Z</span>
              <span className="flex items-center gap-1.5">
                <span className="text-slate-300">
                  {indexPrice > 0 ? `$${indexPrice.toFixed(2)}` : '---'}
                </span>
                <span className={basisUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  ({basisUsd >= 0 ? '+' : '-'}${Math.abs(basisUsd).toFixed(2)})
                </span>
                <strong
                  className={
                    Math.abs(basisZ30m) >= 1.2 ? 'text-amber-300' : 'text-cyan-300'
                  }
                >
                  {basisZ30m >= 0 ? '+' : ''}
                  {basisZ30m.toFixed(2)}σ
                </strong>
              </span>
            </div>
          </div>

          {/* UPSTREAM FX/DEX LEADERS & OPTIONAL SWISSQUOTE PROXY */}
          <div
            data-testid="radar-upstream-leaders"
            className="bg-[#0C1017] border border-indigo-400/25 rounded-xl p-2.5 flex flex-col gap-2 shrink-0"
          >
            <div className="flex items-center justify-between text-[10px]">
              <span className="font-bold text-indigo-300 uppercase tracking-wider flex items-center gap-1.5">
                <Radio className="w-3 h-3 text-indigo-400" />
                UPSTREAM FX/DEX LEADERS
              </span>
              {upstreamLead && upstreamLead.direction !== 'NEUTRAL' ? (
                <span
                  className={`font-extrabold text-[9px] px-1.5 py-0.5 rounded tabular-nums ${
                    upstreamLead.direction === 'LONG'
                      ? 'bg-[#00E599]/20 text-[#00E599]'
                      : 'bg-[#FF2A55]/20 text-[#FF2A55]'
                  }`}
                >
                  {upstreamLead.venue.toUpperCase()} {upstreamLead.direction} ({upstreamLead.confidence}%)
                </span>
              ) : (
                <span className="text-[9px] text-slate-400 font-bold">STANDBY</span>
              )}
            </div>

            <div className="flex flex-col gap-1">
              {(
                [
                  { id: 'extended', label: 'Extended XAU-USD', tag: 'WS DIRECT' },
                  { id: 'lighter', label: 'Lighter XAU', tag: 'WS DIRECT' },
                  {
                    id: 'swissquote',
                    label: 'Swissquote FX',
                    tag: swissquoteProxyUrl ? 'PROXY' : 'OPTIONAL',
                  },
                ] as const
              ).map((item) => {
                const conn = Boolean(upstreamConnected?.[item.id]);
                const isActiveLead =
                  upstreamLead &&
                  upstreamLead.direction !== 'NEUTRAL' &&
                  upstreamLead.venue === item.id;
                return (
                  <div
                    key={item.id}
                    className="flex items-center justify-between text-[10px] px-1.5 py-1 rounded bg-[#06080D] border border-white/[0.06] tabular-nums"
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          conn
                            ? 'bg-[#00E599]'
                            : item.id === 'swissquote' && !swissquoteProxyUrl
                            ? 'bg-slate-600'
                            : 'bg-amber-400'
                        }`}
                      />
                      <span className="text-slate-200 font-bold truncate">{item.label}</span>
                    </span>
                    <span className="flex items-center gap-1.5 shrink-0">
                      {isActiveLead ? (
                        <strong
                          className={
                            upstreamLead.direction === 'LONG' ? 'text-[#00E599]' : 'text-[#FF2A55]'
                          }
                        >
                          {upstreamLead.direction === 'LONG' ? '▲' : '▼'}{' '}
                          {upstreamLead.divUsd >= 0 ? '+' : '-'}$
                          {Math.abs(upstreamLead.divUsd).toFixed(2)}
                        </strong>
                      ) : (
                        <span className="text-[9px] text-slate-400">
                          {conn ? 'ONLINE' : item.tag}
                        </span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>

            {onChangeSwissquoteProxyUrl && (
              <div className="flex flex-col gap-1 pt-1 border-t border-white/5">
                <label
                  htmlFor="swissquote-proxy-input"
                  className="text-[9px] text-slate-400 font-bold uppercase"
                >
                  Swissquote FX Proxy URL (Optional CORS/SSE Worker)
                </label>
                <div className="flex items-center gap-1">
                  <input
                    id="swissquote-proxy-input"
                    data-testid="swissquote-proxy-input"
                    type="url"
                    value={proxyDraft}
                    onChange={(e) => setProxyDraft(e.target.value)}
                    onBlur={() => {
                      if (proxyDraft.trim() !== swissquoteProxyUrl) {
                        onChangeSwissquoteProxyUrl(proxyDraft);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        onChangeSwissquoteProxyUrl(proxyDraft);
                      }
                    }}
                    placeholder="https://your-worker.workers.dev/xau"
                    className="flex-1 min-w-0 bg-[#06080D] border border-white/15 rounded px-2 py-1 text-[10px] text-white placeholder:text-slate-600 focus:outline-none focus:border-cyan-400"
                  />
                  <button
                    type="button"
                    onClick={() => onChangeSwissquoteProxyUrl(proxyDraft)}
                    className="px-2 py-1 rounded bg-cyan-500/20 border border-cyan-400/40 text-cyan-300 hover:bg-cyan-500/30 text-[9px] font-bold shrink-0"
                  >
                    SET
                  </button>
                  {swissquoteProxyUrl && (
                    <button
                      type="button"
                      onClick={() => {
                        setProxyDraft('');
                        onChangeSwissquoteProxyUrl('');
                      }}
                      className="px-1.5 py-1 rounded bg-white/5 border border-white/10 text-slate-400 hover:text-white text-[9px] font-bold shrink-0"
                    >
                      CLR
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          <div
            data-testid="radar-multi-venue-oracle"
            className="bg-[#0C1017] border border-cyan-500/25 rounded-xl p-2.5 flex flex-col gap-2 shrink-0"
          >
            <div className="flex items-center justify-between text-[10px]">
              <span className="font-bold text-cyan-300 uppercase tracking-wider flex items-center gap-1.5">
                <Radio className="w-3 h-3 text-cyan-400" />
                MULTI-VENUE GOLD ORACLE
              </span>
              <span className="tabular-nums font-bold text-slate-300">
                {telemetry.microstructure?.consensus.activePeerCount ?? 0}/
                {telemetry.microstructure?.consensus.totalPeerCount ?? 4} PEERS
              </span>
            </div>

            <div className="flex flex-col gap-1">
              {(telemetry.microstructure?.consensus.venues || []).map((v) => (
                <div
                  key={v.id}
                  className="flex items-center justify-between text-[10px] tabular-nums px-1.5 py-1 rounded bg-[#06080D] border border-white/[0.06]"
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        v.connected && !v.isStale
                          ? 'bg-[#00E599]'
                          : v.connected
                          ? 'bg-amber-400'
                          : 'bg-rose-500'
                      }`}
                    />
                    <span className="text-slate-200 font-bold truncate">{v.label}</span>
                  </span>
                  <span className="flex items-center gap-2 shrink-0">
                    <span className="text-slate-400 text-[9px]">{v.hz}Hz</span>
                    <span className="text-white font-bold">
                      {v.mid > 0 ? `$${v.mid.toFixed(2)}` : '---'}
                    </span>
                    <span
                      className={`text-[9px] font-bold w-11 text-right ${
                        v.deltaVsBinance > 0.05
                          ? 'text-emerald-400'
                          : v.deltaVsBinance < -0.05
                          ? 'text-rose-400'
                          : 'text-slate-400'
                      }`}
                    >
                      {v.id === 'binance'
                        ? 'PRIM'
                        : v.mid > 0
                        ? `${v.deltaVsBinance >= 0 ? '+' : '-'}$${Math.abs(v.deltaVsBinance).toFixed(2)}`
                        : '--'}
                    </span>
                  </span>
                </div>
              ))}
            </div>

            {telemetry.microstructure && (
              <div className="flex items-center justify-between text-[10px] text-slate-400 pt-0.5 border-t border-white/5 tabular-nums">
                <span>FAIR VALUE LEAD:</span>
                <strong
                  className={
                    telemetry.microstructure.consensus.leadDeltaUsd > 0.05
                      ? 'text-emerald-400'
                      : telemetry.microstructure.consensus.leadDeltaUsd < -0.05
                      ? 'text-rose-400'
                      : 'text-slate-200'
                  }
                >
                  ${telemetry.microstructure.consensus.fairValuePrice.toFixed(2)} (
                  {telemetry.microstructure.consensus.leadDeltaUsd >= 0 ? '+' : '-'}$
                  {Math.abs(telemetry.microstructure.consensus.leadDeltaUsd).toFixed(2)})
                </strong>
              </div>
            )}
          </div>

          <div
            data-testid="radar-anti-fakeout-shield"
            className="bg-[#0C1017] border border-amber-400/25 rounded-xl p-2.5 flex flex-col gap-2 shrink-0"
          >
            <div className="flex items-center justify-between text-[10px]">
              <span className="font-bold text-amber-300 uppercase tracking-wider flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                GOLD ANTI-FAKEOUT SHIELD
              </span>
              <button
                type="button"
                onClick={() =>
                  onChangeConfig({ antiFakeoutShield: config.antiFakeoutShield === false })
                }
                className={`px-2 py-0.5 rounded text-[9px] font-extrabold transition-colors ${
                  config.antiFakeoutShield !== false
                    ? 'bg-[#10B981] text-black'
                    : 'bg-[#06080D] border border-white/15 text-slate-400'
                }`}
              >
                {config.antiFakeoutShield !== false ? 'SHIELD ON' : 'OFF'}
              </button>
            </div>

            {telemetry.microstructure && (
              <div className="grid grid-cols-2 gap-1.5 text-[10px] tabular-nums">
                <div className="bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex items-center justify-between">
                  <span className="text-slate-400">ER (2S):</span>
                  <strong
                    className={
                      telemetry.microstructure.efficiencyRatio >= 0.55
                        ? 'text-[#00E599]'
                        : telemetry.microstructure.efficiencyRatio < 0.42
                        ? 'text-amber-300'
                        : 'text-slate-200'
                    }
                  >
                    {Math.round(telemetry.microstructure.efficiencyRatio * 100)}%
                  </strong>
                </div>
                <div className="bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex items-center justify-between">
                  <span className="text-slate-400">L5 OFI:</span>
                  <strong
                    className={
                      telemetry.microstructure.ofiScore > 15
                        ? 'text-[#00E599]'
                        : telemetry.microstructure.ofiScore < -15
                        ? 'text-[#FF2A55]'
                        : 'text-slate-200'
                    }
                  >
                    {telemetry.microstructure.ofiScore >= 0 ? '+' : ''}
                    {telemetry.microstructure.ofiScore}
                  </strong>
                </div>
                <div className="bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex items-center justify-between">
                  <span className="text-slate-400">1M ATR:</span>
                  <strong className="text-slate-100">
                    ${telemetry.microstructure.atr1m.toFixed(2)} ({telemetry.microstructure.volatilityRegime})
                  </strong>
                </div>
                <div className="bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex items-center justify-between">
                  <span className="text-slate-400">GATE:</span>
                  <strong className="text-cyan-300">
                    ±${telemetry.microstructure.effectiveThreshold.toFixed(2)}
                  </strong>
                </div>
                {telemetry.microstructure.preMoveLead && (
                  <div className="col-span-2 bg-[#06080D] border border-white/[0.06] rounded p-1.5 flex items-center justify-between">
                    <span className="text-slate-400">PRE-MOVE VECTOR:</span>
                    <strong
                      className={
                        telemetry.microstructure.preMoveLead.direction === 'LONG'
                          ? 'text-[#00E599]'
                          : telemetry.microstructure.preMoveLead.direction === 'SHORT'
                          ? 'text-[#FF2A55]'
                          : 'text-slate-300'
                      }
                    >
                      {telemetry.microstructure.preMoveLead.direction === 'NEUTRAL'
                        ? 'BALANCED'
                        : `LEAD ${telemetry.microstructure.preMoveLead.direction === 'LONG' ? '▲' : '▼'} ${telemetry.microstructure.preMoveLead.strength}% · ${telemetry.microstructure.preMoveLead.reason}`}
                    </strong>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-2 gap-1.5 text-[9px] font-bold">
              <button
                type="button"
                onClick={() => {
                  const cur = config.renderMode || 'turbo';
                  const next = cur === 'stable' ? 'smooth' : cur === 'smooth' ? 'turbo' : 'stable';
                  onChangeConfig({ renderMode: next });
                }}
                className={`py-1 px-2 rounded border transition-colors ${
                  (config.renderMode || 'turbo') === 'stable'
                    ? 'bg-emerald-500/20 border-emerald-400/50 text-[#00E599]'
                    : config.renderMode === 'smooth'
                    ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-300'
                    : 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                }`}
              >
                {(config.renderMode || 'turbo') === 'stable'
                  ? 'RENDER: STABLE'
                  : config.renderMode === 'smooth'
                  ? 'RENDER: SMOOTH'
                  : 'RENDER: RAW 0ms'}
              </button>
              <button
                type="button"
                onClick={() =>
                  onChangeConfig({
                    adaptiveAtrThreshold: config.adaptiveAtrThreshold === false,
                  })
                }
                className={`py-1 px-2 rounded border transition-colors ${
                  config.adaptiveAtrThreshold !== false
                    ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-300'
                    : 'bg-[#06080D] border-white/10 text-slate-400'
                }`}
              >
                {config.adaptiveAtrThreshold !== false ? 'ADAPTIVE ATR: ON' : 'ADAPTIVE ATR: OFF'}
              </button>
              <button
                type="button"
                onClick={() =>
                  onChangeConfig({
                    showTradeRoyaleGhost: config.showTradeRoyaleGhost === false,
                  })
                }
                className={`py-1 px-2 rounded border transition-colors ${
                  config.showTradeRoyaleGhost !== false
                    ? 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                    : 'bg-[#06080D] border-white/10 text-slate-400'
                }`}
              >
                {config.showTradeRoyaleGhost !== false ? 'TR GHOST: ON' : 'TR GHOST: OFF'}
              </button>
              <button
                type="button"
                onClick={() =>
                  onChangeConfig({ audioAlerts: !(config.audioAlerts === true) })
                }
                className={`py-1 px-2 rounded border transition-colors ${
                  config.audioAlerts
                    ? 'bg-emerald-500/20 border-emerald-400/50 text-[#00E599]'
                    : 'bg-[#06080D] border-white/10 text-slate-400'
                }`}
              >
                {config.audioAlerts ? 'AUDIO CUES: ON' : 'AUDIO CUES: OFF'}
              </button>
            </div>
          </div>
        </>
      )}

      {/* LIQUIDITY HEATMAP & SWEEP SNIPER ENTRY MATRIX (GOLD XAU/USD ONLY) */}
      {showLiqControls && (
      <div className="bg-[#0C1017] border border-yellow-400/25 rounded-lg p-3 flex flex-col gap-2.5 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-bold tracking-wider uppercase flex items-center gap-1.5 text-[#FACC15]">
            <Flame className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            GOLD LIQUIDITY HEATMAP
          </span>
          <div className="flex items-center gap-1">
            {onTriggerSweepDrill && config.showLiquidity !== false && (
              <button
                type="button"
                onClick={onTriggerSweepDrill}
                className="px-1.5 py-0.5 rounded bg-yellow-400/15 hover:bg-yellow-400/30 border border-yellow-400/45 text-[#FACC15] text-[9px] font-extrabold tracking-wide transition-colors flex items-center gap-1 whitespace-nowrap shrink-0"
                title="Test HTF Liquidity Sweep & Auto-Discover Next HTF Liquidity Pool"
              >
                <Crosshair className="w-2.5 h-2.5" />
                <span>SWEEP DRILL</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onChangeConfig({ showLiquidity: config.showLiquidity === false })}
              className={`px-2 py-0.5 rounded text-[9px] font-extrabold transition-colors whitespace-nowrap shrink-0 ${
                config.showLiquidity !== false
                  ? 'bg-[#FACC15] text-black'
                  : 'bg-[#06080D] border border-white/15 text-slate-400 hover:text-white'
              }`}
            >
              {config.showLiquidity !== false ? 'ON' : 'OFF'}
            </button>
          </div>
        </div>

        {/* Volatility & Draw-on-Liquidity Summary Row */}
        <div className="flex items-center justify-between text-[10px] text-slate-400 border-y border-white/[0.06] py-1.5 tabular-nums">
          <span>
            1M ATR <strong className="text-slate-100">${(liquidity?.atr1m || 0.9).toFixed(2)}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            DRAW{' '}
            <strong
              className={
                liquidity?.bias === 'BULLISH'
                  ? 'text-[#00E599]'
                  : liquidity?.bias === 'BEARISH'
                  ? 'text-[#FF2A55]'
                  : 'text-slate-300'
              }
            >
              {liquidity?.bias || 'NEUTRAL'}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span className="text-[#FACC15] font-bold">{liquidity?.pools.length || 0} POOLS</span>
        </div>

        {/* Peak Trapped Participants Pocket (XAUUSD Volume-Weighted Overlay) */}
        {liquidity?.peakTrappedPool && (
          <div
            data-testid="radar-peak-trap"
            className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded border text-[9.5px] tabular-nums ${
              liquidity.peakTrappedPool.trappedSide === 'LONGS'
                ? 'bg-rose-950/35 border-rose-500/35'
                : 'bg-emerald-950/35 border-emerald-500/35'
            }`}
          >
            <span className="flex items-center gap-1.5 min-w-0">
              <Layers
                className={`w-3 h-3 shrink-0 ${
                  liquidity.peakTrappedPool.trappedSide === 'LONGS'
                    ? 'text-rose-400'
                    : 'text-[#00E599]'
                }`}
              />
              <span
                className={`font-extrabold truncate ${
                  liquidity.peakTrappedPool.trappedSide === 'LONGS'
                    ? 'text-rose-300'
                    : 'text-emerald-300'
                }`}
              >
                {liquidity.peakTrappedPool.whaleTrapped ? 'WHALE' : 'PEAK'} TRAPPED{' '}
                {liquidity.peakTrappedPool.trappedSide || 'LONGS'}
              </span>
            </span>
            <span className="flex items-center gap-1.5 shrink-0">
              <strong className="text-[#FACC15]">
                ${liquidity.peakTrappedPool.price.toFixed(2)}
              </strong>
              <span className="text-amber-300 font-bold">
                {(liquidity.peakTrappedPool.volumeMultiple ?? 1).toFixed(1)}x
              </span>
              <span className="text-slate-300">
                {formatCompactUsd(liquidity.peakTrappedPool.trappedNotionalUsd ?? 0)}
              </span>
            </span>
          </div>
        )}

        {/* Nearest BSL & SSL Quick Matrix */}
        <div className="grid grid-cols-2 gap-2 text-[10px] border-b border-white/[0.06] pb-2">
          <div className="flex flex-col gap-0.5 pr-1">
            <div className="flex items-center justify-between text-[9px] text-slate-400">
              <span className="font-bold text-amber-300/90">BUY-SIDE (BSL)</span>
              {liquidity?.nearestBsl && (
                <span className="text-[#FACC15] font-bold">
                  {liquidity.nearestBsl.timeframe} · {liquidity.nearestBsl.heatScore}%
                </span>
              )}
            </div>
            <div className="flex items-baseline justify-between gap-1">
              <span className="text-xs font-extrabold text-[#FACC15] tabular-nums">
                {liquidity?.nearestBsl ? `$${liquidity.nearestBsl.price.toFixed(2)}` : '---'}
              </span>
              {liquidity?.nearestBsl?.distanceUsd !== undefined && (
                <span className="text-[9.5px] text-emerald-400 tabular-nums">
                  +${Math.abs(liquidity.nearestBsl.distanceUsd).toFixed(2)}
                </span>
              )}
            </div>
            <span className="text-[9px] text-slate-400 truncate">
              {liquidity?.nearestBsl
                ? liquidity.nearestBsl.label.replace(`[${liquidity.nearestBsl.timeframe}] `, '')
                : 'Scanning HTF Highs'}
            </span>
          </div>

          <div className="flex flex-col gap-0.5 pl-2 border-l border-white/[0.06]">
            <div className="flex items-center justify-between text-[9px] text-slate-400">
              <span className="font-bold text-amber-300/90">SELL-SIDE (SSL)</span>
              {liquidity?.nearestSsl && (
                <span className="text-[#FACC15] font-bold">
                  {liquidity.nearestSsl.timeframe} · {liquidity.nearestSsl.heatScore}%
                </span>
              )}
            </div>
            <div className="flex items-baseline justify-between gap-1">
              <span className="text-xs font-extrabold text-[#FACC15] tabular-nums">
                {liquidity?.nearestSsl ? `$${liquidity.nearestSsl.price.toFixed(2)}` : '---'}
              </span>
              {liquidity?.nearestSsl?.distanceUsd !== undefined && (
                <span className="text-[9.5px] text-rose-400 tabular-nums">
                  -${Math.abs(liquidity.nearestSsl.distanceUsd).toFixed(2)}
                </span>
              )}
            </div>
            <span className="text-[9px] text-slate-400 truncate">
              {liquidity?.nearestSsl
                ? liquidity.nearestSsl.label.replace(`[${liquidity.nearestSsl.timeframe}] `, '')
                : 'Scanning HTF Lows'}
            </span>
          </div>
        </div>

        {/* Pre-Sweep Magnet Approach Watch */}
        {!liquidity?.activeSweep && liquidity?.approachingPool && (
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-amber-500/10 border border-amber-400/35 text-[10px] tabular-nums">
            <span className="flex items-center gap-1.5 text-amber-200 font-bold truncate">
              <Target className="w-3 h-3 text-[#FACC15] shrink-0" />
              <span>
                {liquidity.approachingPool.urgency} (${liquidity.approachingPool.distanceUsd.toFixed(2)})
              </span>
            </span>
            <span
              className={`font-extrabold shrink-0 ${
                liquidity.approachingPool.expectedDirection === 'LONG'
                  ? 'text-[#00E599]'
                  : 'text-[#FF2A55]'
              }`}
            >
              WATCH {liquidity.approachingPool.expectedDirection}
            </span>
          </div>
        )}

        {/* Thermal Liquidity Ladder with Dual-Layer Volume-Weighted Trapped Bars */}
        {liquidity && liquidity.pools.length > 0 && (
          <div className="flex flex-col gap-1">
            {liquidity.pools.map((pool) => {
              const volBarWidth = Math.max(
                14,
                Math.min(100, Math.round((pool.volumeWeight ?? pool.heatScore / 100) * 100))
              );
              const trappedBarWidth = Math.max(
                8,
                Math.min(volBarWidth, Math.round(volBarWidth * (pool.trappedRatio ?? 0.55)))
              );
              const isExtreme = pool.heatScore >= 85;
              const isWhaleTrap = Boolean(pool.whaleTrapped);
              const isTrappedLongs =
                (pool.trappedSide ?? (pool.side === 'BSL' ? 'LONGS' : 'SHORTS')) === 'LONGS';
              const cleanTitle = pool.label.replace(`[${pool.timeframe}] `, '');
              return (
                <div
                  key={pool.id}
                  className={`relative overflow-hidden flex items-center justify-between text-[9.5px] tabular-nums px-1.5 py-1 rounded bg-[#06080D]/80 border ${
                    isWhaleTrap
                      ? isTrappedLongs
                        ? 'border-rose-500/30'
                        : 'border-emerald-500/30'
                      : 'border-white/[0.05]'
                  }`}
                >
                  {/* Layer 1: Total Zone Volume Weight Bar */}
                  <div
                    className={`absolute inset-y-0 right-0 pointer-events-none ${
                      isExtreme ? 'bg-amber-400/16' : 'bg-yellow-400/10'
                    }`}
                    style={{ width: `${volBarWidth}%` }}
                  />
                  {/* Layer 2: Trapped Participants Core Bar (Rose = Trapped Longs, Emerald = Trapped Shorts) */}
                  <div
                    className={`absolute inset-y-0 right-0 pointer-events-none ${
                      isTrappedLongs ? 'bg-rose-500/24' : 'bg-emerald-400/20'
                    }`}
                    style={{ width: `${trappedBarWidth}%` }}
                  />
                  <span className="relative z-10 flex items-center gap-1.5 text-slate-200 min-w-0">
                    <span className="text-[#FACC15] font-extrabold text-[8.5px] w-6 shrink-0">
                      {pool.timeframe}
                    </span>
                    <span className="truncate">{cleanTitle}</span>
                    {isWhaleTrap && (
                      <span
                        className={`text-[7.5px] font-extrabold px-1 rounded shrink-0 ${
                          isTrappedLongs
                            ? 'bg-rose-500/25 text-rose-300'
                            : 'bg-emerald-500/25 text-emerald-300'
                        }`}
                      >
                        {isTrappedLongs ? 'TRAP L' : 'TRAP S'}
                      </span>
                    )}
                    {pool.isRoundLevel && !isWhaleTrap && (
                      <span className="text-[8px] text-amber-300/80 font-bold shrink-0">RND</span>
                    )}
                  </span>
                  <span className="relative z-10 flex items-center gap-1.5 shrink-0 ml-1">
                    <span
                      className={`font-bold text-[9px] ${
                        isWhaleTrap
                          ? isTrappedLongs
                            ? 'text-rose-300'
                            : 'text-emerald-300'
                          : isExtreme
                          ? 'text-amber-300'
                          : 'text-slate-400'
                      }`}
                    >
                      {pool.volumeMultiple !== undefined
                        ? `${pool.volumeMultiple.toFixed(1)}x`
                        : `${pool.heatScore}%`}
                    </span>
                    <strong className="text-[#FACC15]">${pool.price.toFixed(2)}</strong>
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* Active Sweep Sniper Trade Execution Plan */}
        {liquidity?.activeSweep ? (
          <div
            className={`rounded-lg p-2.5 border flex flex-col gap-2 ${
              liquidity.activeSweep.direction === 'LONG'
                ? 'bg-emerald-950/50 border-[#00E599]/55'
                : 'bg-rose-950/50 border-[#FF2A55]/55'
            }`}
          >
            <div className="flex items-center justify-between text-[10px] font-extrabold">
              <span
                className={`flex items-center gap-1.5 ${
                  liquidity.activeSweep.direction === 'LONG' ? 'text-[#00E599]' : 'text-[#FF2A55]'
                }`}
              >
                <span className="px-1.5 py-0.2 rounded bg-[#FACC15] text-black text-[9px]">
                  {liquidity.activeSweep.grade}
                </span>
                <span>
                  [{liquidity.activeSweep.timeframe}] {liquidity.activeSweep.sweptSide} →{' '}
                  {liquidity.activeSweep.direction}
                </span>
              </span>
              <span className="text-[#FACC15] tabular-nums">
                1:{liquidity.activeSweep.riskReward.toFixed(1)} · {liquidity.activeSweep.confidence}%
              </span>
            </div>

            <div className="grid grid-cols-2 gap-x-2 gap-y-1.5 text-[10px] tabular-nums pt-0.5 border-t border-white/10">
              <div>
                <span className="text-slate-400 block text-[8.5px]">ENTRY ZONE</span>
                <strong className="text-white">
                  ${liquidity.activeSweep.entryZoneLow.toFixed(2)}–${liquidity.activeSweep.entryZoneHigh.toFixed(2)}
                </strong>
              </div>
              <div>
                <span className="text-slate-400 block text-[8.5px]">STOP LOSS</span>
                <strong className="text-rose-400">${liquidity.activeSweep.stopLoss.toFixed(2)}</strong>
              </div>
              <div>
                <span className="text-slate-400 block text-[8.5px]">TP1 (PARTIAL)</span>
                <strong className="text-emerald-300">${liquidity.activeSweep.takeProfit1.toFixed(2)}</strong>
              </div>
              <div>
                <span className="text-slate-400 block text-[8.5px]">TP2 (HTF DRAW)</span>
                <strong className="text-[#FACC15]">${liquidity.activeSweep.takeProfit2.toFixed(2)}</strong>
              </div>
            </div>

            {liquidity.activeSweep.reasons?.length > 0 && (
              <div className="text-[9px] text-slate-300 pt-1 border-t border-white/10 truncate">
                {liquidity.activeSweep.reasons.join(' · ')}
              </div>
            )}
          </div>
        ) : (
          <div className="text-[9.5px] text-slate-400 flex items-center justify-between px-0.5">
            <span>Awaiting HTF liquidity sweep & wick reclaim</span>
            <span className="text-slate-300 font-bold tabular-nums shrink-0 ml-1">
              {liquidity?.sweptCount || 0} SWEPT
            </span>
          </div>
        )}
      </div>
      )}

      {/* INTERACTIVE 1s / 2s / 3s / 5s LAG CALIBRATOR */}
      <div className="bg-[#0C1017] border border-white/10 rounded-xl p-3 flex flex-col gap-2 shrink-0">
        <div className="flex items-center justify-between text-slate-400">
          <span className="text-[10px] font-bold tracking-wider uppercase flex items-center gap-1.5 text-slate-200">
            <Clock className="w-3.5 h-3.5 text-indigo-400" />
            LAG CALIBRATOR (CLICK TO SET)
          </span>
          <span className="text-[10px] font-bold text-[#00E5FF] tabular-nums">
            {config.lagSeconds === 0 ? '0.0s ZERO' : `-${config.lagSeconds.toFixed(1)}s`}
          </span>
        </div>

        <div className="grid grid-cols-4 gap-1.5 text-center">
          {trailEntries.map((item) => {
            const diff = trailPrices.now - item.price;
            const isSelected = Math.abs(config.lagSeconds - item.seconds) < 0.05;
            return (
              <button
                key={item.label}
                type="button"
                onClick={() => onChangeConfig({ lagSeconds: item.seconds })}
                className={`bg-[#06080D] rounded-lg p-1.5 flex flex-col items-center transition-all ${
                  isSelected
                    ? 'border-2 border-amber-400 shadow-[0_0_12px_rgba(245,158,11,0.2)]'
                    : 'border border-white/10 hover:border-white/30'
                }`}
                title={`Set Tournament Lag Offset to ${item.label}`}
              >
                <span
                  className={`text-[9px] uppercase font-bold ${
                    isSelected ? 'text-amber-300' : 'text-slate-400'
                  }`}
                >
                  {item.label}
                </span>
                <span
                  className={`font-bold text-[11px] tabular-nums mt-0.5 ${
                    isSelected ? 'text-amber-300' : 'text-white'
                  }`}
                >
                  ${item.price > 0 ? item.price.toFixed(isGold ? 2 : 1) : '---'}
                </span>
                <span
                  className={`text-[9px] font-bold tabular-nums mt-0.5 ${
                    diff >= 0 ? 'text-[#10B981]' : 'text-[#F43F5E]'
                  }`}
                >
                  {(diff >= 0 ? '+' : '') + diff.toFixed(isGold ? 2 : 1)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* QUICK TUNING CONTROLS */}
      <div className="bg-[#0C1017] border border-white/10 rounded-xl p-3 flex flex-col gap-2 shrink-0">
        <button
          type="button"
          onClick={() => setShowSliders(!showSliders)}
          className="flex items-center justify-between text-slate-300 hover:text-white transition-colors"
        >
          <span className="text-[10px] font-bold tracking-wider uppercase flex items-center gap-1.5">
            <Sliders className="w-3.5 h-3.5 text-cyan-400" />
            SNIPER SENSITIVITY
          </span>
          {showSliders ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        {showSliders && (
          <div className="flex flex-col gap-3 pt-1">
            {/* 1. Lag Offset */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <label htmlFor="lag-slider-radar" className="text-slate-400">
                  Lag Offset:
                </label>
                <span className="font-bold text-[#00E5FF] tabular-nums">
                  {config.lagSeconds === 0 ? '0.0s (ZERO DELAY)' : `${config.lagSeconds.toFixed(1)}s`}
                </span>
              </div>

              <div className="grid grid-cols-4 gap-1">
                <button
                  type="button"
                  onClick={() => onChangeConfig({ lagSeconds: 0.0 })}
                  className={`py-1 rounded text-[9px] font-extrabold tracking-wider transition-all whitespace-nowrap shrink-0 ${
                    config.lagSeconds === 0
                      ? 'bg-[#10B981] text-black'
                      : 'bg-[#06080D] border border-white/10 text-slate-400 hover:text-white'
                  }`}
                >
                  ZERO 0.0s
                </button>
                <button
                  type="button"
                  onClick={() => onChangeConfig({ lagSeconds: 1.0 })}
                  className={`py-1 rounded text-[9px] font-bold tracking-wider transition-all whitespace-nowrap shrink-0 ${
                    config.lagSeconds === 1.0
                      ? 'bg-amber-400 text-black'
                      : 'bg-[#06080D] border border-white/10 text-slate-400 hover:text-white'
                  }`}
                >
                  1.0s
                </button>
                <button
                  type="button"
                  onClick={() => onChangeConfig({ lagSeconds: 2.0 })}
                  className={`py-1 rounded text-[9px] font-bold tracking-wider transition-all whitespace-nowrap shrink-0 ${
                    config.lagSeconds === 2.0
                      ? 'bg-amber-400 text-black'
                      : 'bg-[#06080D] border border-white/10 text-slate-400 hover:text-white'
                  }`}
                >
                  2.0s
                </button>
                <button
                  type="button"
                  onClick={() => onChangeConfig({ lagSeconds: 3.0 })}
                  className={`py-1 rounded text-[9px] font-bold tracking-wider transition-all whitespace-nowrap shrink-0 ${
                    config.lagSeconds === 3.0
                      ? 'bg-amber-400 text-black'
                      : 'bg-[#06080D] border border-white/10 text-slate-400 hover:text-white'
                  }`}
                >
                  3.0s
                </button>
              </div>

              <input
                id="lag-slider-radar"
                type="range"
                min="0.0"
                max="5.0"
                step="0.1"
                value={config.lagSeconds}
                onChange={(e) => onChangeConfig({ lagSeconds: parseFloat(e.target.value) })}
                className="w-full h-1.5 bg-[#06080D] rounded-lg appearance-none cursor-pointer accent-[#00E5FF]"
              />
            </div>

            {/* 2. Gap Trigger */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <label htmlFor="gap-slider-radar" className="text-slate-400">
                  Trigger Threshold:
                </label>
                <span className="font-bold text-[#10B981] tabular-nums">
                  ${isGold ? config.gapThreshold.toFixed(1) : config.gapThreshold.toFixed(0)}
                </span>
              </div>
              <input
                id="gap-slider-radar"
                type="range"
                min={preset.gapMin}
                max={preset.gapMax}
                step={preset.gapStep}
                value={config.gapThreshold}
                onChange={(e) => onChangeConfig({ gapThreshold: parseFloat(e.target.value) })}
                className="w-full h-1.5 bg-[#06080D] rounded-lg appearance-none cursor-pointer accent-[#10B981]"
              />
            </div>

            {/* 3. Min Volume Filter */}
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px]">
                <label htmlFor="vol-slider-radar" className="text-slate-400">
                  Min 3s Volume:
                </label>
                <span className="font-bold text-amber-400 tabular-nums">
                  ${(config.min3sVolume / 1000).toFixed(0)}k
                </span>
              </div>
              <input
                id="vol-slider-radar"
                type="range"
                min="10000"
                max="300000"
                step="5000"
                value={config.min3sVolume}
                onChange={(e) => onChangeConfig({ min3sVolume: parseFloat(e.target.value) })}
                className="w-full h-1.5 bg-[#06080D] rounded-lg appearance-none cursor-pointer accent-amber-400"
              />
            </div>
          </div>
        )}
      </div>

      {/* SIGNAL DRILL & STREAM SIMULATOR */}
      <div className="bg-[#0C1017] border border-white/10 rounded-xl p-3 flex flex-col gap-2 shrink-0">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-bold text-slate-300 uppercase tracking-wider">
            SIGNAL DRILL & STREAM MODE
          </span>
          <button
            type="button"
            onClick={() => onToggleSimulation(!isSimulated)}
            className={`px-2 py-0.5 rounded text-[9px] font-bold transition-colors whitespace-nowrap shrink-0 ${
              isSimulated
                ? 'bg-amber-400 text-black'
                : 'bg-[#06080D] border border-white/10 text-slate-400 hover:text-white'
            }`}
          >
            {isSimulated ? 'SIM STREAM ON' : 'LIVE EXCHANGE'}
          </button>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => onTriggerImpulse('long')}
            className="py-1.5 px-2 rounded bg-emerald-950/60 border border-emerald-500/40 text-[#10B981] hover:bg-emerald-900/60 font-bold text-[10px] flex items-center justify-center gap-1 whitespace-nowrap shrink-0"
          >
            <TrendingUp className="w-3 h-3" />
            <span>+LONG</span>
          </button>
          <button
            type="button"
            onClick={() => onTriggerImpulse('short')}
            className="py-1.5 px-2 rounded bg-rose-950/60 border border-rose-500/40 text-[#F43F5E] hover:bg-rose-900/60 font-bold text-[10px] flex items-center justify-center gap-1 whitespace-nowrap shrink-0"
          >
            <TrendingDown className="w-3 h-3" />
            <span>-SHORT</span>
          </button>
          <button
            type="button"
            onClick={() => onTriggerImpulse('take_profit')}
            className="py-1.5 px-2 rounded bg-amber-950/60 border border-amber-500/40 text-amber-300 hover:bg-amber-900/60 font-bold text-[10px] flex items-center justify-center gap-1 whitespace-nowrap shrink-0"
          >
            <AlertTriangle className="w-3 h-3" />
            <span>EXIT</span>
          </button>
        </div>
      </div>
    </div>
  );
});

RightTelemetryPanel.displayName = 'RightTelemetryPanel';
