/**
 * SwapCheck — Pre-swap token check for Solana.
 *
 * A tiny zero-dependency Node.js server (Node >= 18).
 *  - Serves the single-page UI from ./public
 *  - GET /api/check?address=<solana mint> returns live token data + a
 *    plain-language safety verdict.
 *
 * Data sources
 *  - CoinGecko onchain API (GeckoTerminal) for token info + top pools.
 *    Without a key it uses the free public host (api.geckoterminal.com),
 *    which serves the same onchain data. With COINGECKO_API_KEY set it
 *    uses pro-api.coingecko.com and additionally fetches top holders
 *    from the CoinGecko top_holders endpoint.
 *  - Solana JSON-RPC for mint authority / freeze authority (getAccountInfo)
 *    and, as a fallback, holder concentration (getTokenLargestAccounts).
 *
 * No API keys are ever required to run this. See .env.example.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const CG_KEY = (process.env.COINGECKO_API_KEY || '').trim();
const SOLANA_RPC_URLS = [
  (process.env.SOLANA_RPC_URL || '').trim(),
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
].filter(Boolean);

const PUBLIC_DIR = path.join(__dirname, 'public');
const FETCH_TIMEOUT_MS = 12000;
const CACHE_TTL_MS = 60 * 1000; // 60s per-address cache (upstream rate limits are low)
const cache = new Map(); // address -> { ts, data }

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, { headers = {}, retries = 1 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      const res = await fetch(url, { headers, signal: ctrl.signal });
      clearTimeout(t);
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-JSON body */ }
      if (!res.ok) {
        const msg = (json && json.errors && json.errors[0] && json.errors[0].title)
          || (json && json.status && json.status.error_message)
          || `HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      return json;
    } catch (e) {
      lastErr = e;
      // Retry once on rate limits / transient failures, with a pause.
      if (attempt < retries && (e.status === 429 || e.status >= 500 || e.name === 'AbortError')) {
        await sleep(1500);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

async function rpcCall(url, method, params) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    const json = await res.json();
    if (json.error) {
      const err = new Error(json.error.message || 'RPC error');
      err.code = json.error.code;
      throw err;
    }
    return json.result;
  } catch (e) {
    clearTimeout(t);
    throw e;
  }
}

function isValidSolanaAddress(addr) {
  return typeof addr === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr);
}

function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

function fmtUsd(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + n.toFixed(2);
}

function fmtPct(n) {
  if (n === null || n === undefined) return '—';
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
}

function ageText(iso) {
  if (!iso) return 'unknown';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const days = ms / 86400000;
  if (days < 1) return Math.max(1, Math.round(ms / 3600000)) + 'h';
  if (days < 365) return Math.round(days) + 'd';
  return (days / 365).toFixed(1) + 'y';
}

/* ------------------------------------------------------------------ */
/* data providers                                                      */
/* ------------------------------------------------------------------ */

// CoinGecko onchain token info + top pools.
// Keyed path: pro-api.coingecko.com/api/v3/onchain/...
// Public path: api.geckoterminal.com/api/v2/networks/... (same onchain data, no key)
function cgHeaders() {
  return CG_KEY
    ? { Accept: 'application/json', 'x-cg-pro-api-key': CG_KEY }
    : { Accept: 'application/json' };
}

function cgOnchainUrl(path) {
  if (CG_KEY) return `https://pro-api.coingecko.com/api/v3/onchain${path}`;
  return `https://api.geckoterminal.com/api/v2${path}`;
}

