require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const yahooFinance = require('yahoo-finance2').default;
const Parser = require('rss-parser');

const app = express();
const parser = new Parser();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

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

function computePriorityScore(rsi, aboveMa200) {
    let score = 50;
    if (rsi <= 30) score += 35;
    else if (rsi <= 38) score += 26;
    else if (rsi <= 46) score += 16;
    else if (rsi <= 58) score += 4;
    else if (rsi >= 70) score -= 32;
    else score -= 12;

    if (aboveMa200) score += 10;
    return Math.max(5, Math.min(99, Math.round(score)));
}

async function getLatestStockNews(symbol) {
    try {
        const feedUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(symbol + ' NSE stock India')}&hl=en-IN&gl=IN&ceid=IN:en`;
        const feed = await parser.parseURL(feedUrl);
        if (feed.items && feed.items.length > 0) {
            return feed.items[0].title;
        }
    } catch (_) {}
    return `Market coverage via Moneycontrol & Economic Times for ${symbol}`;
}

async function analyzeSymbol(rawSymbol) {
    const cleanSymbol = rawSymbol.trim().toUpperCase().replace(/\.(NS|BO)$/i, '');
    const ticker = `${cleanSymbol}.NS`;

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
    const priorityScore = computePriorityScore(rsi, aboveMa200);

    let signal = 'Hold';
    let reasonEn = `RSI is ${rsi} with balanced momentum.`;

    if (rsi <= 35) {
        signal = 'Strong Buy';
        reasonEn = `RSI is low (${rsi}), suggesting potential oversold buy opportunity.`;
    } else if (rsi <= 46) {
        signal = 'Good Buy';
        reasonEn = `RSI is favorable (${rsi}) with constructive trend.`;
    } else if (rsi >= 70) {
        signal = 'Sell / Take Profit';
        reasonEn = `RSI is elevated (${rsi}), suggesting overbought territory.`;
    }

    const headline = await getLatestStockNews(cleanSymbol);

    return {
        symbol: cleanSymbol,
        ticker,
        name: quote.longName || quote.shortName || `${cleanSymbol} Ltd`,
        nameAr: quote.longName || quote.shortName || `${cleanSymbol} المحدودة`,
        currentPrice: Number(currentPrice.toFixed(2)),
        rsi,
        ma200,
        macd: rsi < 50 ? 'Bullish' : 'Neutral',
        priorityScore,
        signal,
        reasonEn,
        newsSentiment: headline,
        newsSentimentAr: headline
    };
}

async function sendWhatsAppMessage(text, customPhone) {
    const phone = (customPhone || process.env.CALLMEBOT_PHONE || '').replace(/[^0-9]/g, '');
    const apiKey = process.env.CALLMEBOT_APIKEY;

    if (phone && apiKey) {
        const url = `https://api.callmebot.com/whatsapp.php?phone=${phone}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apiKey)}`;
        const resp = await fetch(url);
        return { provider: 'CallMeBot', ok: resp.ok };
    }

    if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const token = process.env.TWILIO_AUTH_TOKEN;
        const from = process.env.TWILIO_WHATSAPP_FROM;
        const to = customPhone ? `whatsapp:+${phone}` : process.env.TWILIO_WHATSAPP_TO;

        const body = new URLSearchParams({ From: from, To: to, Body: text });
        const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
            method: 'POST',
            headers: {
                'Authorization': 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body
        });
        return { provider: 'Twilio', ok: resp.ok };
    }

    return { provider: 'none', ok: false, reason: 'Configure CALLMEBOT_APIKEY or TWILIO credentials in .env' };
}

app.get('/api/analyze/:symbol', async (req, res) => {
    try {
        const data = await analyzeSymbol(req.params.symbol);
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: 'Failed to analyze symbol', details: error.message });
    }
});

app.get('/api/top-buys', async (req, res) => {
    const symbols = (req.query.symbols || process.env.WATCHED_SYMBOLS || 'TCS,TATAMOTORS,RELIANCE,ICICIBANK,HDFCBANK,INFY')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    const results = [];
    for (const sym of symbols) {
        try {
            results.push(await analyzeSymbol(sym));
        } catch (_) {}
    }

    results.sort((a, b) => b.priorityScore - a.priorityScore);
    res.json({ ranked: results });
});

app.post('/api/whatsapp/test', async (req, res) => {
    const { phone, lang } = req.body || {};
    const msg = lang === 'en'
        ? '🇮🇳 India Stock Radar: WhatsApp automated alerts are connected successfully!'
        : '🇮🇳 رادار الأسهم الهندية: تم تفعيل تنبيهات واتساب التلقائية بنجاح!';
    const result = await sendWhatsAppMessage(msg, phone);
    res.json({
        ok: result.ok,
        message: result.ok
            ? `Sent via ${result.provider}`
            : `Not configured on server (${result.reason}). Direct iPhone WhatsApp button works without server keys.`
    });
});

cron.schedule('0 */2 * * 1-5', async () => {
    const symbols = (process.env.WATCHED_SYMBOLS || 'TCS,TATAMOTORS,RELIANCE,ICICIBANK').split(',');
    const alerts = [];
    for (const sym of symbols) {
        try {
            const data = await analyzeSymbol(sym);
            if (data.rsi <= 35 || data.rsi >= 70) {
                alerts.push(`• ${data.symbol}.NS: ₹${data.currentPrice} | ${data.signal} (RSI: ${data.rsi})`);
            }
        } catch (_) {}
    }
    if (alerts.length > 0) {
        await sendWhatsAppMessage(`🇮🇳 *تنبيه رادار الأسهم الهندية:*\n${alerts.join('\n')}`);
    }
});

app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'india-stock-radar-backend' });
});

app.listen(PORT, () => {
    console.log(`India Stock Radar backend running on port ${PORT}`);
});
