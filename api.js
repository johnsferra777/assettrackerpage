/* ============================================================
   ASSET TRACKER — API Layer
   All price fetching via free public APIs (no paid keys required)
   ============================================================ */

'use strict';

// ── Configuration ─────────────────────────────────────────────
// Pokemon TCG API: get a free key at https://pokemontcg.io/
// (optional — raises rate limit from 1000/day to 20000/day)
const POKEMON_API_KEY = '';

// Stock API provider: 'yahoo' (default) or 'finnhub'
// To use Finnhub (more reliable): get free key at https://finnhub.io/
// then set STOCK_API_PROVIDER = 'finnhub' and paste your key below
const STOCK_API_PROVIDER = 'yahoo';
const FINNHUB_API_KEY    = '';

// CS Items: estimated 3rd-party cashout rate (Skinport, DMarket, etc. typically pay ~70% of Steam price)
const CS_THIRD_PARTY_DISCOUNT = 0.70;

// CORS proxy (used for Yahoo Finance and Steam Market)
const PROXY = 'https://api.allorigins.win/raw?url=';

// ── Helpers ───────────────────────────────────────────────────
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') throw new Error('Request timed out');
    throw e;
  }
}

// Wrap a URL through the allorigins CORS proxy (double encodes correctly)
function proxied(url) {
  return `${PROXY}${encodeURIComponent(url)}`;
}

// Parse Steam-style price strings like "$48.79" → 48.79
function parseSteamPrice(str) {
  if (!str) return null;
  const n = parseFloat(str.replace(/[^0-9.]/g, ''));
  return isNaN(n) ? null : n;
}

// Build Steam item image URL from icon_url fragment
function steamImgUrl(iconPath) {
  if (!iconPath) return null;
  return `https://community.akamai.steamstatic.com/economy/image/${iconPath}/96fx96f`;
}

// Extract the best available TCGPlayer market price from a Pokemon card object
function getPokemonCardPrice(tcgplayer) {
  if (!tcgplayer || !tcgplayer.prices) return null;
  const p = tcgplayer.prices;
  return (
    p.holofoil?.market ??
    p['1stEditionHolofoil']?.market ??
    p.unlimitedHolofoil?.market ??
    p.reverseHolofoil?.market ??
    p.normal?.market ??
    p.unlimited?.market ??
    p['1stEdition']?.market ??
    null
  );
}

// Get all price variants from a Pokemon card's TCGPlayer data
function getPokemonPriceVariants(tcgplayer) {
  if (!tcgplayer || !tcgplayer.prices) return [];
  const labels = {
    holofoil: 'Holo',
    '1stEditionHolofoil': '1st Ed. Holo',
    unlimitedHolofoil: 'Unlim. Holo',
    reverseHolofoil: 'Reverse Holo',
    normal: 'Normal',
    unlimited: 'Unlimited',
    '1stEdition': '1st Edition',
  };
  return Object.entries(labels)
    .filter(([key]) => tcgplayer.prices[key]?.market != null)
    .map(([key, label]) => ({ key, label, price: tcgplayer.prices[key].market }));
}

// ── CRYPTO ───────────────────────────────────────────────────
async function searchCrypto(query) {
  const data = await fetchWithTimeout(
    `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(query)}`
  );
  if (!data.coins) return [];
  return data.coins.slice(0, 12).map((c) => ({
    id:          c.id,
    name:        c.name,
    ticker:      (c.symbol || c.id).toUpperCase(),
    image:       c.large || c.thumb || null,
    rank:        c.market_cap_rank,
    type:        'crypto',
  }));
}

async function fetchCryptoPrices(identifiers) {
  if (!identifiers.length) return new Map();
  const ids = identifiers.join(',');
  const data = await fetchWithTimeout(
    `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids)}&order=market_cap_desc&sparkline=false&per_page=250`
  );
  const map = new Map();
  if (Array.isArray(data)) {
    data.forEach((coin) => {
      map.set(coin.id, {
        currentPrice: coin.current_price,
        change24h:    coin.price_change_percentage_24h,
        image:        coin.image || null,
      });
    });
  }
  return map;
}

// ── STOCKS ───────────────────────────────────────────────────
async function searchStock(query) {
  if (STOCK_API_PROVIDER === 'finnhub' && FINNHUB_API_KEY) {
    return _searchStockFinnhub(query);
  }
  return _searchStockYahoo(query);
}

