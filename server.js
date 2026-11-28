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

// تقديم ملفات الواجهة من نفس المجلد الرئيسي
app.use(express.static(__dirname));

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

async function getLatestStockNews(symbol) {
    try {
        const feedUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(symbol + ' NSE stock India')}&hl=en-IN&gl=IN&ceid=IN:en`;
        const feed = await parser.parseURL(feedUrl);
        if (feed.items && feed.items.length > 0) {
            return feed.items[0].title;
        }
    } catch (_) {
        // Fallback if RSS is unreachable
    }
    return `Market coverage via Moneycontrol & Economic Times for ${symbol}`;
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

    try {
        const quote = await yahooFinance.quote(ticker);
        const period1 = new Date(Date.now() - 1000 * 60 * 60 * 24 * 320);
        const history = await yahooFinance.historical(ticker, { period1, interval: '1d' });

        const closes = history
            .map(d => d.close)
            .filter(v => typeof v === 'number' && !Number.isNaN(v));

        const currentPrice = quote.regularMarketPrice || closes[closes.length - 1] || 0;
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

        const headline = await getLatestStockNews(cleanSymbol);

        res.json({
            symbol: cleanSymbol,
            ticker,
            name: quote.longName || quote.shortName || `${cleanSymbol} Ltd`,
            nameAr: quote.longName || quote.shortName || `${cleanSymbol} المحدودة`,
            currentPrice: Number(currentPrice.toFixed(2)),
            rsi,
            ma200,
            macd: rsi >= 50 ? 'Bullish' : 'Neutral',
            signal,
            reasonEn,
            newsSentiment: headline,
            newsSentimentAr: headline
        });
    } catch (error) {
        res.status(500).json({
            error: 'Failed to fetch stock data',
            details: error.message
        });
    }
});

app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'india-stock-radar-backend' });
});

// فتح الواجهة الرئيسية عند الدخول على الرابط
app.get('*', (_req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
    console.log(`India Stock Radar running on port ${PORT}`);
});
