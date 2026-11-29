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
const ALERT_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const stockCache = new Map();
const sentAlertsCache = new Map();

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
            // تجاهل المصدر إذا تعذر الوصول له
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

async function analyzeSymbolInternal(rawSymbol) {
    const ticker = rawSymbol.endsWith('.NS') || rawSymbol.endsWith('.BO')
        ? rawSymbol
        : `${rawSymbol}.NS`;
    const cleanSymbol = rawSymbol.replace(/\.(NS|BO)$/i, '');

    const cached = stockCache.get(ticker);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        return cached.payload;
    }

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
    return payload;
}

async function sendTelegramMessage(botToken, chatId, text) {
    const cleanToken = String(botToken || '').trim();
    const cleanChatId = String(chatId || '').trim();
    if (!cleanToken || !cleanChatId) {
        throw new Error('Telegram Bot Token and Chat ID are required');
    }

    const url = `https://api.telegram.org/bot${encodeURIComponent(cleanToken)}/sendMessage`;
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            chat_id: cleanChatId,
            text
        })
    });
    const data = await response.json();
    if (!response.ok || !data.ok) {
        throw new Error(data.description || `Telegram HTTP ${response.status}`);
    }
    return data;
}

async function sendWhatsAppMessage(phone, apiKey, text) {
    const cleanPhone = String(phone || '').replace(/[^\d]/g, '');
    const cleanKey = String(apiKey || '').trim();
    if (!cleanPhone || !cleanKey) {
        throw new Error('WhatsApp phone and API key are required');
    }

    const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(cleanPhone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(cleanKey)}`;
    const response = await fetch(url);
    const bodyText = await response.text();
    if (!response.ok) {
        throw new Error(`CallMeBot error (${response.status}): ${bodyText}`);
    }
    return bodyText;
}

async function dispatchAlertMessage(channels = {}, text) {
    const deliveries = [];
    if (channels.tgToken && channels.tgChatId) {
        await sendTelegramMessage(channels.tgToken, channels.tgChatId, text);
        deliveries.push('telegram');
    }
    if (channels.waPhone && channels.waApiKey) {
        await sendWhatsAppMessage(channels.waPhone, channels.waApiKey, text);
        deliveries.push('whatsapp');
    }
    if (deliveries.length === 0) {
        throw new Error('أدخل بيانات تيليجرام (Token + Chat ID) أو واتساب أولاً');
    }
    return deliveries;
}

function buildStockAlertText(lang, sym, price, alertCode, rsi, targetSell) {
    const isEn = lang === 'en';
    if (isEn) {
        let reason = '';
        if (alertCode === 'TARGET_HIT') {
            reason = `Target sell price reached (₹${price} >= ₹${targetSell})`;
        } else if (alertCode === 'RSI_SELL') {
            reason = `Sell / Overbought signal (RSI: ${rsi})`;
        } else {
            reason = `Strong buy signal (RSI: ${rsi})`;
        }
        return `🇮🇳 India Stock Radar\nStock: ${sym}.NS\nCurrent Price: ₹${price}\nAlert: ${reason}`;
    }

    let reasonAr = '';
    if (alertCode === 'TARGET_HIT') {
        reasonAr = `وصل لهدف البيع (₹${price} >= ₹${targetSell})`;
    } else if (alertCode === 'RSI_SELL') {
        reasonAr = `إشارة بيع / تشبع شرائي (RSI: ${rsi})`;
    } else {
        reasonAr = `فرصة شراء قوية (RSI: ${rsi})`;
    }
    return `🇮🇳 رادار الأسهم الهندية\nالسهم: ${sym}.NS\nالسعر الحالي: ₹${price}\nالتنبيه: ${reasonAr}`;
}

app.post('/api/alerts/test', async (req, res) => {
    try {
        const { tgToken, tgChatId, waPhone, waApiKey, message, lang } = req.body || {};
        const defaultMsg = lang === 'en'
            ? '✅ India Stock Radar alerts are connected successfully!'
            : '✅ تم ربط رادار الأسهم الهندية بالتنبيهات بنجاح!';
        const text = message || defaultMsg;
        const deliveries = await dispatchAlertMessage({ tgToken, tgChatId, waPhone, waApiKey }, text);
        res.json({ ok: true, deliveries });
    } catch (error) {
        res.status(400).json({ ok: false, error: error.message });
    }
});

app.post('/api/alerts/check', async (req, res) => {
    try {
        const { tgToken, tgChatId, waPhone, waApiKey, stocks = [], lang = 'ar' } = req.body || {};
        const hasTg = Boolean(tgToken && tgChatId);
        const hasWa = Boolean(waPhone && waApiKey);
        if (!hasTg && !hasWa) {
            return res.status(400).json({ ok: false, error: 'أدخل بيانات تيليجرام أو واتساب أولاً' });
        }

        const triggeredAlerts = [];
        const recipientTag = hasTg ? `tg:${tgChatId}` : `wa:${waPhone}`;

        for (const item of stocks) {
            const sym = (item.symbol || '').trim().toUpperCase();
            if (!sym) continue;

            try {
                const live = await analyzeSymbolInternal(sym);
                const price = live.currentPrice;
                const rsi = live.rsi;
                const targetSell = item.targetSellPrice ? Number(item.targetSellPrice) : null;

                let alertCode = null;
                if (targetSell && price >= targetSell) {
                    alertCode = 'TARGET_HIT';
                } else if (rsi >= 70) {
                    alertCode = 'RSI_SELL';
                } else if (rsi <= 35) {
                    alertCode = 'RSI_BUY';
                }

                if (alertCode) {
                    const alertKey = `${recipientTag}:${sym}:${alertCode}`;
                    const lastSent = sentAlertsCache.get(alertKey) || 0;
                    if (Date.now() - lastSent > ALERT_COOLDOWN_MS) {
                        const msg = buildStockAlertText(lang, sym, price, alertCode, rsi, targetSell);
                        await dispatchAlertMessage({ tgToken, tgChatId, waPhone, waApiKey }, msg);
                        sentAlertsCache.set(alertKey, Date.now());
                        triggeredAlerts.push({ symbol: sym, code: alertCode });
                    }
                }
            } catch (_) {
                // تجاهل سهم واحد إذا فشل مؤقتاً
            }
        }

        res.json({ ok: true, sentCount: triggeredAlerts.length, alerts: triggeredAlerts });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.get('/api/analyze/:symbol', async (req, res) => {
    const rawSymbol = (req.params.symbol || '').trim().toUpperCase();
    if (!rawSymbol) {
        return res.status(400).json({ error: 'Symbol is required' });
    }

    const ticker = rawSymbol.endsWith('.NS') || rawSymbol.endsWith('.BO')
        ? rawSymbol
        : `${rawSymbol}.NS`;

    try {
        const payload = await analyzeSymbolInternal(rawSymbol);
        res.json(payload);
    } catch (error) {
        const cached = stockCache.get(ticker);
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
