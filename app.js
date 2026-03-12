/* ============================================================
   ASSET TRACKER — Application Logic
   State management, rendering, modal flow, event handling
   ============================================================ */

'use strict';

// ── Constants ─────────────────────────────────────────────────
const STORAGE_KEY     = 'assetTracker_portfolio';
const AUTO_REFRESH_MS = 5 * 60 * 1000; // 5 minutes

// ── State ─────────────────────────────────────────────────────
let portfolio = {
  assets:      [],
  lastRefresh: null,
};

let ui = {
  filter:         'all',
  sortBy:         'value',
  sortDir:        'desc',
  modalOpen:      false,
  modalMode:      'add',  // 'add' | 'edit'
  currentType:    null,
  selectedResult: null,
  editingId:      null,
  isRefreshing:   false,
  searchDebounce: null,
};

// ── ID / UUID ─────────────────────────────────────────────────
function generateId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// ── Formatters ────────────────────────────────────────────────
function formatCurrency(n, decimals) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  const d = decimals !== undefined ? decimals : (Math.abs(n) < 1 ? 4 : 2);
  return new Intl.NumberFormat('en-US', {
    style:    'currency',
    currency: 'USD',
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  }).format(n);
}

function formatPercent(n) {
  if (n === null || n === undefined || isNaN(n)) return 'N/A';
  const sign = n >= 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function formatQuantity(n) {
  if (n === null || n === undefined) return '0';
  if (n >= 1)    return parseFloat(n.toFixed(4)).toString();
  if (n >= 0.01) return parseFloat(n.toFixed(6)).toString();
  return parseFloat(n.toFixed(8)).toString();
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60000)   return 'just now';
  if (diff < 3600000)  return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return new Date(ts).toLocaleDateString();
}

// Format a "YYYY-MM-DD" purchase date string for display
function formatPurchaseDate(dateStr) {
  if (!dateStr) return null;
  // Append T00:00:00 to avoid UTC shift
  const d = new Date(`${dateStr}T00:00:00`);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// Returns "45d" or "3mo 12d" from a "YYYY-MM-DD" string to today
function holdDuration(dateStr) {
  if (!dateStr) return null;
  const d   = new Date(`${dateStr}T00:00:00`);
  if (isNaN(d.getTime())) return null;
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days < 0)   return null;
  if (days < 30)  return `${days}d`;
  const mo = Math.floor(days / 30);
  const rem = days - mo * 30;
  return rem > 0 ? `${mo}mo ${rem}d` : `${mo}mo`;
}

// ── localStorage ──────────────────────────────────────────────
function savePortfolio() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(portfolio));
  } catch (e) {
    showToast('Storage full — try removing some assets', 'error');
  }
}

function loadPortfolio() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    portfolio.assets      = Array.isArray(data.assets) ? data.assets : [];
    portfolio.lastRefresh = data.lastRefresh || null;
  } catch (e) {
    console.warn('Failed to load portfolio:', e);
  }
}

// ── Portfolio Calculations ────────────────────────────────────
function calcPortfolioStats() {
  const { assets } = portfolio;
  const priced   = assets.filter((a) => a.currentPrice != null);
  const withCost = assets.filter((a) => a.currentPrice != null && a.purchasePrice != null);

  const totalValue = priced.reduce((s, a) => s + a.currentPrice * a.quantity, 0);
  const realPL     = withCost.length
    ? withCost.reduce((s, a) => s + (a.currentPrice - a.purchasePrice) * a.quantity, 0)
    : null;

  // Weighted 24h change (only assets that have change data)
  const withChange  = priced.filter((a) => a.change24h != null);
  const changeValue = withChange.reduce((s, a) => s + a.currentPrice * a.quantity, 0);
  const change24h   = changeValue > 0
    ? withChange.reduce((s, a) => s + a.change24h * (a.currentPrice * a.quantity) / changeValue, 0)
    : null;

  return { totalValue, realPL, change24h };
}

function calcAssetPL(asset) {
  if (asset.currentPrice == null || asset.purchasePrice == null) return null;
  return (asset.currentPrice - asset.purchasePrice) * asset.quantity;
}

