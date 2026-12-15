import { BookTicker, GoldVenueId, isGoldSymbol, MarketSymbol } from '../types/terminal';
import {
  clockCalibrator,
  GoldPeerStreamManager,
  MarketStreamManager,
  UpstreamGoldLeadManager,
  UpstreamLeadVenueId,
} from '../utils/streams';

let streamManager: MarketStreamManager | null = null;
let peerManager: GoldPeerStreamManager | null = null;
let upstreamLeadManager: UpstreamGoldLeadManager | null = null;
let currentSymbol: MarketSymbol = 'XAUUSDT';
let lastBookPostMs = 0;
let lastBookBid = 0;
let lastBookAsk = 0;
let lastDepthPostMs = 0;
let lastDepthBid = 0;
let lastDepthAsk = 0;

// Piggyback book + depth updates onto the same synchronous tick postMessage (cuts IPC by ~66% at 150Hz)
let pendingBook: { bookTicker: BookTicker; source: 'spot' | 'futures' } | null = null;
let pendingDepth: {
  bidPrice: number;
  bidQty: number;
  askPrice: number;
  askQty: number;
  bidDepth5: number;
  askDepth5: number;
  timeMs: number;
  bids5?: [number, number][];
  asks5?: [number, number][];
  l5Imb?: number;
} | null = null;
let microFlushScheduled = false;

function scheduleAuxiliaryFlush() {
  if (microFlushScheduled) return;
  microFlushScheduled = true;
  queueMicrotask(() => {
    microFlushScheduled = false;
    if (pendingBook && pendingDepth) {
      const b = pendingBook;
      const d = pendingDepth;
      pendingBook = null;
      pendingDepth = null;
      self.postMessage({
        type: 'bookDepth',
        bookTicker: b.bookTicker,
        source: b.source,
        bidDepth5: d.bidDepth5,
        askDepth5: d.askDepth5,
        timeMs: d.timeMs,
        bids5: d.bids5,
        asks5: d.asks5,
        l5Imb: d.l5Imb,
      });
    } else if (pendingBook) {
      const b = pendingBook;
      pendingBook = null;
      self.postMessage({ type: 'book', bookTicker: b.bookTicker, source: b.source });
    } else if (pendingDepth) {
      const d = pendingDepth;
      pendingDepth = null;
      self.postMessage({
        type: 'depth',
        bidPrice: d.bidPrice,
        bidQty: d.bidQty,
        askPrice: d.askPrice,
        askQty: d.askQty,
        bidDepth5: d.bidDepth5,
        askDepth5: d.askDepth5,
        timeMs: d.timeMs,
        bids5: d.bids5,
        asks5: d.asks5,
        l5Imb: d.l5Imb,
      });
    }
  });
}

