const express = require('express');
const cors = require('cors');
const path = require('path');
const yahooFinance = require('yahoo-finance2').default;
const Parser = require('rss-parser');

const app = express();
const parser = new Parser();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const CACHE_TTL_MS = 10 * 60 * 1000;
const stockCache = new Map();

function calculateRSI(closes, period = 14) {
    if (!closes || closes.length <= period) return 50;
    let gains = 0;
    let losses = 0;
    for (let i = closes.length - period; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gains += diff;
        else losses += Math.abs(diff);
    }
    const avgGain = gains / period;
    const avgLoss = losses / period;
    if (avgLoss === 0) return 100;
    const rs = avgGain / avgLoss;
    return Number((100 - (100 / (1 + rs))).toFixed(1));
}

function calculateSMA(closes, period) {
    if (!closes || closes.length < period) return null;
    const slice = closes.slice(-period);
    const sum = slice.reduce((acc, v) => acc + v, 0);
    return Number((sum / period).toFixed(2));
}

async function fetchFromYahooChartFallback(ticker) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=1y&interval=1d`;
    const response = await fetch(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
    });
    if (!response.ok) {
        throw new Error(`Chart fallback failed with status ${response.status}`);
    }
    const json = await response.json();
    const result = json?.chart?.result?.[0];
    if (!result) {
        throw new Error('No chart data returned');
    }

    const meta = result.meta || {};
    const closes = (result.indicators?.quote?.[0]?.close || [])
        .filter(v => typeof v === 'number' && !Number.isNaN(v));

    return {
        longName: meta.longName || meta.shortName,
        shortName: meta.shortName,
        regularMarketPrice: meta.regularMarketPrice,
        closes
    };
}

async function getStockMarketData(ticker) {
    try {
        const quote = await yahooFinance.quote(ticker);
        const period1 = new Date(Date.now() - 1000 * 60 * 60 * 24 * 320);
        const history = await yahooFinance.historical(ticker, { period1, interval: '1d' });
        const closes = history
            .map(d => d.close)
            .filter(v => typeof v === 'number' && !Number.isNaN(v));

        return {
            longName: quote.longName,
            shortName: quote.shortName,
            regularMarketPrice: quote.regularMarketPrice,
            closes
        };
    } catch (_) {
        return await fetchFromYahooChartFallback(ticker);
    }
}

// جلب الأخبار من مصادر هندية متعددة (Google News India + Moneycontrol / Economic Times)
async function getMultiSourceNews(symbol) {
    const feeds = [
        `https://news.google.com/rss/search?q=${encodeURIComponent(symbol + ' NSE stock India')}&hl=en-IN&gl=IN&ceid=IN:en`,
        `https://news.google.com/rss/search?q=${encodeURIComponent(symbol + ' site:moneycontrol.com OR site:economictimes.indiatimes.com')}&hl=en-IN&gl=IN&ceid=IN:en`
    ];

    const articles = [];
    const seenTitles = new Set();

    for (const url of feeds) {
        try {
            const feed = await parser.parseURL(url);
            if (feed.items && feed.items.length > 0) {
                for (const item of feed.items.slice(0, 2)) {
                    const cleanTitle = (item.title || '').trim();
                    if (cleanTitle && !seenTitles.has(cleanTitle)) {
                        seenTitles.add(cleanTitle);
                        articles.push({
                            title: cleanTitle,
                            link: item.link || '',
                            pubDate: item.pubDate || ''
                        });
                    }
                }
            }
        } catch (_) {
            // تجاهل المصدر إذا تعذر الوصول له والاعتماد على البقية
        }
    }

    if (articles.length === 0) {
        return {
            headline: `Market coverage via Moneycontrol & Economic Times for ${symbol}`,
            articles: []
        };
    }

    return {
        headline: articles[0].title,
        articles: articles.slice(0, 3)
    };
}

app.get('/api/analyze/:symbol', async (req, res) => {
    const rawSymbol = (req.params.symbol || '').trim().toUpperCase();
    if (!rawSymbol) {
        return res.status(400).json({ error: 'Symbol is required' });
    }

    const ticker = rawSymbol.endsWith('.NS') || rawSymbol.endsWith('.BO')
        ? rawSymbol
        : `${rawSymbol}.NS`;
    const cleanSymbol = rawSymbol.replace(/\.(NS|BO)$/i, '');

    const cached = stockCache.get(ticker);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        return res.json(cached.payload);
    }

    try {
        const marketData = await getStockMarketData(ticker);
        const closes = marketData.closes || [];
        const currentPrice = marketData.regularMarketPrice || closes[closes.length - 1] || 0;
        const rsi = calculateRSI(closes, 14);
        const ma200 = calculateSMA(closes, 200);
        const aboveMa200 = ma200 ? currentPrice >= ma200 : true;

        let signal = 'Hold';
        let reasonEn = `RSI is ${rsi} with balanced momentum.`;

        if (rsi <= 35) {
            signal = 'Strong Buy';
            reasonEn = `RSI is low (${rsi}), suggesting potential oversold buy opportunity.`;
        } else if (rsi >= 70) {
            signal = 'Sell / Take Profit';
            reasonEn = `RSI is elevated (${rsi}), suggesting overbought territory.`;
        } else if (aboveMa200) {
            signal = 'Hold / Accumulate';
            reasonEn = `RSI is ${rsi} and price holds above 200-day MA (${ma200}).`;
        }

        const newsData = await getMultiSourceNews(cleanSymbol);

        const payload = {
            symbol: cleanSymbol,
            ticker,
            name: marketData.longName || marketData.shortName || `${cleanSymbol} Ltd`,
            nameAr: marketData.longName || marketData.shortName || `${cleanSymbol} المحدودة`,
            currentPrice: Number(currentPrice.toFixed(2)),
            rsi,
            ma200,
            macd: rsi >= 50 ? 'Bullish' : 'Neutral',
            signal,
            reasonEn,
            newsSentiment: newsData.headline,
            newsSentimentAr: newsData.headline,
            newsArticles: newsData.articles
        };

        stockCache.set(ticker, { timestamp: Date.now(), payload });
        res.json(payload);
    } catch (error) {
        if (cached) {
            return res.json(cached.payload);
        }
        res.status(500).json({
            error: 'Failed to fetch stock data',
            details: error.message
        });
    }
});

app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'india-stock-radar-backend' });
});

app.get('*', (_req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
    console.log(`India Stock Radar running on port ${PORT}`);
});
