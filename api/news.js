/**
 * api/news.js — Market + company news via Finnhub (free tier)
 *   General market:        /api/news
 *   One company:           /api/news?symbol=AAPL
 *   Watchlist (up to 6):   /api/news?symbols=AAPL,MSFT,NVDA   → a few stories per ticker, newest first, each tagged with its tickers
 * Every article carries: title, link, publisher, providerPublishTime, image, summary, related.
 */
const KEY_OK = (res) => {
  const KEY = process.env.FINNHUB_API_KEY;
  if (!KEY) { res.status(500).json({ error: "FINNHUB_API_KEY not set" }); return null; }
  return KEY;
};
// Finnhub sometimes returns a generic publisher logo instead of a story photo; treat those as "no image"
const goodImg = (u) => (typeof u === "string" && /^https?:\/\//.test(u) && !/logo|placeholder|default|favicon|yimg\.com\/rz\/stage|_h_p_finance|static2\.finnhub/i.test(u)) ? u : "";
const shape = (n, extra) => Object.assign({
  id: n.id,
  title: n.headline,
  link: n.url,
  publisher: n.source,
  providerPublishTime: n.datetime,
  image: goodImg(n.image),
  summary: (n.summary || "").slice(0, 220),
  related: n.related || "",
}, extra || {});

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=600");
  if (req.method === "OPTIONS") return res.status(200).end();
  const KEY = KEY_OK(res); if (!KEY) return;

  const base = `https://${req.headers.host || "localhost"}`;
  const { searchParams } = new URL(req.url, base);
  const symbol = searchParams.get("symbol");
  const symbols = (searchParams.get("symbols") || "").split(",").map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z.\-]{1,6}$/.test(s)).slice(0, 6);
  const iso = (d) => d.toISOString().split("T")[0];

  try {
    if (symbols.length) {
      const to = iso(new Date()), from = iso(new Date(Date.now() - 3 * 864e5));
      const lists = await Promise.allSettled(symbols.map(async (sym) => {
        const r = await fetch(`https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(sym)}&from=${from}&to=${to}&token=${KEY}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) return [];
        const d = await r.json();
        // photos first, then newest
        return (Array.isArray(d) ? d : [])
          .sort((a, b) => (!!goodImg(b.image) - !!goodImg(a.image)) || (b.datetime - a.datetime))
          .slice(0, 3).map((n) => shape(n, { symbols: [sym] }));
      }));
      const seen = new Map();
      lists.forEach((l) => (l.value || []).forEach((a) => {
        const k = a.id || a.link;
        if (seen.has(k)) { const e = seen.get(k); if (!e.symbols.includes(a.symbols[0])) e.symbols.push(a.symbols[0]); }
        else seen.set(k, a);
      }));
      const out = [...seen.values()].sort((a, b) => b.providerPublishTime - a.providerPublishTime).slice(0, 14);
      return res.status(200).json(out);
    }

    let url;
    if (symbol) {
      const to = iso(new Date()), from = iso(new Date(Date.now() - 7 * 864e5));
      url = `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(symbol)}&from=${from}&to=${to}&token=${KEY}`;
    } else {
      url = `https://finnhub.io/api/v1/news?category=general&minId=0&token=${KEY}`;
    }
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return res.status(r.status).json({ error: `Finnhub ${r.status}` });
    const data = await r.json();
    const list = Array.isArray(data) ? data : [];
    // general feed: keep a wider pool (the front-page carousel prefers stories with photos)
    const articles = list.slice(0, symbol ? 8 : 24).map((n) => shape(n));
    return res.status(200).json(articles);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
