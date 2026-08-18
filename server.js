// server.js
// Express backend for StockPulse.
// Serves the frontend and exposes a small API that manages the watchlist
// and fetches/derives live technical data from Twelve Data.
//
// Design note: Twelve Data's free plan allows at most 8 requests/minute
// (and 800/day). Every card needs up to 4 requests (price, RSI, 50-day MA,
// 200-day MA), so we can't just fire them all at once. Two things keep this
// under the limit:
//   1. Every single request to Twelve Data — no matter which function
//      triggers it — goes through one shared queue that only lets a new
//      request go out every few seconds.
//   2. RSI/moving averages are based on daily prices, so they don't change
//      until the next trading day. They're cached for 24 hours and only
//      re-fetched (in the background, without making you wait) once stale.
// This is a manual-refresh app by design — data only loads when the page
// opens or you click "Refresh," never automatically in the background.

require('dotenv').config();

const express = require('express');
const path = require('path');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 3000;

const MONGODB_URI = process.env.MONGODB_URI;
const DEFAULT_WATCHLIST = ['AAPL', 'MSFT', 'NVDA'];

const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY;
const TWELVE_DATA_BASE_URL = 'https://api.twelvedata.com';
const MIN_GAP_BETWEEN_CALLS_MS = 8000; // stay under Twelve Data's 8 requests/minute free limit
const INDICATOR_CACHE_MS = 24 * 60 * 60 * 1000; // RSI/MAs only need refreshing about once a day

if (!TWELVE_DATA_API_KEY) {
  console.warn(
    '\n[WARNING] TWELVE_DATA_API_KEY is not set. Create a .env file (see .env.example) ' +
      'with your free API key from twelvedata.com, then restart the server.\n'
  );
}