function calcAssetPLPct(asset) {
  if (asset.currentPrice == null || asset.purchasePrice == null || asset.purchasePrice === 0) return null;
  return ((asset.currentPrice - asset.purchasePrice) / asset.purchasePrice) * 100;
}

// ── Sorting ───────────────────────────────────────────────────
function sortAssets(assets) {
  const mult = ui.sortDir === 'desc' ? -1 : 1;
  return [...assets].sort((a, b) => {
    switch (ui.sortBy) {
      case 'value':
        return mult * ((b.currentPrice * b.quantity || 0) - (a.currentPrice * a.quantity || 0));
      case 'pl_pct':
        return mult * ((calcAssetPLPct(b) ?? -Infinity) - (calcAssetPLPct(a) ?? -Infinity));
      case 'pl_abs':
        return mult * ((calcAssetPL(b) ?? -Infinity) - (calcAssetPL(a) ?? -Infinity));
      case 'change24h':
        return mult * ((b.change24h ?? -Infinity) - (a.change24h ?? -Infinity));
      case 'price':
        return mult * ((b.currentPrice || 0) - (a.currentPrice || 0));
      case 'name':
        return mult * a.name.localeCompare(b.name);
      case 'date_added':
        return mult * ((b.dateAdded || 0) - (a.dateAdded || 0));
      case 'date_purchased': {
        const da = a.purchaseDate ? new Date(`${a.purchaseDate}T00:00:00`).getTime() : 0;
        const db = b.purchaseDate ? new Date(`${b.purchaseDate}T00:00:00`).getTime() : 0;
        return mult * (db - da);
      }
      default:
        return 0;
    }
  });
}

