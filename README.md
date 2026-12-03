# SwapCheck — Know before you swap (Solana)

Paste any Solana token address and get a plain-language safety check before you
buy: liquidity, pool age, mint & freeze authority, holder concentration, and
recent sell pressure — each explained in one sentence, with a transparent
0–100 score and a verdict: **Looks OK / Proceed with caution / High risk**.

Built for the **Superteam Earn × CoinGecko "Long Tail: Consumer Apps"** track
(1–15 December 2026). It implements the track's own example idea #1,
"Pre-swap token check", as a finished working web app — not a mockup.

**Live demo:** https://swapcheck-production.up.railway.app
**Demo video (≤ 3 min):** _(add your YouTube / Loom link here)_

## Screenshots

![SwapCheck homepage](screenshots/01-home.png)

![BONK check — score 96, Looks OK](screenshots/02-bonk-result.png)

## How to run

Requires **Node.js 18+**. No dependencies to install, no build step.

```bash
node server.js
# → SwapCheck running at http://localhost:3000
```

Open http://localhost:3000, paste a Solana token mint address, and press
**Check token**. Try the built-in examples: **USDC**, **Wrapped SOL**, **BONK**.

### Optional configuration

```bash
cp .env.example .env
```

| Variable | Required? | What it does |
|---|---|---|
| `COINGECKO_API_KEY` | No | CoinGecko API key (Analyst plan or above). Unlocks the `top_holders` endpoint and higher rate limits. Without it the app uses the free public GeckoTerminal API, which serves the same onchain data. |
| `SOLANA_RPC_URL` | No | Solana RPC endpoint for mint authority / freeze authority / holder data. Defaults to the public `https://api.mainnet-beta.solana.com`. |
| `PORT` | No | Port to listen on (default `3000`). |

**Never commit a real API key.** `.env` is git-ignored; only `.env.example`
(with no real values) belongs in the repo.

## How CoinGecko API is used

CoinGecko onchain data is the core of the product — every number on the page
comes from it, except the two onchain authority facts (see below).

| Data | Endpoint |
|---|---|
| Token identity, price, market cap, FDV, 24h volume | `GET /onchain/networks/solana/tokens/{address}` |
| Top pools: liquidity, pool age, 24h price change, 24h buys/sells | `GET /onchain/networks/solana/tokens/{address}/pools` |
| Top holders (only when an API key is set) | `GET /onchain/networks/solana/tokens/{address}/top_holders` |

Without a key the app calls the free public host `api.geckoterminal.com`
(GeckoTerminal is CoinGecko's onchain API — same data, no key, lower rate
limits). With `COINGECKO_API_KEY` set it calls `pro-api.coingecko.com` with
the `x-cg-pro-api-key` header. The server caches each address for 60 seconds
to stay well inside the public rate limits.

Data is attributed wherever it is shown ("Data by CoinGecko API", linked),
per the CoinGecko attribution guide.

## How Solana is used

The app reads live **Solana onchain data** through the Solana JSON-RPC API —
no wallet connection is needed, because everything it checks is public
onchain state:

- **`getAccountInfo` (parsed mint account)** — reads the token's **mint
  authority** (can the creator still print more tokens?) and **freeze
  authority** (can someone freeze holders' tokens?) directly from the chain.
- **`getTokenLargestAccounts`** — fallback source for holder concentration
  when no CoinGecko API key is set. Public RPCs rate-limit this method
  heavily; when it is unavailable the app says so plainly and scores the
  token on the remaining signals instead of guessing.

## How the score works

Every check is scored transparently — the rules live in `buildVerdict()` in
`server.js`, and every check shows its reasoning in the UI:

| Check | What hurts the score |
|---|---|
| Liquidity | < $10k: −30 · $10k–$100k: −15 · no pools: −40 |
| Pool age | < 24h: −25 · < 7d: −12 · < 30d: −5 |
| Mint authority still active | −20 |
| Freeze authority still active | −10 |
| Top 10 holders own > 50% | −25 · 30–50%: −12 |
| Sells > 2× buys in 24h | −10 |

**Verdict:** ≥ 80 Looks OK · 55–79 Proceed with caution · < 55 High risk.

## Project structure

```
server.js            # zero-dependency Node server: static UI + /api/check
public/index.html    # single-page UI (vanilla JS + CSS, no framework)
package.json         # `npm start` → node server.js
.env.example         # optional configuration, no real values
```

## Disclaimer

SwapCheck shows live onchain facts and a simple heuristic score. It is **not
financial advice**, and a good score does not mean a token is safe. Always do
your own research.

## License

MIT
