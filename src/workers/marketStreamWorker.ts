import { GoldVenueId, isGoldSymbol, MarketSymbol } from '../types/terminal';
import { clockCalibrator, GoldPeerStreamManager, MarketStreamManager } from '../utils/streams';

let streamManager: MarketStreamManager | null = null;
let peerManager: GoldPeerStreamManager | null = null;
let currentSymbol: MarketSymbol = 'XAUUSDT';
let lastBookPostMs = 0;
let lastBookBid = 0;
let lastBookAsk = 0;
let lastDepthPostMs = 0;
let lastDepthBid = 0;
let lastDepthAsk = 0;

function initManagers(initialSymbol: MarketSymbol) {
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

  streamManager = new MarketStreamManager(
    {
      onTradeTick: (timeMs, price, qty, isBuyerMaker, source, exchangeTimeMs, isBookLead) => {
        self.postMessage({
          type: 'tick',
          timeMs,
          price,
          qty,
          isBuyerMaker,
          source,
          exchangeTimeMs,
          isBookLead,
        });
      },
      onBookTicker: (bookTicker, source) => {
        const now = Date.now();
        const bboChanged = bookTicker.bidPrice !== lastBookBid || bookTicker.askPrice !== lastBookAsk;
        if (bboChanged || now - lastBookPostMs >= 40) {
          lastBookPostMs = now;
          lastBookBid = bookTicker.bidPrice;
          lastBookAsk = bookTicker.askPrice;
          self.postMessage({ type: 'book', bookTicker, source });
        }
      },
      onDepthSnapshot: (bidPrice, bidQty, askPrice, askQty, bidDepth5, askDepth5, timeMs) => {
        const now = Date.now();
        const bboChanged = bidPrice !== lastDepthBid || askPrice !== lastDepthAsk;
        if (bboChanged || now - lastDepthPostMs >= 20) {
          lastDepthPostMs = now;
          lastDepthBid = bidPrice;
          lastDepthAsk = askPrice;
          self.postMessage({
            type: 'depth',
            bidPrice,
            bidQty,
            askPrice,
            askQty,
            bidDepth5,
            askDepth5,
            timeMs,
          });
        }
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
  }
}

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || !msg.cmd) return;

  switch (msg.cmd) {
    case 'connect':
      if (!streamManager) {
        initManagers(msg.symbol || 'XAUUSDT');
      }
      break;
    case 'setSymbol':
      currentSymbol = msg.symbol;
      streamManager?.setSymbol(msg.symbol, msg.anchorPrice || 0);
      if (isGoldSymbol(currentSymbol)) {
        peerManager?.start();
      } else {
        peerManager?.stop();
      }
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
      break;
    case 'setSimulation':
      streamManager?.setSimulationMode(Boolean(msg.enabled), msg.isManual !== false);
      if (msg.enabled) {
        peerManager?.stop();
      } else if (isGoldSymbol(currentSymbol)) {
        peerManager?.start();
      }
      break;
    case 'injectImpulse':
      streamManager?.injectImpulse(msg.direction, msg.amountUsd);
      break;
    case 'disconnect':
      clockCalibrator.stop();
      streamManager?.disconnect();
      peerManager?.stop();
      streamManager = null;
      peerManager = null;
      break;
  }
};