// ── Toast ─────────────────────────────────────────────────────
function showToast(msg, type = 'info') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast toast-${type} visible`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove('visible'), 3500);
}

// ── Mandala Background ────────────────────────────────────────
function generateMandala() {
  const svg = document.getElementById('mandalaSvg');
  if (!svg) return;
  svg.setAttribute('viewBox', '0 0 800 800');
  const cx = 400, cy = 400;
  const NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs) {
    const e = document.createElementNS(NS, tag);
    Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
    return e;
  }

  function polarToCartesian(angleDeg, r) {
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  // Concentric rings
  [385, 365, 320, 280, 250, 200, 160, 120, 80, 40, 16].forEach((r, i) => {
    const colors = ['#c9a84c','#7b5ea7','#c9a84c','#7b5ea7','#c9a84c','#7b5ea7','#c9a84c','#7b5ea7','#c9a84c','#c9a84c','#7b5ea7'];
    const widths = [0.4, 0.3, 0.4, 0.3, 0.5, 0.3, 0.5, 0.6, 0.8, 1, 1.5];
    svg.appendChild(el('circle', { cx, cy, r, fill: 'none', stroke: colors[i], 'stroke-width': widths[i] }));
  });

  // Outer ring of petals (24)
  for (let i = 0; i < 24; i++) {
    svg.appendChild(el('ellipse', { cx: 400, cy: 325, rx: 9, ry: 42, fill: 'none', stroke: '#c9a84c', 'stroke-width': '0.5', transform: `rotate(${i * 15} 400 400)` }));
  }
  // Second ring (16)
  for (let i = 0; i < 16; i++) {
    svg.appendChild(el('ellipse', { cx: 400, cy: 222, rx: 10, ry: 50, fill: 'none', stroke: '#7b5ea7', 'stroke-width': '0.6', transform: `rotate(${i * 22.5 + 11.25} 400 400)` }));
  }
  // Third ring (12)
  for (let i = 0; i < 12; i++) {
    svg.appendChild(el('ellipse', { cx: 400, cy: 145, rx: 11, ry: 48, fill: 'none', stroke: '#c9a84c', 'stroke-width': '0.7', transform: `rotate(${i * 30} 400 400)` }));
  }
  // Innermost (8)
  for (let i = 0; i < 8; i++) {
    svg.appendChild(el('ellipse', { cx: 400, cy: 70, rx: 8, ry: 32, fill: 'none', stroke: '#7b5ea7', 'stroke-width': '0.9', transform: `rotate(${i * 45} 400 400)` }));
  }
  // Outer dots (24)
  for (let i = 0; i < 24; i++) {
    const p = polarToCartesian(i * 15, 360);
    svg.appendChild(el('circle', { cx: p.x, cy: p.y, r: 2, fill: '#c9a84c' }));
  }
  // Middle dots (16)
  for (let i = 0; i < 16; i++) {
    const p = polarToCartesian(i * 22.5, 275);
    svg.appendChild(el('circle', { cx: p.x, cy: p.y, r: 2.5, fill: '#7b5ea7' }));
  }
  // Inner tick marks (12)
  for (let i = 0; i < 12; i++) {
    const p1 = polarToCartesian(i * 30, 115);
    const p2 = polarToCartesian(i * 30, 128);
    svg.appendChild(el('line', { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, stroke: '#c9a84c', 'stroke-width': '1.5' }));
  }
  // Outer tick marks (24)
  for (let i = 0; i < 24; i++) {
    const p1 = polarToCartesian(i * 15, 375);
    const p2 = polarToCartesian(i * 15, 385);
    svg.appendChild(el('line', { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, stroke: '#c9a84c', 'stroke-width': '1' }));
  }
  // Center star (8-pointed)
  const starPts = [];
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? 34 : 18;
    const p = polarToCartesian(i * 45, r);
    starPts.push(`${p.x},${p.y}`);
  }
  svg.appendChild(el('polygon', { points: starPts.join(' '), fill: 'none', stroke: '#c9a84c', 'stroke-width': '1.2' }));
  // Inner arc diamonds (8)
  for (let i = 0; i < 8; i++) {
    const p = polarToCartesian(i * 45 + 22.5, 55);
    svg.appendChild(el('circle', { cx: p.x, cy: p.y, r: 3, fill: '#7b5ea7' }));
  }
}

// ── Rendering ─────────────────────────────────────────────────
function render() {
  renderStatsBar();
  renderFilterTabs();
  renderTopMovers();
  renderAssetGrid();
  updateLastRefreshLabel();
}

function renderStatsBar() {
  const stats = calcPortfolioStats();
  const $     = (id) => document.getElementById(id);

  $('statTotalValue').textContent = formatCurrency(stats.totalValue);

  const changeEl = $('stat24h');
  changeEl.textContent = stats.change24h != null ? formatPercent(stats.change24h) : '—';
  changeEl.className   = `stat-value ${(stats.change24h ?? 0) > 0 ? 'positive' : (stats.change24h ?? 0) < 0 ? 'negative' : ''}`;

  const plEl = $('statPL');
  plEl.textContent = stats.realPL != null ? formatCurrency(stats.realPL) : '—';
  plEl.className   = `stat-value ${(stats.realPL ?? 0) > 0 ? 'positive' : (stats.realPL ?? 0) < 0 ? 'negative' : ''}`;

  $('statCount').textContent = portfolio.assets.length;
}

function renderFilterTabs() {
  document.querySelectorAll('.tab').forEach((tab) => {
    const isActive = tab.dataset.filter === ui.filter;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', isActive);
  });
}

function renderTopMovers() {
  const el         = document.getElementById('topMovers');
  const withChange = portfolio.assets.filter((a) => a.change24h != null && a.currentPrice != null);

  if (withChange.length < 2) {
    el.style.display = 'none';
    return;
  }

  el.style.display = '';
  const sorted  = [...withChange].sort((a, b) => b.change24h - a.change24h);
  const gainers = sorted.slice(0, 3);
  const losers  = sorted.slice(-3).reverse();

  renderMoversList('topGainers', gainers, 'gain');
  renderMoversList('topLosers',  losers,  'loss');
}

function renderMoversList(containerId, assets, cls) {
  const el = document.getElementById(containerId);
  el.innerHTML = assets.map((a) =>
    `<span class="mover-chip ${cls}">${escHtml(a.displayTicker)} ${escHtml(formatPercent(a.change24h))}</span>`
  ).join('');
}

function renderAssetGrid() {
  const grid    = document.getElementById('assetGrid');
  const emptyEl = document.getElementById('emptyState');

  const { assets } = portfolio;
  const filtered   = ui.filter === 'all' ? assets : assets.filter((a) => a.type === ui.filter);
  const sorted     = sortAssets(filtered);

  if (assets.length === 0) {
    emptyEl.style.display = '';
    grid.querySelectorAll('.asset-card').forEach((c) => c.remove());
    return;
  }

  emptyEl.style.display = 'none';
  grid.querySelectorAll('.asset-card, .no-filter-results').forEach((c) => c.remove());

  if (sorted.length === 0) {
    const msg = document.createElement('p');
    msg.className         = 'search-placeholder no-filter-results';
    msg.style.gridColumn  = '1/-1';
    msg.style.padding     = '60px 0';
    msg.textContent       = `No ${ui.filter} assets in your portfolio.`;
    grid.appendChild(msg);
    return;
  }

  sorted.forEach((asset) => {
    const div = document.createElement('article');
    div.className  = `asset-card card-${asset.type}`;
    div.dataset.id = asset.id;
    div.innerHTML  = buildAssetCardHTML(asset);
    grid.appendChild(div);
  });
}

function buildAssetCardHTML(asset) {
  const price      = asset.currentPrice;
  const value      = price != null ? formatCurrency(price * asset.quantity) : null;
  const change     = asset.change24h;
  const changeClass = change > 0 ? 'positive' : change < 0 ? 'negative' : 'neutral';
  const pl         = calcAssetPL(asset);
  const plPct      = calcAssetPLPct(asset);
  const holdStr    = holdDuration(asset.purchaseDate);
  const buyDateStr = formatPurchaseDate(asset.purchaseDate);

  // CS estimated cashout
  const discount         = (AssetAPI.CS_THIRD_PARTY_DISCOUNT ?? 0.70);
  const showCashout      = asset.type === 'cs' && price != null;
  const cashoutPrice     = showCashout ? price * discount : null;
  const cashoutPct       = Math.round((1 - discount) * 100);

  const imgHtml = asset.image
    ? `<img class="asset-img" src="${escHtml(asset.image)}" alt="${escHtml(asset.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
    : '';
  const placeholderStyle = asset.image ? 'style="display:none"' : '';
  const placeholderHtml  = `<div class="asset-img-placeholder" ${placeholderStyle}>${escHtml((asset.displayTicker || '?')[0])}</div>`;

  return `
    <div class="card-header">
      ${imgHtml}
      ${placeholderHtml}
      <div class="card-title-group">
        <span class="asset-name" title="${escHtml(asset.name)}">${escHtml(asset.name)}</span>
        <span class="asset-ticker">${escHtml(asset.displayTicker)}</span>
      </div>
      <span class="asset-type-badge">${escHtml(asset.type.toUpperCase())}</span>
    </div>
    <div class="card-divider"></div>
    <div class="card-body">

      <div class="price-row">
        <span class="current-price">
          ${price != null
            ? escHtml(formatCurrency(price))
            : '<span class="loading-pulse">Fetching…</span>'
          }
        </span>
        <span class="change-badge ${changeClass}">${escHtml(change != null ? formatPercent(change) : 'N/A')}</span>
      </div>

      ${asset.purchasePrice != null ? `
        <div class="card-bought-row">
          <span class="card-bought-label">Bought @</span>
          <span class="card-bought-value">${escHtml(formatCurrency(asset.purchasePrice))}</span>
        </div>
      ` : ''}

      ${showCashout ? `
        <div class="card-cashout-row">
          <span class="card-cashout-label">Est. Cashout <span class="card-cashout-badge">−${cashoutPct}%</span></span>
          <span class="card-cashout-value">${escHtml(formatCurrency(cashoutPrice))}</span>
        </div>
      ` : ''}

      <div class="card-data-row">
        <span class="card-data-label">Qty</span>
        <span class="card-data-value">${escHtml(formatQuantity(asset.quantity))}</span>
      </div>
      <div class="card-data-row">
        <span class="card-data-label">Value</span>
        <span class="card-data-value">${value ? escHtml(value) : '—'}</span>
      </div>

      ${pl != null ? `
        <div class="card-data-row">
          <span class="card-data-label">P&amp;L</span>
          <span class="card-data-value pl-value ${pl >= 0 ? 'positive' : 'negative'}">
            ${escHtml(formatCurrency(pl))} (${escHtml(formatPercent(plPct))})
          </span>
        </div>
      ` : ''}

      ${buyDateStr ? `
        <div class="card-date-row">
          🗓 ${escHtml(buyDateStr)}${holdStr ? ` · <span style="color: var(--text-muted)">${escHtml(holdStr)} held</span>` : ''}
        </div>
      ` : ''}

      ${asset.priceError ? `
        <p class="price-error">⚠ ${escHtml(asset.priceError)}</p>
      ` : ''}
    </div>
    <div class="card-footer">
      <span class="card-last-updated">${asset.lastUpdated ? escHtml(formatRelativeTime(asset.lastUpdated)) : 'Not fetched'}</span>
      <div class="card-actions">
        <button class="btn-card-edit"   data-id="${escHtml(asset.id)}" aria-label="Edit ${escHtml(asset.name)}">Edit</button>
        <button class="btn-card-delete" data-id="${escHtml(asset.id)}" aria-label="Delete ${escHtml(asset.name)}">✕</button>
      </div>
    </div>
  `;
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function updateLastRefreshLabel() {
  const el = document.getElementById('lastRefreshLabel');
  if (!el) return;
  el.textContent = portfolio.lastRefresh
    ? `Updated ${formatRelativeTime(portfolio.lastRefresh)}`
    : '';
}