if (!MONGODB_URI) {
  console.warn(
    '\n[WARNING] MONGODB_URI is not set. Create a .env file (see .env.example) with your ' +
      'free MongoDB Atlas connection string, then restart the server. Until then, the ' +
      'watchlist will fall back to a default list and any add/remove will not be saved.\n'
  );
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Watchlist storage (MongoDB Atlas) ----------
// The watchlist — just an array of ticker symbols — is stored as a single
// document in MongoDB rather than a local file. This matters specifically
// because most free hosting platforms (including Render's free tier) wipe
// local disk storage whenever the app "spins down" from inactivity — a
// database is what makes your added/removed tickers actually stick around.
//
// We connect once and reuse the same connection for the life of the server,
// rather than reconnecting on every request (reconnecting every time would
// be slow and is unnecessary — the MongoDB driver is designed to be reused).

let watchlistCollectionPromise = null;

function getWatchlistCollection() {
  if (!MONGODB_URI) {
    return Promise.reject(new Error('MONGODB_URI is not configured on the server.'));
  }
  if (!watchlistCollectionPromise) {
    watchlistCollectionPromise = MongoClient.connect(MONGODB_URI).then((client) =>
      client.db('stockpulse').collection('watchlist')
    );
  }
  return watchlistCollectionPromise;
}

async function readWatchlist() {
  try {
    const collection = await getWatchlistCollection();
    const doc = await collection.findOne({ _id: 'main' });

    if (doc && Array.isArray(doc.tickers)) {
      return doc.tickers;
    }

    // First time ever running against this database — seed it with defaults
    // so the app isn't blank on a brand-new setup.
    await collection.updateOne(
      { _id: 'main' },
      { $set: { tickers: DEFAULT_WATCHLIST } },
      { upsert: true }
    );
    return DEFAULT_WATCHLIST;
  } catch (err) {
    console.error('[watchlist] failed to read from MongoDB:', err.message || err);
    // Graceful fallback so the app still loads (read-only) even if the
    // database is temporarily unreachable or not yet configured.
    return DEFAULT_WATCHLIST;
  }
}

async function writeWatchlist(list) {
  try {
    const collection = await getWatchlistCollection();
    await collection.updateOne({ _id: 'main' }, { $set: { tickers: list } }, { upsert: true });
  } catch (err) {
    console.error('[watchlist] failed to save to MongoDB:', err.message || err);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toNumber(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isNaN(n) ? null : n;
}

// ---------- Global request queue ----------
// Every Twelve Data API call — from any part of this file — is funneled
// through callTwelveData(), which runs calls one at a time with a pause
// between each. This is what keeps us under the free plan's
// 8-requests-per-minute limit no matter how many tickers or fields are
// being fetched at once.
//
// There are two priority lanes. 'high' is for anything a person is actively
// waiting on (loading the page, clicking Refresh, adding a ticker). 'low' is
// for indicator refreshes that happen silently in the background. Before
// each call goes out, we always check the high-priority lane first — so if
// you click "Add" while a batch of background indicator calls is still
// working through the queue, your request cuts to the front instead of
// waiting behind all of them.
const callQueues = { high: [], low: [] };
let queueRunning = false;
let lastCallAt = 0;

function enqueueTwelveDataCall(taskFn, priority = 'high') {
  return new Promise((resolve, reject) => {
    callQueues[priority].push({ taskFn, resolve, reject });
    runQueue();
  });
}

async function runQueue() {
  if (queueRunning) return;
  queueRunning = true;

  while (callQueues.high.length || callQueues.low.length) {
    const next = callQueues.high.length ? callQueues.high.shift() : callQueues.low.shift();

    const wait = Math.max(0, lastCallAt + MIN_GAP_BETWEEN_CALLS_MS - Date.now());
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();

    try {
      next.resolve(await next.taskFn());
    } catch (err) {
      next.reject(err);
    }
  }

  queueRunning = false;
}

async function twelveDataRequest(endpoint, params) {
  if (!TWELVE_DATA_API_KEY) {
    throw new Error('Twelve Data API key is not configured on the server.');
  }

  const url = new URL(TWELVE_DATA_BASE_URL + endpoint);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  url.searchParams.set('apikey', TWELVE_DATA_API_KEY);

  const response = await fetch(url);
  const data = await response.json();

  if (!response.ok || data.status === 'error') {
    throw new Error(data.message || `Twelve Data request failed (HTTP ${response.status})`);
  }

  return data;
}

function callTwelveData(endpoint, params, priority = 'high') {
  return enqueueTwelveDataCall(() => twelveDataRequest(endpoint, params), priority);
}

// ---------- Live quote (price, change, volume, 52-week range) ----------

async function getQuote(symbol) {
  const data = await callTwelveData('/quote', { symbol });
  return {
    symbol: data.symbol || symbol,
    name: data.name || symbol,
    price: toNumber(data.close),
    changePercent: toNumber(data.percent_change),
    volume: toNumber(data.volume),
    weekHigh52: toNumber(data.fifty_two_week && data.fifty_two_week.high),
    weekLow52: toNumber(data.fifty_two_week && data.fifty_two_week.low),
  };
}

// ---------- Technical indicators (RSI, 50-day MA, 200-day MA) ----------
// These are cached separately from the live price because they're based on
// daily bars — refetching them on every click would burn through the
// per-minute limit for no benefit, since the values don't actually change
// until the next trading day closes.

const indicatorCache = new Map(); // symbol -> { rsi14, ma50, ma200, fetchedAt }

function latestIndicatorValue(result, field) {
  if (result.status !== 'fulfilled') return null;
  const values = result.value.values;
  return values && values.length ? toNumber(values[0][field]) : null;
}

async function fetchIndicators(symbol) {
  // 'low' priority: these run in the background and should always yield to
  // anything a person is actively waiting on (see the queue notes above).
  const [rsiResult, sma50Result, sma200Result] = await Promise.allSettled([
    callTwelveData('/rsi', { symbol, interval: '1day', time_period: 14 }, 'low'),
    callTwelveData('/sma', { symbol, interval: '1day', time_period: 50 }, 'low'),
    callTwelveData('/sma', { symbol, interval: '1day', time_period: 200 }, 'low'),
  ]);

  return {
    rsi14: latestIndicatorValue(rsiResult, 'rsi'),
    ma50: latestIndicatorValue(sma50Result, 'sma'),
    ma200: latestIndicatorValue(sma200Result, 'sma'),
    fetchedAt: Date.now(),
  };
}

async function refreshIndicatorsInBackground(symbol) {
  try {
    const fresh = await fetchIndicators(symbol);
    indicatorCache.set(symbol, fresh);
  } catch (err) {
    console.error(`[indicators] ${symbol}:`, err.message || err);
  }
}

// Returns whatever's cached right now (possibly nothing yet) and, if it's
// missing or a day old, kicks off a background refresh without making the
// caller wait for it — so a card's price still shows up fast even the very
// first time, with RSI/MAs filling in on a later refresh.
function getIndicatorsNonBlocking(symbol) {
  const cached = indicatorCache.get(symbol);
  const isStale = !cached || Date.now() - cached.fetchedAt > INDICATOR_CACHE_MS;

  if (isStale) {
    refreshIndicatorsInBackground(symbol);
  }

  return cached || { rsi14: null, ma50: null, ma200: null };
}

// ---------- Combining everything for one stock card ----------

async function getStockData(symbol) {
  const quote = await getQuote(symbol);
  const indicators = getIndicatorsNonBlocking(symbol);

  return {
    ...quote,
    rsi14: indicators.rsi14,
    ma50: indicators.ma50,
    ma200: indicators.ma200,
    // Twelve Data's free plan doesn't include market cap (it's part of
    // their paid "fundamentals" data) — this always shows as unavailable.
    marketCap: null,
    error: false,
  };
}

// ---------- API routes ----------

// GET the list of tracked ticker symbols.
app.get('/api/watchlist', async (req, res) => {
  res.json(await readWatchlist());
});

// POST a new ticker symbol. Validates it against Twelve Data before saving
// so a typo doesn't silently end up on the dashboard.
app.post('/api/watchlist', async (req, res) => {
  const symbol = (req.body.symbol || '').trim().toUpperCase();

  if (!symbol) {
    return res.status(400).json({ error: 'Please enter a ticker symbol.' });
  }

  const watchlist = await readWatchlist();
  if (watchlist.includes(symbol)) {
    return res.status(400).json({ error: `${symbol} is already on your watchlist.` });
  }

  try {
    const quote = await getQuote(symbol);
    if (quote.price == null) {
      throw new Error('not found');
    }
  } catch (err) {
    console.error(`[watchlist add] ${symbol}:`, err.message || err);
    return res.status(400).json({ error: `"${symbol}" doesn't look like a valid ticker.` });
  }

  watchlist.push(symbol);
  await writeWatchlist(watchlist);
  res.json(watchlist);
});

// DELETE a ticker symbol from the watchlist.
app.delete('/api/watchlist/:symbol', async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const watchlist = (await readWatchlist()).filter((s) => s !== symbol);
  await writeWatchlist(watchlist);
  indicatorCache.delete(symbol);
  res.json(watchlist);
});

// GET live technical data for every ticker on the watchlist. This is only
// called when the page loads or you click "Refresh" — there's no
// background polling — which is what keeps this app comfortably within
// Twelve Data's free daily request limit.
app.get('/api/quotes', async (req, res) => {
  const watchlist = await readWatchlist();

  const results = await Promise.allSettled(watchlist.map((symbol) => getStockData(symbol)));

  const quotes = results.map((result, i) => {
    if (result.status === 'fulfilled') {
      return result.value;
    }
    console.error(`[quotes] ${watchlist[i]}:`, result.reason?.message || result.reason);
    return { symbol: watchlist[i], error: true };
  });

  res.json({ quotes, updatedAt: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`StockPulse running at http://localhost:${PORT}`);
});
