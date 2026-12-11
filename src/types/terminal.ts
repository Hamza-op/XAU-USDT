export interface Candle {
  time: number; // Unix timestamp in seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TradeTick {
  time: number; // Unix timestamp in milliseconds
  price: number;
  quantity: number;
  quoteQuantity: number; // price * quantity
  isBuyerMaker: boolean; // if true, seller is aggressor (market sell); if false, buyer is aggressor (market buy)
  source: 'spot' | 'futures';
}

export interface BookTicker {
  bidPrice: number;
  bidQty: number;
  askPrice: number;
  askQty: number;
  time: number;
}

export type MarketSymbol = 'XAUUSDT' | 'BTCUSDT';

export function isGoldSymbol(symbol: MarketSymbol): boolean {
  return symbol === 'XAUUSDT';
}

export function hasLiquidityOverlay(_symbol: MarketSymbol): boolean {
  return false;
}

export type SignalType = 'NEUTRAL' | 'LONG' | 'SHORT' | 'TAKE_PROFIT' | 'FAKEOUT';

export type RenderMode = 'stable' | 'smooth' | 'turbo';

export type FakeoutReason =
  | 'SINGLE_VENUE'
  | 'WHIPSAW_CHOP'
  | 'ABSORPTION_TRAP'
  | 'LOW_VOLUME'
  | 'SPREAD_BLOWOUT';

export type GoldVenueId = 'binance' | 'bitget' | 'gate' | 'bybit' | 'hyperliquid';

export interface VenueQuote {
  id: GoldVenueId;
  label: string;
  connected: boolean;
  bid: number;
  ask: number;
  mid: number;
  normalizedMid: number;
  basisOffset: number;
  deltaVsBinance: number;
  hz: number;
  lastUpdateMs: number;
  isStale: boolean;
}

export interface CrossVenueConsensus {
  activePeerCount: number;
  totalPeerCount: number;
  confirmingLongCount: number;
  confirmingShortCount: number;
  fairValuePrice: number;
  leadDeltaUsd: number;
  direction: 'LONG' | 'SHORT' | 'NEUTRAL';
  isSingleVenueDivergence: boolean;
  venues: VenueQuote[];
}

export interface GoldMicrostructureState {
  efficiencyRatio: number;
  reversals2s: number;
  velocityUsdPerSec: number;
  ofiScore: number;
  spreadUsd: number;
  spreadRatio: number;
  atr1m: number;
  volatilityRegime: 'CALM' | 'NORMAL' | 'HIGH' | 'EXTREME';
  effectiveThreshold: number;
  tradeRoyaleGhostPrice: number;
  tradeRoyaleEdgeUsd: number;
  consensus: CrossVenueConsensus;
  preMoveLead?: {
    direction: 'LONG' | 'SHORT' | 'NEUTRAL';
    strength: number;
    reason: string;
  };
}

export interface SignalState {
  type: SignalType;
  unpricedGap: number; // current - delayed
  currentPrice: number;
  delayedPrice: number;
  net3sDelta: number; // in USDT
  spot3sDelta: number; // Spot 3s delta in USDT
  futures3sDelta: number; // Futures 3s delta in USDT
  buyAggressionPct: number; // 0 - 100
  sellAggressionPct: number; // 0 - 100
  isFakeoutRisk: boolean;
  message: string;
  timestamp: number;
  convictionScore?: number; // 0 - 100
  fakeoutReason?: FakeoutReason | null;
  confirmingVenues?: number;
  activePeerVenues?: number;
  efficiencyRatio?: number;
  ofiScore?: number;
  tradeRoyaleGhostPrice?: number;
}

export type LiquidityTimeframe = '5M' | '15M' | '1H' | '1D';

export interface MultiTimeframeCandles {
  tf5m: Candle[];
  tf15m: Candle[];
  tf1h: Candle[];
  tf1d: Candle[];
}

