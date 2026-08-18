// script.js
// Frontend logic for StockPulse: loads the watchlist, renders stock cards,
// and handles add/remove. Data is fetched when the page loads and whenever
// you click "Refresh" — there's no automatic background polling, by design
// (see server.js for why: it keeps the app within the free data plan's
// daily request limit).

const cardGrid = document.getElementById('card-grid');
const emptyState = document.getElementById('empty-state');
const updatedText = document.getElementById('updated-text');
const refreshBtn = document.getElementById('refresh-btn');
const addForm = document.getElementById('add-form');
const addBtn = document.getElementById('add-btn');
const tickerInput = document.getElementById('ticker-input');
const formError = document.getElementById('form-error');

// ---------- Formatting helpers ----------

function formatPrice(n) {
  if (n == null) return '—';
  return `$${n.toFixed(2)}`;
}

function formatPercent(n) {
  if (n == null) return '—';
  const sign = n >= 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function formatCompactNumber(n) {
  if (n == null) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(2)}K`;
  return `${n}`;
}

function formatRange(low, high) {
  if (low == null || high == null) return '—';
  return `${low.toFixed(2)} – ${high.toFixed(2)}`;
}

function formatRSI(n) {
  if (n == null) return '—';
  return n.toFixed(1);
}

function formatUpdatedTime(isoString) {
  const d = new Date(isoString);
  return `Updated ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
}

// ---------- Rendering ----------

function renderCard(stock) {
  const card = document.createElement('div');
  card.className = 'card';

  if (stock.error) {
    card.classList.add('card-error');
    card.innerHTML = `
      <button class="card-remove" data-symbol="${stock.symbol}" title="Remove">&times;</button>
      <div>${stock.symbol}</div>
      <div>Data unavailable right now</div>
    `;
    return card;
  }

  const isPositive = (stock.changePercent ?? 0) >= 0;

  card.innerHTML = `
    <button class="card-remove" data-symbol="${stock.symbol}" title="Remove">&times;</button>
    <div class="card-top">
      <span class="card-symbol">${stock.symbol}</span>
    </div>
    <div class="card-name">${stock.name}</div>
    <div class="card-price-row">
      <span class="card-price">${formatPrice(stock.price)}</span>
      <span class="card-change ${isPositive ? 'positive' : 'negative'}">${formatPercent(stock.changePercent)}</span>
    </div>
    <div class="card-stats">
      <div>
        <span class="stat-label">Volume</span>
        <span class="stat-value">${formatCompactNumber(stock.volume)}</span>
      </div>
      <div>
        <span class="stat-label">Market Cap</span>
        <span class="stat-value">${formatCompactNumber(stock.marketCap)}</span>
      </div>
      <div>
        <span class="stat-label">52W Range</span>
        <span class="stat-value">${formatRange(stock.weekLow52, stock.weekHigh52)}</span>
      </div>
      <div>
        <span class="stat-label">RSI (14)</span>
        <span class="stat-value">${formatRSI(stock.rsi14)}</span>
      </div>
      <div>
        <span class="stat-label">50D MA</span>
        <span class="stat-value">${formatPrice(stock.ma50)}</span>
      </div>
      <div>
        <span class="stat-label">200D MA</span>
        <span class="stat-value">${formatPrice(stock.ma200)}</span>
      </div>
    </div>
  `;

  return card;
}

function renderCards(quotes) {
  cardGrid.innerHTML = '';

  if (!quotes.length) {
    emptyState.hidden = false;
    return;
  }

  emptyState.hidden = true;
  quotes.forEach((stock) => {
    cardGrid.appendChild(renderCard(stock));
  });

  // Wire up remove buttons after rendering.
  document.querySelectorAll('.card-remove').forEach((btn) => {
    btn.addEventListener('click', () => removeTicker(btn.dataset.symbol));
  });
}

// ---------- Loading state ----------
// A full refresh can take a little while on the free data plan (it paces
// requests out to stay within the rate limit), so we clearly show that
// something's happening rather than leaving the button looking inert.

function setRefreshing(isRefreshing) {
  refreshBtn.disabled = isRefreshing;
  refreshBtn.classList.toggle('spinning', isRefreshing);
  if (isRefreshing) {
    updatedText.textContent = 'Refreshing…';
  }
}

// ---------- API calls ----------

async function loadQuotes() {
  setRefreshing(true);
  try {
    const res = await fetch('/api/quotes');
    const data = await res.json();
    renderCards(data.quotes);
    updatedText.textContent = formatUpdatedTime(data.updatedAt);
  } catch (err) {
    updatedText.textContent = 'Refresh failed — try again';
  } finally {
    setRefreshing(false);
  }
}

async function addTicker(symbol) {
  formError.hidden = true;
  addBtn.disabled = true;
  addBtn.textContent = 'Adding…';

  try {
    const res = await fetch('/api/watchlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol }),
    });
    const data = await res.json();

    if (!res.ok) {
      formError.textContent = data.error || 'Something went wrong.';
      formError.hidden = false;
      return;
    }

    tickerInput.value = '';
    await loadQuotes();
  } catch (err) {
    formError.textContent = 'Could not reach the server — please try again.';
    formError.hidden = false;
  } finally {
    addBtn.disabled = false;
    addBtn.textContent = 'Add';
  }
}

async function removeTicker(symbol) {
  await fetch(`/api/watchlist/${encodeURIComponent(symbol)}`, { method: 'DELETE' });
  await loadQuotes();
}

// ---------- Event listeners ----------

addForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const symbol = tickerInput.value.trim().toUpperCase();
  if (symbol) addTicker(symbol);
});

refreshBtn.addEventListener('click', loadQuotes);

// ---------- Init ----------

loadQuotes();