// ── Modal ─────────────────────────────────────────────────────
function openModal() {
  ui.modalOpen      = true;
  ui.modalMode      = 'add';
  ui.currentType    = null;
  ui.selectedResult = null;
  showStep('Type');
  const overlay = document.getElementById('modalOverlay');
  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');
  document.getElementById('modalClose').focus();
}

function closeModal() {
  ui.modalOpen = false;
  const overlay = document.getElementById('modalOverlay');
  overlay.classList.remove('open');
  overlay.setAttribute('aria-hidden', 'true');
  // Reset form fields
  ['searchInput', 'inputQuantity', 'inputPurchasePrice', 'editQuantity', 'editPurchasePrice'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  ['inputPurchaseDate', 'editPurchaseDate'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  document.getElementById('searchResults').innerHTML =
    '<p class="search-placeholder" id="searchPlaceholder">Start typing to search</p>';
  document.getElementById('searchSpinner').classList.add('hidden');
}

function showStep(step) {
  document.querySelectorAll('.modal-step').forEach((s) => s.classList.add('hidden'));
  const el = document.getElementById(`step${step}`);
  if (el) el.classList.remove('hidden');
}

// ── Search ────────────────────────────────────────────────────
function setSearchTitle(type) {
  const titles = { stock: 'Search Stocks', crypto: 'Search Crypto', pokemon: 'Search Pokemon Cards', cs: 'Search CS Items' };
  const hints  = {
    stock:   'Enter a company name or ticker symbol (e.g. Apple, AAPL)',
    crypto:  'Search by coin name or symbol (e.g. Bitcoin, ETH)',
    pokemon: 'Search by card name (e.g. Charizard, Pikachu)',
    cs:      'Search by item name (e.g. AK-47 Redline, Butterfly Knife)',
  };
  document.getElementById('searchTitle').textContent = titles[type] || 'Search';
  document.getElementById('searchHint').textContent  = hints[type] || '';
}

async function performSearch(query, type) {
  const spinner = document.getElementById('searchSpinner');
  const results = document.getElementById('searchResults');

  spinner.classList.remove('hidden');
  results.innerHTML = '';

  try {
    let items = [];
    if (type === 'crypto')  items = await AssetAPI.searchCrypto(query);
    else if (type === 'stock')   items = await AssetAPI.searchStock(query);
    else if (type === 'pokemon') items = await AssetAPI.searchPokemon(query);
    else if (type === 'cs')      items = await AssetAPI.searchCS(query);

    if (!items.length) {
      results.innerHTML = `<p class="result-no-items">No results found for "${escHtml(query)}"</p>`;
      return;
    }

    items.forEach((item) => {
      const div = document.createElement('div');
      div.className = 'search-result-item';
      div.setAttribute('role', 'option');
      div.setAttribute('tabindex', '0');

      const imgHtml = item.image
        ? `<img class="result-img" src="${escHtml(item.image)}" alt="${escHtml(item.name)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" loading="lazy">
           <div class="result-img-placeholder" style="display:none">${escHtml((item.ticker || item.name)[0])}</div>`
        : `<div class="result-img-placeholder">${escHtml((item.ticker || item.name)[0])}</div>`;

      const rankTxt = item.rank ? ` #${item.rank}` : '';
      const setTxt  = item.set  ? ` · ${item.set}` : '';
      const metaTxt = item.meta ? ` · ${item.meta}` : '';
      const metaLine = `${item.ticker || ''}${rankTxt}${setTxt}${metaTxt}`;
      const priceTxt = item.price != null ? formatCurrency(item.price) : '';

      div.innerHTML = `
        ${imgHtml}
        <div class="result-info">
          <div class="result-name">${escHtml(item.fullName || item.name)}</div>
          <div class="result-meta">${escHtml(metaLine)}</div>
        </div>
        ${priceTxt ? `<span class="result-price">${escHtml(priceTxt)}</span>` : ''}
      `;

      div.addEventListener('click', () => selectResult(item));
      div.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') selectResult(item); });
      results.appendChild(div);
    });

  } catch (e) {
    results.innerHTML = `<p class="result-no-items">Search error: ${escHtml(e.message)}. Check your connection.</p>`;
  } finally {
    spinner.classList.add('hidden');
  }
}

function selectResult(item) {
  ui.selectedResult = item;
  renderSelectedPreview(item, 'selectedPreview');
  document.getElementById('inputQuantity').value      = '';
  document.getElementById('inputPurchasePrice').value = '';
  document.getElementById('inputPurchaseDate').value  = '';
  showStep('Details');
  document.getElementById('inputQuantity').focus();
}

function renderSelectedPreview(item, containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const imgHtml = item.image
    ? `<img class="preview-img" src="${escHtml(item.image)}" alt="${escHtml(item.name)}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" loading="lazy">
       <div class="preview-img-placeholder" style="display:none">${escHtml((item.ticker || item.name)[0])}</div>`
    : `<div class="preview-img-placeholder">${escHtml((item.ticker || item.name)[0])}</div>`;

  const priceTxt = item.price != null ? formatCurrency(item.price) : null;
  el.innerHTML = `
    ${imgHtml}
    <div class="preview-info">
      <div class="preview-name">${escHtml(item.fullName || item.name)}</div>
      <div class="preview-ticker">${escHtml(item.ticker || item.id)}${priceTxt ? ` · ${escHtml(priceTxt)}` : ''}</div>
    </div>
  `;
}

// ── Asset CRUD ────────────────────────────────────────────────
function handleConfirmAdd() {
  const qVal   = parseFloat(document.getElementById('inputQuantity').value);
  const pVal   = parseFloat(document.getElementById('inputPurchasePrice').value);
  const dStr   = document.getElementById('inputPurchaseDate').value || null;

  if (!ui.selectedResult) return;
  if (isNaN(qVal) || qVal <= 0) {
    showToast('Please enter a valid quantity', 'error');
    document.getElementById('inputQuantity').focus();
    return;
  }

  const result   = ui.selectedResult;
  const newAsset = {
    id:            generateId(),
    type:          ui.currentType,
    name:          result.fullName || result.name,
    identifier:    result.id,
    displayTicker: result.ticker || result.id,
    quantity:      qVal,
    purchasePrice: !isNaN(pVal) && pVal > 0 ? pVal : null,
    purchaseDate:  dStr,
    dateAdded:     Date.now(),
    currentPrice:  result.price || null,
    change24h:     null,
    image:         result.image || null,
    lastUpdated:   result.price != null ? Date.now() : null,
    priceError:    null,
  };

  portfolio.assets.unshift(newAsset);
  savePortfolio();
  render();
  closeModal();
  showToast(`${newAsset.name} added!`, 'success');

  // Fetch live price in background if none yet or if it's a stock (always refresh)
  if (newAsset.currentPrice == null || newAsset.type === 'stock') {
    fetchSingleAssetPrice(newAsset.id);
  }
}

async function fetchSingleAssetPrice(id) {
  const asset = portfolio.assets.find((a) => a.id === id);
  if (!asset) return;
  try {
    let price = null, change24h = null;
    switch (asset.type) {
      case 'crypto': {
        const map = await AssetAPI.fetchCryptoPrices([asset.identifier]);
        const p   = map.get(asset.identifier);
        if (p) { price = p.currentPrice; change24h = p.change24h; if (p.image) asset.image = p.image; }
        break;
      }
      case 'stock': {
        const p = await AssetAPI.fetchStockPrice(asset.identifier);
        price = p.currentPrice; change24h = p.change24h;
        break;
      }
      case 'pokemon':
        price = await AssetAPI.fetchPokemonPrice(asset.identifier);
        break;
      case 'cs':
        price = await AssetAPI.fetchCSPrice(asset.identifier);
        break;
    }
    if (price != null) {
      asset.currentPrice = price;
      asset.change24h    = change24h;
      asset.lastUpdated  = Date.now();
      asset.priceError   = null;
      savePortfolio();
      render();
    }
  } catch (e) {
    const a = portfolio.assets.find((x) => x.id === id);
    if (a) { a.priceError = e.message; savePortfolio(); render(); }
  }
}

function handleDeleteAsset(id) {
  const asset = portfolio.assets.find((a) => a.id === id);
  if (!asset) return;
  if (!confirm(`Remove "${asset.name}" from your portfolio?`)) return;
  portfolio.assets = portfolio.assets.filter((a) => a.id !== id);
  savePortfolio();
  render();
  showToast(`${asset.name} removed`, 'info');
}

function handleEditAsset(id) {
  const asset = portfolio.assets.find((a) => a.id === id);
  if (!asset) return;

  ui.modalMode = 'edit';
  ui.editingId = id;

  renderSelectedPreview({
    name:   asset.name,
    ticker: asset.displayTicker,
    image:  asset.image,
    id:     asset.identifier,
  }, 'editPreview');

  document.getElementById('editQuantity').value      = asset.quantity;
  document.getElementById('editPurchasePrice').value = asset.purchasePrice ?? '';
  document.getElementById('editPurchaseDate').value  = asset.purchaseDate ?? '';

  showStep('Edit');
  const overlay = document.getElementById('modalOverlay');
  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');
}

function handleSaveEdit() {
  const qVal = parseFloat(document.getElementById('editQuantity').value);
  const pVal = parseFloat(document.getElementById('editPurchasePrice').value);
  const dStr = document.getElementById('editPurchaseDate').value || null;

  if (isNaN(qVal) || qVal <= 0) {
    showToast('Please enter a valid quantity', 'error');
    return;
  }

  const asset = portfolio.assets.find((a) => a.id === ui.editingId);
  if (!asset) return;

  asset.quantity      = qVal;
  asset.purchasePrice = !isNaN(pVal) && pVal > 0 ? pVal : null;
  asset.purchaseDate  = dStr;

  savePortfolio();
  render();
  closeModal();
  showToast('Asset updated', 'success');
}

// ── Refresh All ───────────────────────────────────────────────
async function handleRefresh() {
  if (ui.isRefreshing) return;
  if (!portfolio.assets.length) { showToast('Add some assets first', 'info'); return; }

  ui.isRefreshing = true;
  const btn      = document.getElementById('btnRefresh');
  btn.classList.add('refreshing');
  btn.disabled = true;

  try {
    const updated = await AssetAPI.refreshAllPrices(portfolio.assets, (pct) => {
      btn.querySelector('span:last-child').textContent = `${pct}%`;
    });
    portfolio.assets      = updated;
    portfolio.lastRefresh = Date.now();
    savePortfolio();
    render();
    showToast('Prices updated!', 'success');
  } catch (e) {
    showToast(`Refresh error: ${e.message}`, 'error');
  } finally {
    ui.isRefreshing = false;
    btn.classList.remove('refreshing');
    btn.disabled = false;
    btn.querySelector('span:last-child').textContent = 'Refresh';
  }
}

// ── Event Wiring ──────────────────────────────────────────────
function bindEvents() {
  // FAB + empty state
  document.getElementById('fabAdd').addEventListener('click', openModal);
  document.getElementById('btnAddEmpty').addEventListener('click', openModal);

  // Modal close
  document.getElementById('modalClose').addEventListener('click', closeModal);
  document.getElementById('modalOverlay').addEventListener('click', (e) => {
    if (e.target === document.getElementById('modalOverlay')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ui.modalOpen) closeModal();
  });

  // Type selector
  document.getElementById('stepType').addEventListener('click', (e) => {
    const btn = e.target.closest('.type-btn');
    if (!btn) return;
    ui.currentType = btn.dataset.type;
    setSearchTitle(ui.currentType);
    showStep('Search');
    document.getElementById('searchInput').focus();
  });

  // Back buttons
  document.getElementById('btnBack').addEventListener('click', () => showStep('Type'));
  document.getElementById('btnBackToSearch').addEventListener('click', () => showStep('Search'));

  // Search (debounced)
  document.getElementById('searchInput').addEventListener('input', (e) => {
    const query = e.target.value.trim();
    clearTimeout(ui.searchDebounce);
    if (query.length < 2) {
      document.getElementById('searchResults').innerHTML = '<p class="search-placeholder">Start typing to search</p>';
      document.getElementById('searchSpinner').classList.add('hidden');
      return;
    }
    ui.searchDebounce = setTimeout(() => performSearch(query, ui.currentType), 380);
  });

  // Confirm add / save edit
  document.getElementById('btnConfirmAdd').addEventListener('click', handleConfirmAdd);
  document.getElementById('inputQuantity').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleConfirmAdd();
  });
  document.getElementById('btnSaveEdit').addEventListener('click', handleSaveEdit);

  // Refresh button
  document.getElementById('btnRefresh').addEventListener('click', handleRefresh);

  // Filter tabs
  document.getElementById('filterTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    ui.filter = tab.dataset.filter;
    render();
  });

  // Sort dropdown + direction button
  document.getElementById('sortSelect').addEventListener('change', (e) => {
    ui.sortBy = e.target.value;
    render();
  });
  document.getElementById('sortDirBtn').addEventListener('click', () => {
    ui.sortDir = ui.sortDir === 'desc' ? 'asc' : 'desc';
    document.getElementById('sortDirBtn').textContent = ui.sortDir === 'desc' ? '↓' : '↑';
    render();
  });

  // Asset grid: delete + edit (event delegation)
  document.getElementById('assetGrid').addEventListener('click', (e) => {
    const del  = e.target.closest('.btn-card-delete');
    const edit = e.target.closest('.btn-card-edit');
    if (del)  handleDeleteAsset(del.dataset.id);
    if (edit) handleEditAsset(edit.dataset.id);
  });
}

// ── Init ──────────────────────────────────────────────────────
function init() {
  loadPortfolio();
  generateMandala();
  render();
  bindEvents();

  // Auto-refresh prices if stale
  const msSinceRefresh = Date.now() - (portfolio.lastRefresh || 0);
  if (portfolio.assets.length > 0 && msSinceRefresh > AUTO_REFRESH_MS) {
    setTimeout(handleRefresh, 1000);
  }

  // Periodic refresh while page is visible
  setInterval(() => {
    if (!document.hidden && portfolio.assets.length > 0) handleRefresh();
  }, AUTO_REFRESH_MS);
}

init();