function initManagers(initialSymbol: MarketSymbol, swissquoteProxyUrl?: string | null) {
  currentSymbol = initialSymbol;
  clockCalibrator.start();

  peerManager = new GoldPeerStreamManager(
    (id: Exclude<GoldVenueId, 'binance'>, bid: number, ask: number, timeMs: number) => {
      self.postMessage({ type: 'peer', id, bid, ask, timeMs });
    },
    (id: Exclude<GoldVenueId, 'binance'>, connected: boolean) => {
      self.postMessage({ type: 'peerConn', id, connected });
    }
  );

  upstreamLeadManager = new UpstreamGoldLeadManager(
    (venue: UpstreamLeadVenueId, bid: number, ask: number, timeMs: number) => {
      self.postMessage({ type: 'upstreamLead', venue, bid, ask, timeMs });
    },
    (venue: UpstreamLeadVenueId, connected: boolean) => {
      self.postMessage({ type: 'upstreamLeadConn', venue, connected });
    }
  );
  if (swissquoteProxyUrl) {
    upstreamLeadManager.setSwissquoteProxyUrl(swissquoteProxyUrl);
  }

  streamManager = new MarketStreamManager(
    {
      onTradeTick: (timeMs, price, qty, isBuyerMaker, source, exchangeTimeMs, isBookLead) => {
        const b = pendingBook;
        const d = pendingDepth;
        pendingBook = null;
        pendingDepth = null;
        const latencyMs =
          exchangeTimeMs > 0
            ? clockCalibrator.getCalibratedLatency(exchangeTimeMs)
            : clockCalibrator.getLastTransportFloorMs();
        self.postMessage({
          type: 'tick',
          timeMs,
          price,
          qty,
          isBuyerMaker,
          source,
          exchangeTimeMs,
          isBookLead,
          latencyMs,
          clockSkewMs: clockCalibrator.getClockSkewMs(),
          transportFloorMs: clockCalibrator.getLastTransportFloorMs(),
          bookTicker: b?.bookTicker,
          bookSource: b?.source,
          depth: d,
        });
      },
      onBookTicker: (bookTicker, source) => {
        const now = Date.now();
        const bboChanged = bookTicker.bidPrice !== lastBookBid || bookTicker.askPrice !== lastBookAsk;
        if (bboChanged || now - lastBookPostMs >= 35) {
          lastBookPostMs = now;
          lastBookBid = bookTicker.bidPrice;
          lastBookAsk = bookTicker.askPrice;
          pendingBook = { bookTicker, source };
          scheduleAuxiliaryFlush();
        }
      },
      onDepthSnapshot: (
        bidPrice,
        bidQty,
        askPrice,
        askQty,
        bidDepth5,
        askDepth5,
        timeMs,
        bids5,
        asks5,
        l5Imb
      ) => {
        const now = Date.now();
        const bboChanged = bidPrice !== lastDepthBid || askPrice !== lastDepthAsk;
        if (bboChanged || now - lastDepthPostMs >= 25) {
          lastDepthPostMs = now;
          lastDepthBid = bidPrice;
          lastDepthAsk = askPrice;
          pendingDepth = {
            bidPrice,
            bidQty,
            askPrice,
            askQty,
            bidDepth5,
            askDepth5,
            timeMs,
            bids5: bids5 ?? pendingDepth?.bids5,
            asks5: asks5 ?? pendingDepth?.asks5,
            l5Imb: l5Imb ?? pendingDepth?.l5Imb,
          };
          scheduleAuxiliaryFlush();
        }
      },
      onDepth20: (l20Imb, bidWeight20, askWeight20, timeMs) => {
        self.postMessage({ type: 'depth20', l20Imb, bidWeight20, askWeight20, timeMs });
      },
      onMarkIndex: (markPrice, indexPrice, timeMs, fundingRate) => {
        self.postMessage({ type: 'markIndex', markPrice, indexPrice, timeMs, fundingRate });
      },
      onConnectionChange: (stream, connected) => {
        self.postMessage({ type: 'conn', stream, connected });
      },
      onSimulationChange: (isSimulated) => {
        self.postMessage({ type: 'sim', isSimulated });
      },
    },
    initialSymbol
  );

  streamManager.connect();
  if (isGoldSymbol(initialSymbol)) {
    peerManager.start();
    upstreamLeadManager.start();
  }
}

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || !msg.cmd) return;

  switch (msg.cmd) {
    case 'connect':
      if (!streamManager) {
        initManagers(msg.symbol || 'XAUUSDT', msg.swissquoteProxyUrl ?? null);
      }
      break;
    case 'setSymbol':
      currentSymbol = msg.symbol;
      streamManager?.setSymbol(msg.symbol, msg.anchorPrice || 0);
      if (isGoldSymbol(currentSymbol)) {
        peerManager?.start();
        upstreamLeadManager?.start();
      } else {
        peerManager?.stop();
        upstreamLeadManager?.stop();
      }
      break;
    case 'setSwissquoteProxyUrl':
      upstreamLeadManager?.setSwissquoteProxyUrl(msg.url ?? null);
      break;
    case 'setAnchorPrice':
      streamManager?.setAnchorPrice(msg.price || 0);
      break;
    case 'reconnectNow':
      streamManager?.reconnectNow();
      break;
    case 'verifyAndHeal':
      streamManager?.verifyAndHealConnections();
      peerManager?.verifyAndHeal();
      upstreamLeadManager?.verifyAndHeal();
      break;
    case 'setSimulation':
      streamManager?.setSimulationMode(Boolean(msg.enabled), msg.isManual !== false);
      if (msg.enabled) {
        peerManager?.stop();
        upstreamLeadManager?.stop();
      } else if (isGoldSymbol(currentSymbol)) {
        peerManager?.start();
        upstreamLeadManager?.start();
      }
      break;
    case 'injectImpulse':
      streamManager?.injectImpulse(msg.direction, msg.amountUsd);
      break;
    case 'disconnect':
      clockCalibrator.stop();
      streamManager?.disconnect();
      peerManager?.stop();
      upstreamLeadManager?.stop();
      streamManager = null;
      peerManager = null;
      upstreamLeadManager = null;
      break;
  }
};