async function _searchStockYahoo(query) {
  const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0&enableFuzzyQuery=false`;
  const data = await fetchWithTimeout(proxied(url));
  const quotes = data?.quotes || [];
  return quotes
    .filter((q) => q.quoteType === 'EQUITY' || q.quoteType === 'ETF' || q.quoteType === 'INDEX')
    .slice(0, 10)
    .map((q) => ({
      id:     q.symbol,
      name:   q.longname || q.shortname || q.symbol,
      ticker: q.symbol,
      image:  null,
      type:   'stock',
      meta:   q.exchDisp || '',
    }));
}

async function _searchStockFinnhub(query) {
  const data = await fetchWithTimeout(
    `https://finnhub.io/api/v1/search?q=${encodeURIComponent(query)}&token=${FINNHUB_API_KEY}`
  );
  const results = data?.result || [];
  return results.slice(0, 10).map((r) => ({
    id:     r.symbol,
    name:   r.description || r.symbol,
    ticker: r.displaySymbol || r.symbol,
    image:  null,
    type:   'stock',
    meta:   r.type || '',
  }));
}

async function fetchStockPrice(ticker) {
  if (STOCK_API_PROVIDER === 'finnhub' && FINNHUB_API_KEY) {
    return _fetchStockPriceFinnhub(ticker);
  }
  return _fetchStockPriceYahoo(ticker);
}

async function _fetchStockPriceYahoo(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/quote?symbols=${encodeURIComponent(ticker)}`;
  const data = await fetchWithTimeout(proxied(url));
  const result = data?.quoteResponse?.result?.[0];
  if (!result) throw new Error('Ticker not found or no price data');
  return {
    currentPrice: result.regularMarketPrice,
    change24h:    result.regularMarketChangePercent,
    name:         result.shortName || result.longName || ticker,
  };
}

async function _fetchStockPriceFinnhub(ticker) {
  const data = await fetchWithTimeout(
    `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(ticker)}&token=${FINNHUB_API_KEY}`
  );
  if (!data || data.c === 0) throw new Error('Ticker not found');
  return {
    currentPrice: data.c,
    change24h:    data.dp,
    name:         ticker,
  };
}

// ── POKEMON ───────────────────────────────────────────────────
async function searchPokemon(query) {
  const headers = POKEMON_API_KEY ? { 'X-Api-Key': POKEMON_API_KEY } : {};
  const safeQuery = encodeURIComponent(`name:${query}*`);
  const data = await fetchWithTimeout(
    `https://api.pokemontcg.io/v2/cards?q=${safeQuery}&pageSize=12&orderBy=-set.releaseDate`,
    { headers }
  );
  const cards = data?.data || [];
  return cards.map((card) => {
    const price = getPokemonCardPrice(card.tcgplayer);
    const variants = getPokemonPriceVariants(card.tcgplayer);
    return {
      id:       card.id,
      name:     card.name,
      fullName: `${card.name} · ${card.set?.name || ''}`,
      ticker:   card.id,
      image:    card.images?.small || null,
      type:     'pokemon',
      price,
      variants,
      set:      card.set?.name || '',
      rarity:   card.rarity || '',
    };
  });
}

async function fetchPokemonPrice(cardId) {
  const headers = POKEMON_API_KEY ? { 'X-Api-Key': POKEMON_API_KEY } : {};
  const data = await fetchWithTimeout(
    `https://api.pokemontcg.io/v2/cards/${encodeURIComponent(cardId)}`,
    { headers }
  );
  const card = data?.data;
  if (!card) throw new Error('Card not found');
  return getPokemonCardPrice(card.tcgplayer);
}

// ── CS ITEMS ─────────────────────────────────────────────────
async function searchCS(query) {
  const steamSearchUrl = `https://steamcommunity.com/market/search/render/?appid=730&norender=1&count=12&query=${encodeURIComponent(query)}`;
  let data;
  try {
    data = await fetchWithTimeout(proxied(steamSearchUrl));
  } catch (e) {
    // Fallback: try alternate proxy
    const alt = `https://corsproxy.io/?${encodeURIComponent(steamSearchUrl)}`;
    data = await fetchWithTimeout(alt);
  }
  const results = data?.results || [];
  return results.map((item) => ({
    id:     item.hash_name,
    name:   item.name,
    ticker: item.hash_name,
    image:  steamImgUrl(item.asset_description?.icon_url),
    type:   'cs',
    price:  parseSteamPrice(item.sell_price_text),
    meta:   item.asset_description?.type || '',
  }));
}