async function fetchTokenAndPools(address) {
  const tokenJson = await fetchJson(
    cgOnchainUrl(`/networks/solana/tokens/${address}`),
    { headers: cgHeaders() }
  );
  const t = tokenJson.data && tokenJson.data.attributes;
  if (!t) throw Object.assign(new Error('Token not found on CoinGecko'), { status: 404 });

  let pools = [];
  try {
    const poolsJson = await fetchJson(
      cgOnchainUrl(`/networks/solana/tokens/${address}/pools?page=1`),
      { headers: cgHeaders() }
    );
    pools = (poolsJson.data || []).map((p) => {
      const a = p.attributes || {};
      const dexId = (p.relationships && p.relationships.dex && p.relationships.dex.data
        && p.relationships.dex.data.id) || a.dex_id || 'unknown';
      const dex = dexId === 'unknown' ? 'unknown'
        : dexId.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      return {
        dex,
        address: a.address,
        name: a.name,
        liquidityUsd: num(a.reserve_in_usd),
        createdAt: a.pool_created_at || null,
        priceChangeH24: num(a.price_change_percentage && a.price_change_percentage.h24),
        txnsH24: a.transactions && a.transactions.h24
          ? { buys: a.transactions.h24.buys || 0, sells: a.transactions.h24.sells || 0 }
          : null,
        volumeH24Usd: num(a.volume_usd && a.volume_usd.h24),
      };
    });
  } catch (e) {
    // Pools failing shouldn't kill the whole check; the verdict notes it.
    pools = null;
  }

  return {
    name: t.name || 'Unknown token',
    symbol: t.symbol || '???',
    decimals: t.decimals,
    imageUrl: t.image_url || null,
    priceUsd: num(t.price_usd),
    marketCapUsd: num(t.market_cap_usd),
    fdvUsd: num(t.fdv_usd),
    volumeH24Usd: num(t.volume_usd && t.volume_usd.h24),
    totalSupply: t.total_supply != null ? String(t.total_supply) : null,
    pools,
  };
}