export interface LiquidityPool {
  id: string;
  side: 'BSL' | 'SSL'; // Buy-Side Liquidity (above highs) | Sell-Side Liquidity (below lows)
  timeframe: LiquidityTimeframe; // Higher Timeframe source: 5M, 15M, 1H, or 1D (anti-fakeout)
  price: number;
  time: number; // Exact 1-minute candle timestamp where liquidity wick formed
  secondTime?: number; // Second candle wick timestamp for Equal Highs (EQH) / Equal Lows (EQL)
  touches: number; // 1 = Swing High/Low, >=2 = Equal Highs (EQH) / Equal Lows (EQL)
  kind: 'SWING' | 'EQUAL' | 'SESSION';
  label: string; // e.g. "[15M] BSL · EQH x2" or "[1H] SSL · LON LOW" or "[1D] BSL · PDH"
  strength: number; // 1 (5M) to 4 (1D)
  heatScore: number; // 0 - 100 Liquidity Heatmap Intensity (stop-cluster + liquidation density)
  heatTier?: 'EXTREME' | 'HIGH' | 'MODERATE';
  volumeRatio?: number; // Relative volume concentration at pivot wick
  distanceUsd?: number; // Signed distance from live price (positive = above, negative = below)
  isRoundLevel?: boolean; // Confluent with institutional Gold round number ($10/$25/$50/$100)
  sessionTag?: 'ASIA' | 'LONDON' | 'NY';
  // XAUUSD Volume-Weighted Trapped-Participant Intensity Overlay fields
  zoneVolume?: number; // Aggregated 1m volume traded inside the pool price zone
  trappedVolume?: number; // Rejection/absorption volume of trapped breakout/breakdown participants
  volumeMultiple?: number; // Zone volume multiple relative to average 1m Gold candle volume (e.g. 6.4x)
  volumeWeight?: number; // Normalized 0.0 - 1.0 intensity relative to the heaviest active XAUUSD pool
  trappedIntensity?: number; // 0 - 100 composite trapped-participant intensity score
  trappedRatio?: number; // 0.0 - 1.0 fraction of zone volume attributable to trapped participants
  trappedSide?: 'LONGS' | 'SHORTS'; // Trapped breakout LONGS at BSL highs | trapped SHORTS at SSL lows
  trappedNotionalUsd?: number; // Estimated USD notional trapped inside the pocket
  whaleTrapped?: boolean; // True when institutional whale-trap threshold is met
}

export interface LiquidityApproachAlert {
  pool: LiquidityPool;
  distanceUsd: number; // Absolute distance in USD to the magnet pool
  expectedDirection: 'LONG' | 'SHORT'; // Reversal direction if swept & rejected
  urgency: 'IMMINENT' | 'APPROACHING';
}

export interface LiquiditySweepSetup {
  direction: 'LONG' | 'SHORT';
  sweptSide: 'SSL' | 'BSL';
  timeframe: LiquidityTimeframe;
  sweptPrice: number;
  sweptLabel: string;
  sweepExtreme: number;
  entryPrice: number;
  entryZoneLow: number;
  entryZoneHigh: number;
  stopLoss: number;
  takeProfit: number; // Primary target (TP2: opposing active HTF liquidity pool)
  takeProfit1: number; // Conservative first target (~1.5R or range midpoint)
  takeProfit2: number; // Full draw-on-liquidity target (opposing HTF pool)
  riskReward: number;
  confirmedRejection: boolean; // True when price wicks through HTF liquidity and rejects back inside range
  orderFlowAligned: boolean; // True when 3s CVD aligns with reversal direction
  confidence: number; // 0 - 100 institutional setup score
  grade: 'A+' | 'A' | 'B';
  reasons: string[];
  timestamp: number;
}

export interface LiquidityState {
  pools: LiquidityPool[]; // Active unswept yellow HTF liquidity lines (BSL above & SSL below)
  nearestBsl: LiquidityPool | null;
  nearestSsl: LiquidityPool | null;
  peakTrappedPool?: LiquidityPool | null; // Highest volume-weighted trapped-participant pocket (XAUUSD)
  activeSweep: LiquiditySweepSetup | null;
  approachingPool: LiquidityApproachAlert | null;
  atr1m: number;
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  sweptCount: number;
}

export interface TerminalConfig {
  symbol: MarketSymbol;
  lagSeconds: number; // 0.0 to 5.0, default 0.0 (Zero Delay)
  gapThreshold: number; // default 25 for BTCUSDT, 2.0 for XAUUSD
  min3sVolume: number; // min volume in USDT for valid breakout
  activeFeed: 'spot' | 'futures';
  showLiquidity?: boolean; // default true
  liquidityTfFilter?: 'ALL' | LiquidityTimeframe; // default 'ALL'
  renderMode?: RenderMode; // default 'turbo' (0ms direct)
  renderModeVersion?: number; // 3 = 'turbo' (0ms direct default)
  antiFakeoutShield?: boolean; // default true
  adaptiveAtrThreshold?: boolean; // default true
  showTradeRoyaleGhost?: boolean; // default true
  audioAlerts?: boolean; // default false (armed on user click)
}

export interface PersistedSessionState {
  config: TerminalConfig;
  zoomMode: '15m' | '60m';
  isDrawerOpen: boolean;
  sweptPoolIds?: string[];
  cachedCandles?: Partial<Record<MarketSymbol, Candle[]>>;
  cachedGoldMtf?: MultiTimeframeCandles;
  updatedAt: number;
}

export interface TelemetryState {
  fps: number;
  tps: number;
  exchangeLatencyMs: number;
  spotConnected: boolean;
  futuresConnected: boolean;
  isSimulated: boolean;
  candleCountdownSec: number;
  closingSide: 'bull' | 'bear' | 'neutral';
  bidImbalancePct: number;
  futuresBasis: number; // futuresPrice - spotPrice
  trailPrices: {
    now: number;
    s1: number;
    s2: number;
    s3: number;
    s5: number;
  };
  liquidity: LiquidityState;
  microstructure?: GoldMicrostructureState;
  workerActive?: boolean;
}