async function fetchCSPrice(hashName) {
  const steamUrl = `https://steamcommunity.com/market/priceoverview/?appid=730&currency=1&market_hash_name=${encodeURIComponent(hashName)}`;
  let data;
  try {
    data = await fetchWithTimeout(proxied(steamUrl));
  } catch (e) {
    const alt = `https://corsproxy.io/?${encodeURIComponent(steamUrl)}`;
    data = await fetchWithTimeout(alt);
  }
  if (!data?.success) throw new Error('Item not found on Steam Market');
  const price = parseSteamPrice(data.median_price) ?? parseSteamPrice(data.lowest_price);
  if (price === null) throw new Error('No price data available');
  return price;
}

// ── BATCH REFRESH ─────────────────────────────────────────────
async function refreshAllPrices(assets, onProgress) {
  const updated = assets.map((a) => ({ ...a }));
  let done = 0;
  const report = () => onProgress && onProgress(Math.round((done / updated.length) * 100));

  // ── Crypto (single batched call) ──
  const cryptoAssets = updated.filter((a) => a.type === 'crypto');
  if (cryptoAssets.length) {
    try {
      const ids = cryptoAssets.map((a) => a.identifier);
      const priceMap = await fetchCryptoPrices(ids);
      cryptoAssets.forEach((asset) => {
        const p = priceMap.get(asset.identifier);
        if (p) {
          asset.currentPrice  = p.currentPrice;
          asset.change24h     = p.change24h;
          if (p.image) asset.image = p.image;
          asset.lastUpdated   = Date.now();
          asset.priceError    = null;
        } else {
          asset.priceError = 'Price data not returned';
        }
        done++;
        report();
      });
    } catch (e) {
      cryptoAssets.forEach((a) => {
        a.priceError = `CoinGecko: ${e.message}`;
        done++;
        report();
      });
    }
    await delay(400);
  }

  // ── Stocks (sequential) ──
  const stockAssets = updated.filter((a) => a.type === 'stock');
  for (const asset of stockAssets) {
    try {
      const p = await fetchStockPrice(asset.identifier);
      asset.currentPrice = p.currentPrice;
      asset.change24h    = p.change24h;
      asset.lastUpdated  = Date.now();
      asset.priceError   = null;
    } catch (e) {
      const is429 = e.status === 429 || e.message.includes('429');
      asset.priceError = is429
        ? 'Rate limited — try again in a few minutes'
        : `Yahoo Finance: ${e.message}`;
    }
    done++;
    report();
    await delay(350);
  }

  // ── Pokemon (sequential) ──
  const pokemonAssets = updated.filter((a) => a.type === 'pokemon');
  for (const asset of pokemonAssets) {
    try {
      const price = await fetchPokemonPrice(asset.identifier);
      asset.currentPrice = price;
      asset.change24h    = null;
      asset.lastUpdated  = Date.now();
      asset.priceError   = null;
    } catch (e) {
      asset.priceError = `Pokemon TCG: ${e.message}`;
    }
    done++;
    report();
    await delay(200);
  }

  // ── CS Items (sequential with longer delay) ──
  const csAssets = updated.filter((a) => a.type === 'cs');
  for (const asset of csAssets) {
    try {
      const price = await fetchCSPrice(asset.identifier);
      asset.currentPrice = price;
      asset.change24h    = null;
      asset.lastUpdated  = Date.now();
      asset.priceError   = null;
    } catch (e) {
      asset.priceError = `Steam Market: ${e.message}`;
    }
    done++;
    report();
    await delay(1200);
  }

  return updated;
}

// ── Public API ────────────────────────────────────────────────
window.AssetAPI = {
  searchCrypto,
  fetchCryptoPrices,
  searchStock,
  fetchStockPrice,
  searchPokemon,
  fetchPokemonPrice,
  searchCS,
  fetchCSPrice,
  refreshAllPrices,
  // Utility (used by app.js for display)
  getPokemonCardPrice,
  getPokemonPriceVariants,
  parseSteamPrice,
  CS_THIRD_PARTY_DISCOUNT,
};
