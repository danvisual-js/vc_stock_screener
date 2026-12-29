/**
 * api/_options.js — options data for the paper-trading tab (served through /api/events?kind=optexp|optchain|optq).
 *
 * Provider: Tradier market data (free sandbox account = 15-minute delayed quotes, full chains with greeks).
 *   TRADIER_TOKEN   required. Sandbox token from developer.tradier.com, or a brokerage-account token for live data.
 *   TRADIER_ENV     "sandbox" (default) or "live"
 *
 *   /api/events?kind=optexp&symbol=AAPL                      -> { symbol, expirations:["2026-11-20", ...] }
 *   /api/events?kind=optchain&symbol=AAPL&exp=2026-11-20     -> { symbol, exp, under, rows:[{o,k,r,b,a,l,v,oi,iv,d,th}] }
 *   /api/events?kind=optq&symbols=AAPL261120C00300000,...    -> { quotes:{ OCC:{b,a,l} } }   (open positions)
 * Responses are cached for a few seconds in memory and at the Vercel edge to protect the provider's rate limit.
 */
const memo = new Map();
const TTL = { optexp: 600e3, optchain: 20e3, optq: 12e3 };

const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const num = (x) => (x == null || x === "" || Number.isNaN(Number(x)) ? null : Number(x));
const base = () => (String(process.env.TRADIER_ENV || "sandbox").toLowerCase() === "live" ? "https://api.tradier.com" : "https://sandbox.tradier.com");

async function tradier(path) {
  const r = await fetch(base() + path, {
    headers: { Authorization: `Bearer ${process.env.TRADIER_TOKEN}`, Accept: "application/json" },
    signal: AbortSignal.timeout(9000),
  });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error("provider_auth"), { code: "provider_auth" });
  if (r.status === 429) throw Object.assign(new Error("provider_rate"), { code: "provider_rate" });
  if (!r.ok) throw new Error(`provider_${r.status}`);
  return r.json();
}

async function cached(key, ttl, fn) {
  const now = Date.now();
  const hit = memo.get(key);
  if (hit && now - hit.at < ttl) return hit.v;
  try {
    const v = await fn();
    memo.set(key, { at: now, v });
    if (memo.size > 300) memo.delete(memo.keys().next().value);
    return v;
  } catch (e) {
    if (hit && now - hit.at < 10 * 60e3) return Object.assign({}, hit.v, { stale: true });
    throw e;
  }
}

const SYM_RE = /^[A-Z.\-]{1,10}$/;
const OCC_RE = /^[A-Z.]{1,6}\d{6}[CP]\d{8}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

module.exports = async function options(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=30");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (!process.env.TRADIER_TOKEN) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ error: "options_not_configured" });
  }
  const q = new URL(req.url, "http://x").searchParams;
  const kind = q.get("kind");
  try {
    if (kind === "optexp") {
      const symbol = String(q.get("symbol") || "").toUpperCase();
      if (!SYM_RE.test(symbol)) return res.status(400).json({ error: "symbol required" });
      const v = await cached("x:" + symbol, TTL.optexp, async () => {
        const j = await tradier(`/v1/markets/options/expirations?symbol=${encodeURIComponent(symbol)}&includeAllRoots=false&strikes=false`);
        const list = arr(j && j.expirations && j.expirations.date).filter((d) => DATE_RE.test(d));
        return { symbol, expirations: list };
      });
      return res.status(200).json(v);
    }
    if (kind === "optchain") {
      const symbol = String(q.get("symbol") || "").toUpperCase();
      const exp = String(q.get("exp") || "");
      if (!SYM_RE.test(symbol) || !DATE_RE.test(exp)) return res.status(400).json({ error: "symbol and exp required" });
      const v = await cached(`c:${symbol}:${exp}`, TTL.optchain, async () => {
        const [chain, quote] = await Promise.all([
          tradier(`/v1/markets/options/chains?symbol=${encodeURIComponent(symbol)}&expiration=${exp}&greeks=true`),
          tradier(`/v1/markets/quotes?symbols=${encodeURIComponent(symbol)}&greeks=false`).catch(() => null),
        ]);
        const rows = arr(chain && chain.options && chain.options.option).map((o) => {
          const g = o.greeks || {};
          return {
            o: o.symbol,
            k: num(o.strike),
            r: o.option_type === "put" ? "p" : "c",
            b: num(o.bid),
            a: num(o.ask),
            l: num(o.last),
            v: num(o.volume) || 0,
            oi: num(o.open_interest) || 0,
            iv: num(g.mid_iv != null ? g.mid_iv : g.smv_vol),
            d: num(g.delta),
            th: num(g.theta),
          };
        }).filter((x) => x.o && x.k != null);
        const qq = arr(quote && quote.quotes && quote.quotes.quote)[0] || {};
        return { symbol, exp, under: num(qq.last != null ? qq.last : qq.close), rows };
      });
      return res.status(200).json(v);
    }
    if (kind === "optq") {
      const syms = [...new Set(String(q.get("symbols") || "").toUpperCase().split(",").map((s) => s.trim()).filter((s) => OCC_RE.test(s)))].slice(0, 30);
      if (!syms.length) return res.status(200).json({ quotes: {} });
      const key = "q:" + syms.sort().join(",");
      const v = await cached(key, TTL.optq, async () => {
        const j = await tradier(`/v1/markets/quotes?symbols=${encodeURIComponent(syms.join(","))}&greeks=false`);
        const quotes = {};
        arr(j && j.quotes && j.quotes.quote).forEach((o) => {
          if (o && o.symbol) quotes[o.symbol] = { b: num(o.bid), a: num(o.ask), l: num(o.last) };
        });
        return { quotes };
      });
      return res.status(200).json(v);
    }
    return res.status(400).json({ error: "unknown kind" });
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    const code = e && e.code ? e.code : "provider_error";
    return res.status(200).json({ error: code });
  }
};