// Mint authority + freeze authority straight from the Solana chain.
async function fetchMintInfo(address) {
  let lastErr = null;
  for (const url of SOLANA_RPC_URLS) {
    try {
      const res = await rpcCall(url, 'getAccountInfo', [address, { encoding: 'jsonParsed' }]);
      const value = res && res.value;
      if (!value) return { available: false, reason: 'No account found for this address on Solana.' };
      const parsed = value.data && value.data.parsed;
      if (!parsed || parsed.type !== 'mint') {
        return { available: false, reason: 'This address is not a token mint.' };
      }
      const info = parsed.info || {};
      return {
        available: true,
        decimals: info.decimals,
        mintAuthority: info.mintAuthority || null, // null = renounced
        freezeAuthority: info.freezeAuthority || null, // null = none
        supply: info.supply != null ? String(info.supply) : null,
        isInitialized: info.isInitialized,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  return { available: false, reason: 'Solana RPC unreachable (' + (lastErr && lastErr.message) + ').' };
}

// Holder concentration: CoinGecko top_holders when a key is set,
// otherwise Solana getTokenLargestAccounts (public RPCs rate-limit this
// heavily, so it may come back unavailable — the verdict handles that).
async function fetchHolders(address, tokenDecimals, totalSupplyRaw) {
  if (CG_KEY) {
    try {
      const json = await fetchJson(
        cgOnchainUrl(`/networks/solana/tokens/${address}/top_holders`),
        { headers: cgHeaders() }
      );
      const rows = (json.data || []).map((h) => {
        const a = h.attributes || h;
        const pct = num(a.percentage_of_total_supply ?? a.percentage ?? a.share);
        return { address: a.address || a.holder || null, pct };
      }).filter((r) => r.pct !== null);
      if (rows.length) {
        const top10 = rows.slice(0, 10).reduce((s, r) => s + r.pct, 0);
        return { available: true, source: 'coingecko', top10SharePct: top10, top: rows.slice(0, 10) };
      }
    } catch (e) {
      // fall through to the RPC attempt
    }
  }

  // RPC fallback — needs total supply to turn amounts into percentages.
  const supplyRaw = totalSupplyRaw;
  if (supplyRaw == null || tokenDecimals == null) {
    return { available: false, reason: 'Holder data unavailable right now.' };
  }
  const supply = Number(supplyRaw);
  if (!Number.isFinite(supply) || supply <= 0) {
    return { available: false, reason: 'Holder data unavailable right now.' };
  }
  for (const url of SOLANA_RPC_URLS) {
    try {
      const res = await rpcCall(url, 'getTokenLargestAccounts', [address]);
      const accounts = (res && res.value) || [];
      if (!accounts.length) continue;
      const top = accounts.slice(0, 10).map((a) => ({
        address: a.address,
        pct: (Number(a.amount) / supply) * 100,
      }));
      const top10 = top.reduce((s, r) => s + r.pct, 0);
      return { available: true, source: 'solana-rpc', top10SharePct: top10, top };
    } catch (e) {
      // try next RPC endpoint
    }
    await sleep(800);
  }
  return { available: false, reason: 'Holder data is rate-limited on public Solana RPCs right now — try again in a minute, or set a CoinGecko API key.' };
}

/* ------------------------------------------------------------------ */
/* verdict engine — transparent scoring, plain language               */
/* ------------------------------------------------------------------ */

function buildVerdict(token, mint, holders) {
  const checks = [];
  let score = 100;

  // 1. Liquidity
  const pools = token.pools || [];
  const totalLiq = pools.reduce((s, p) => s + (p.liquidityUsd || 0), 0);
  const topPool = pools.length
    ? pools.slice().sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0))[0]
    : null;
  if (!pools || pools.length === 0) {
    score -= 40;
    checks.push({ id: 'liquidity', status: 'fail', title: 'Liquidity', value: 'No pools found',
      detail: 'No trading pool was found for this token. You may not be able to sell it at all.' });
  } else if (totalLiq >= 100000) {
    checks.push({ id: 'liquidity', status: 'pass', title: 'Liquidity', value: fmtUsd(totalLiq),
      detail: 'Healthy liquidity across ' + pools.length + ' pool(s). A normal-size trade should go through without a huge price move.' });
  } else if (totalLiq >= 10000) {
    score -= 15;
    checks.push({ id: 'liquidity', status: 'warn', title: 'Liquidity', value: fmtUsd(totalLiq),
      detail: 'Thin liquidity. Even a modest buy or sell can move the price a lot.' });
  } else {
    score -= 30;
    checks.push({ id: 'liquidity', status: 'fail', title: 'Liquidity', value: fmtUsd(totalLiq),
      detail: 'Very low liquidity. Selling could be difficult or cost you a large part of the value.' });
  }

  // 2. Pool age
  const createdDates = pools.map((p) => p.createdAt).filter(Boolean).map((d) => new Date(d).getTime());
  const oldest = createdDates.length ? Math.min(...createdDates) : null;
  if (oldest === null) {
    checks.push({ id: 'pool-age', status: 'unknown', title: 'Pool age', value: 'Unknown',
      detail: 'Could not determine when the oldest trading pool was created.' });
  } else {
    const ageDays = (Date.now() - oldest) / 86400000;
    const ageStr = ageText(new Date(oldest).toISOString());
    if (ageDays >= 30) {
      checks.push({ id: 'pool-age', status: 'pass', title: 'Pool age', value: ageStr + ' old',
        detail: 'The oldest pool has been trading for a while — the token is not brand new.' });
    } else if (ageDays >= 7) {
      score -= 5;
      checks.push({ id: 'pool-age', status: 'warn', title: 'Pool age', value: ageStr + ' old',
        detail: 'Still a young token. Young pools are where most rug pulls happen.' });
    } else if (ageDays >= 1) {
      score -= 12;
      checks.push({ id: 'pool-age', status: 'warn', title: 'Pool age', value: ageStr + ' old',
        detail: 'Very new token — less than a week of trading history. Treat it as high risk.' });
    } else {
      score -= 25;
      checks.push({ id: 'pool-age', status: 'fail', title: 'Pool age', value: ageStr + ' old',
        detail: 'Created less than a day ago. Most scams and rug pulls happen in the first hours.' });
    }
  }

  // 3. Mint authority
  if (!mint.available) {
    checks.push({ id: 'mint', status: 'unknown', title: 'Mint authority', value: 'Could not check',
      detail: mint.reason || 'Solana RPC did not return mint data.' });
  } else if (mint.mintAuthority === null) {
    checks.push({ id: 'mint', status: 'pass', title: 'Mint authority', value: 'Renounced',
      detail: 'The creator gave up the power to print more tokens. Supply cannot be inflated.' });
  } else {
    score -= 20;
    checks.push({ id: 'mint', status: 'fail', title: 'Mint authority', value: 'Still active',
      detail: 'The creator can still mint new tokens at will. For a memecoin this is a major red flag; for a regulated stablecoin (like USDC) minting is part of normal operation.' });
  }

  // 4. Freeze authority
  if (!mint.available) {
    checks.push({ id: 'freeze', status: 'unknown', title: 'Freeze authority', value: 'Could not check',
      detail: mint.reason || 'Solana RPC did not return mint data.' });
  } else if (mint.freezeAuthority === null) {
    checks.push({ id: 'freeze', status: 'pass', title: 'Freeze authority', value: 'None',
      detail: 'Nobody can freeze your tokens. Once you hold them, they are yours.' });
  } else {
    score -= 10;
    checks.push({ id: 'freeze', status: 'warn', title: 'Freeze authority', value: 'Still active',
      detail: 'An authority can freeze token accounts. Normal for stablecoins like USDC, but a risk for memecoins.' });
  }

  // 5. Holder concentration
  if (!holders.available) {
    checks.push({ id: 'holders', status: 'unknown', title: 'Holder concentration', value: 'Unavailable',
      detail: holders.reason || 'Holder data could not be loaded.' });
  } else if (holders.top10SharePct < 30) {
    checks.push({ id: 'holders', status: 'pass', title: 'Holder concentration',
      value: 'Top 10 hold ' + holders.top10SharePct.toFixed(1) + '%',
      detail: 'Ownership is spread out. No small group can crash the price by selling at once.' });
  } else if (holders.top10SharePct < 50) {
    score -= 12;
    checks.push({ id: 'holders', status: 'warn', title: 'Holder concentration',
      value: 'Top 10 hold ' + holders.top10SharePct.toFixed(1) + '%',
      detail: 'A fairly large share sits with the top 10 wallets. If a few of them sell, the price can drop fast.' });
  } else {
    score -= 25;
    checks.push({ id: 'holders', status: 'fail', title: 'Holder concentration',
      value: 'Top 10 hold ' + holders.top10SharePct.toFixed(1) + '%',
      detail: 'Most of the supply is held by very few wallets. They can dump on everyone else at any time.' });
  }

  // 6. Sell pressure (last 24h, biggest pool)
  if (topPool && topPool.txnsH24) {
    const { buys, sells } = topPool.txnsH24;
    const total = buys + sells;
    if (total < 10) {
      checks.push({ id: 'sell-pressure', status: 'unknown', title: 'Sell pressure (24h)',
        value: buys + ' buys / ' + sells + ' sells',
        detail: 'Very few trades in the last 24 hours — too little activity to read a trend.' });
    } else if (sells > buys * 2) {
      score -= 10;
      checks.push({ id: 'sell-pressure', status: 'warn', title: 'Sell pressure (24h)',
        value: buys + ' buys / ' + sells + ' sells',
        detail: 'Far more sellers than buyers in the last 24 hours. People are exiting faster than entering.' });
    } else if (sells > buys) {
      score -= 4;
      checks.push({ id: 'sell-pressure', status: 'warn', title: 'Sell pressure (24h)',
        value: buys + ' buys / ' + sells + ' sells',
        detail: 'Slightly more sellers than buyers in the last 24 hours.' });
    } else {
      checks.push({ id: 'sell-pressure', status: 'pass', title: 'Sell pressure (24h)',
        value: buys + ' buys / ' + sells + ' sells',
        detail: 'Buyers outnumber sellers in the last 24 hours.' });
    }
  } else {
    checks.push({ id: 'sell-pressure', status: 'unknown', title: 'Sell pressure (24h)', value: 'Unknown',
      detail: 'No recent trade data available for the biggest pool.' });
  }

  score = Math.max(0, Math.min(100, score));
  let verdict, verdictLabel, summary;
  if (score >= 80) {
    verdict = 'ok';
    verdictLabel = 'Looks OK';
    summary = 'No major red flags found. Still, this is not financial advice — always check the project itself before buying.';
  } else if (score >= 55) {
    verdict = 'caution';
    verdictLabel = 'Proceed with caution';
    summary = 'Some warning signs. Only put in money you can afford to lose, and keep the amount small.';
  } else {
    verdict = 'risky';
    verdictLabel = 'High risk';
    summary = 'Several serious red flags. This token looks dangerous — most people should stay away.';
  }

  return { score, verdict, verdictLabel, summary, checks, totalLiquidityUsd: totalLiq, topPool };
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function handleCheck(req, res, url) {
  const address = (url.searchParams.get('address') || '').trim();
  if (!isValidSolanaAddress(address)) {
    sendJson(res, 400, { error: 'That does not look like a Solana token address. It should be 32–44 base58 characters.' });
    return;
  }

  const cached = cache.get(address);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    sendJson(res, 200, { ...cached.data, cached: true });
    return;
  }

  try {
    const token = await fetchTokenAndPools(address);
    const mint = await fetchMintInfo(address);
    const supplyRaw = token.totalSupply != null ? token.totalSupply : mint.supply;
    const decimals = token.decimals != null ? token.decimals : mint.decimals;
    const holders = await fetchHolders(address, decimals, supplyRaw);
    const verdict = buildVerdict(token, mint, holders);

    const data = {
      address,
      token: {
        name: token.name,
        symbol: token.symbol,
        decimals: token.decimals,
        imageUrl: token.imageUrl,
        priceUsd: token.priceUsd,
        marketCapUsd: token.marketCapUsd,
        fdvUsd: token.fdvUsd,
        volumeH24Usd: token.volumeH24Usd,
        totalSupply: token.totalSupply,
        pools: (token.pools || []).slice(0, 5).map((p) => ({
          ...p,
          age: ageText(p.createdAt),
          liquidityUsdFormatted: fmtUsd(p.liquidityUsd),
        })),
      },
      mint: {
        available: mint.available,
        mintAuthority: mint.available ? (mint.mintAuthority === null ? 'renounced' : 'active') : null,
        freezeAuthority: mint.available ? (mint.freezeAuthority === null ? 'none' : 'active') : null,
        supply: mint.supply,
        reason: mint.reason || null,
      },
      holders: holders.available
        ? { available: true, source: holders.source, top10SharePct: holders.top10SharePct, top: holders.top }
        : { available: false, reason: holders.reason },
      score: verdict.score,
      verdict: verdict.verdict,
      verdictLabel: verdict.verdictLabel,
      summary: verdict.summary,
      checks: verdict.checks,
      totalLiquidityUsd: verdict.totalLiquidityUsd,
      totalLiquidityFormatted: fmtUsd(verdict.totalLiquidityUsd),
      priceChangeH24: verdict.topPool ? verdict.topPool.priceChangeH24 : null,
      dataSource: CG_KEY ? 'coingecko-pro' : 'geckoterminal-public',
      cached: false,
    };

    cache.set(address, { ts: Date.now(), data });
    sendJson(res, 200, data);
  } catch (e) {
    const status = e.status === 404 ? 404 : 502;
    sendJson(res, status, {
      error: e.status === 404
        ? 'Token not found. Check the address — it may be a token CoinGecko does not track yet, or the address may be wrong.'
        : 'Could not load token data right now (' + (e.message || 'upstream error') + '). Please try again in a minute.',
    });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/api/health') {
      sendJson(res, 200, { ok: true, dataSource: CG_KEY ? 'coingecko-pro' : 'geckoterminal-public' });
      return;
    }
    if (url.pathname === '/api/check') {
      await handleCheck(req, res, url);
      return;
    }

    // Static files
    let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
    filePath = path.normalize(path.join(PUBLIC_DIR, filePath));
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    const ext = path.extname(filePath);
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    sendJson(res, 500, { error: 'Server error: ' + (e.message || e) });
  }
});

server.listen(PORT, () => {
  console.log(`SwapCheck running at http://localhost:${PORT}`);
  console.log(`CoinGecko data source: ${CG_KEY ? 'pro-api.coingecko.com (key set)' : 'api.geckoterminal.com (public, no key)'}`);
});
