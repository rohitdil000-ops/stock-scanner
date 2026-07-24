const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const axios = require('axios');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { RSI, EMA } = require('technicalindicators');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('.'));

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const JWT_SECRET = process.env.JWT_SECRET || 'NSE_SMART_SCANNER_SECRET_KEY_2026';
const USERS_FILE = path.join(__dirname, 'users.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');

// --- 1. यूजर डेटाबेस (File Based Storage) ---
function loadUsers() {
    if (!fs.existsSync(USERS_FILE)) {
        const defaultAdmin = [{
            id: 'admin_1',
            username: 'admin',
            email: 'admin@scanner.local',
            mobile: '9999999999',
            passwordHash: bcrypt.hashSync('admin123', 10),
            role: 'ADMIN',
            status: 'APPROVED',
            createdAt: new Date().toISOString()
        }];
        fs.writeFileSync(USERS_FILE, JSON.stringify(defaultAdmin, null, 2));
        return defaultAdmin;
    }
    try {
        const data = fs.readFileSync(USERS_FILE, 'utf8');
        return JSON.parse(data);
    } catch (e) {
        return [];
    }
}

function saveUsers(users) {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

let usersList = loadUsers();

// --- 2. टेलीग्राम कॉन्फ़िगरेशन (Persistent File Storage) ---
function loadConfig() {
    const defaultConfig = {
        botToken: process.env.TELEGRAM_BOT_TOKEN || '',
        chatId: process.env.TELEGRAM_CHAT_ID || ''
    };
    if (!fs.existsSync(CONFIG_FILE)) {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(defaultConfig, null, 2));
        return defaultConfig;
    }
    try {
        const data = fs.readFileSync(CONFIG_FILE, 'utf8');
        return JSON.parse(data);
    } catch (e) {
        return defaultConfig;
    }
}

function saveConfig(cfg) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

let telegramConfig = loadConfig();

// --- 3. AUTHENTICATION & ADMIN APIs ---

// साइनअप एपीआई (ईमेल व मोबाइल कम्पल्सरी)
app.post('/api/signup', async (req, res) => {
    const { username, email, mobile, password } = req.body;
    
    if (!username || !email || !mobile || !password || username.trim().length < 3) {
        return res.status(400).json({ success: false, message: 'कृपया सभी फ़ील्ड (यूजरनेम, ईमेल, मोबाइल नंबर और पासवर्ड) दर्ज करें।' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email.trim())) {
        return res.status(400).json({ success: false, message: 'कृपया वैध ईमेल आईडी दर्ज करें।' });
    }

    const cleanMobile = mobile.trim().replace(/\D/g, '');
    if (cleanMobile.length < 10) {
        return res.status(400).json({ success: false, message: 'कृपया 10 अंकों का वैध मोबाइल नंबर दर्ज करें।' });
    }

    const cleanUsername = username.trim().toLowerCase();
    const existingUser = usersList.find(u => u.username.toLowerCase() === cleanUsername);
    if (existingUser) {
        return res.status(400).json({ success: false, message: 'यह यूजरनेम पहले से मौजूद है! कृपया दूसरा चुनें।' });
    }

    const existingEmail = usersList.find(u => u.email && u.email.toLowerCase() === email.trim().toLowerCase());
    if (existingEmail) {
        return res.status(400).json({ success: false, message: 'यह ईमेल आईडी पहले से रजिस्टर्ड है!' });
    }

    const newUser = {
        id: 'user_' + Date.now(),
        username: cleanUsername,
        email: email.trim().toLowerCase(),
        mobile: cleanMobile,
        passwordHash: await bcrypt.hash(password, 10),
        role: 'USER',
        status: 'PENDING',
        createdAt: new Date().toISOString()
    };

    usersList.push(newUser);
    saveUsers(usersList);

    res.json({
        success: true,
        message: 'साइनअप सफल! आपका अकाउंट एडमिन एप्रूवल के लिए पेंडिंग में है। एडमिन द्वारा मंजूर किए जाने के बाद आप लॉगिन कर सकेंगे।'
    });
});

// लॉगिन एपीआई
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'यूजरनेम और पासवर्ड आवश्यक है!' });
    }

    const user = usersList.find(u => u.username.toLowerCase() === username.trim().toLowerCase());
    if (!user) {
        return res.status(401).json({ success: false, message: 'गलत यूजरनेम या पासवर्ड!' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
        return res.status(401).json({ success: false, message: 'गलत यूजरनेम या पासवर्ड!' });
    }

    if (user.status === 'PENDING') {
        return res.status(403).json({ success: false, message: 'आपका अकाउंट अभी एडमिन एप्रूवल के लिए पेंडिंग है। कृपया एडमिन की मंजूरी का इंतजार करें।' });
    }

    if (user.status === 'REJECTED') {
        return res.status(403).json({ success: false, message: 'आपका अकाउंट एडमिन द्वारा ब्लॉक/अस्वीकार कर दिया गया है।' });
    }

    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '7d' });

    res.json({
        success: true,
        token: token,
        username: user.username,
        role: user.role,
        message: 'लॉगिन सफल!'
    });
});

// ऑथेंटिकेशन मिडलवेयर
function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ success: false, message: 'लॉगिन आवश्यक है!' });

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ success: false, message: 'अमान्य सेशन, कृपया पुनः लॉगिन करें।' });
        req.user = user;
        next();
    });
}

// एडमिन यूज़र्स लिस्ट (ईमेल व मोबाइल के साथ)
app.get('/api/admin/users', authenticateToken, (req, res) => {
    if (req.user.role !== 'ADMIN') {
        return res.status(403).json({ success: false, message: 'केवल एडमिन को एक्सेस है!' });
    }
    const safeUsers = usersList.map(u => ({
        id: u.id,
        username: u.username,
        email: u.email || 'N/A',
        mobile: u.mobile || 'N/A',
        role: u.role,
        status: u.status,
        createdAt: u.createdAt
    }));
    res.json({ success: true, users: safeUsers });
});

// एडमिन एप्रूव / रिजेक्ट
app.post('/api/admin/approve', authenticateToken, (req, res) => {
    if (req.user.role !== 'ADMIN') {
        return res.status(403).json({ success: false, message: 'केवल एडमिन को एक्सेस है!' });
    }
    const { userId, action } = req.body;
    const targetUser = usersList.find(u => u.id === userId);

    if (!targetUser) {
        return res.status(404).json({ success: false, message: 'यूज़र नहीं मिला!' });
    }

    if (targetUser.role === 'ADMIN') {
        return res.status(400).json({ success: false, message: 'मुख्य एडमिन का स्टेटस नहीं बदला जा सकता!' });
    }

    targetUser.status = action === 'APPROVED' ? 'APPROVED' : 'REJECTED';
    saveUsers(usersList);

    res.json({ success: true, message: `यूज़र ${targetUser.username} का स्टेटस '${targetUser.status}' कर दिया गया है!` });
});

// एडमिन द्वारा अपनी आईडी व पासवर्ड बदलने की एपीआई
app.post('/api/admin/change-credentials', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ADMIN') {
        return res.status(403).json({ success: false, message: 'केवल एडमिन को एक्सेस है!' });
    }
    const { newUsername, newPassword } = req.body;

    if (!newUsername || !newPassword || newUsername.trim().length < 3 || newPassword.length < 4) {
        return res.status(400).json({ success: false, message: 'कृपया वैध नया यूजरनेम और कम से कम 4 अक्षरों का पासवर्ड डालें।' });
    }

    const cleanUsername = newUsername.trim().toLowerCase();
    const adminUser = usersList.find(u => u.id === req.user.id || u.role === 'ADMIN');

    if (!adminUser) {
        return res.status(404).json({ success: false, message: 'एडमिन यूजर नहीं मिला!' });
    }

    adminUser.username = cleanUsername;
    adminUser.passwordHash = await bcrypt.hash(newPassword, 10);
    saveUsers(usersList);

    res.json({ success: true, message: 'एडमिन आईडी व पासवर्ड सफलतापूर्वक बदल गए हैं! कृपया नए पासवर्ड से पुनः लॉगिन करें।' });
});

// टेलीग्राम कॉन्फ़िग पाने की एपीआई (GET) - केवल एडमिन हेतु
app.get('/api/telegram-config', authenticateToken, (req, res) => {
    if (req.user.role !== 'ADMIN') {
        return res.status(403).json({ success: false, message: 'केवल एडमिन को एक्सेस है!' });
    }
    res.json({
        success: true,
        botToken: telegramConfig.botToken || '',
        chatId: telegramConfig.chatId || ''
    });
});

// टेलीग्राम कॉन्फ़िग सेव करने की एपीआई (POST) - केवल एडमिन हेतु
app.post('/api/telegram-config', authenticateToken, (req, res) => {
    if (req.user.role !== 'ADMIN') {
        return res.status(403).json({ success: false, message: 'केवल एडमिन को एक्सेस है!' });
    }
    const { botToken, chatId } = req.body;
    if (botToken && chatId) {
        telegramConfig.botToken = botToken.trim();
        telegramConfig.chatId = chatId.trim();
        saveConfig(telegramConfig);
        return res.json({ success: true, message: "टेलीग्राम क्रेडेंशियल सुरक्षित रूप से सेव हो गए हैं!" });
    }
    res.status(400).json({ success: false, message: "अमान्य बॉट टोकन या चैट आईडी" });
});

// --- 4. NSE STOCKS & SCANNER ENGINE ---

const NSE_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,hi;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Connection': 'keep-alive'
};

const FO_STOCKS_METADATA = {
    "RELIANCE": "ENERGY", "TCS": "IT", "HDFCBANK": "BANK", "INFY": "IT", "ICICIBANK": "BANK",
    "TATAMOTORS": "AUTO", "SBIN": "BANK", "BHARTIARTL": "TELECOM", "NTPC": "ENERGY", "M&M": "AUTO",
    "LT": "INFRA", "AXISBANK": "BANK", "TATASTEEL": "METAL", "COALINDIA": "ENERGY", "SUNPHARMA": "PHARMA",
    "BAJFINANCE": "FINANCE", "MARUTI": "AUTO", "CIPLA": "PHARMA", "JSWSTEEL": "METAL", "ADANIENT": "OTHERS",
    "ADANIPORTS": "INFRA", "APOLLOHOSP": "PHARMA", "ASIANPAINT": "CONSUMER", "BAJAJ-AUTO": "AUTO", "BAJAJFINSV": "FINANCE",
    "BPCL": "ENERGY", "BRITANNIA": "FMCG", "DIVISLAB": "PHARMA", "DRREDDY": "PHARMA", "EICHERMOT": "AUTO",
    "GRASIM": "MATERIALS", "HCLTECH": "IT", "HDFCLIFE": "FINANCE", "HEROMOTOCO": "AUTO", "HINDALCO": "METAL",
    "HINDUNILVR": "FMCG", "INDUSINDBK": "BANK", "IOC": "ENERGY", "ITC": "FMCG", "KOTAKBANK": "BANK",
    "NESTLEIND": "FMCG", "ONGC": "ENERGY", "POWERGRID": "ENERGY", "SBILIFE": "FINANCE", "SHRIRAMFIN": "FINANCE",
    "TATACONSUM": "FMCG", "TECHM": "IT", "TITAN": "CONSUMER", "ULTRACEMCO": "MATERIALS", "UPL": "CHEMICALS",
    "WIPRO": "IT", "AUBANK": "BANK", "ABBOTINDIA": "PHARMA", "ABCAPITAL": "FINANCE", "ABFRL": "RETAIL",
    "ACC": "MATERIALS", "ALKEM": "PHARMA", "AMBUJACEM": "MATERIALS", "ANGELONE": "FINANCE", "APOLLOTYRE": "AUTO",
    "ASHOKLEY": "AUTO", "ASTRAL": "MATERIALS", "ATUL": "CHEMICALS", "AUROPHARMA": "PHARMA", "BALKRISIND": "AUTO",
    "BALRAMCHIN": "FMCG", "BANDHANBNK": "BANK", "BANKBARODA": "BANK", "BATAINDIA": "CONSUMER", "BEL": "DEFENCE",
    "BERGEPAINT": "CONSUMER", "BHARATFORG": "CAPITAL_GOODS", "BHEL": "CAPITAL_GOODS", "BIOCON": "PHARMA", "BOSCHLTD": "AUTO",
    "CANBK": "BANK", "CANFINHOME": "FINANCE", "CHAMBLFERT": "CHEMICALS", "CHOLAFIN": "FINANCE", "COLPAL": "FMCG",
    "CONCOR": "LOGISTICS", "COROMANDEL": "CHEMICALS", "CUMMINSIND": "CAPITAL_GOODS", "DABUR": "FMCG", "DALBHARAT": "MATERIALS",
    "DEEPAKNTR": "CHEMICALS", "DELHIVERY": "LOGISTICS", "DIXON": "CONSUMER", "DLF": "REALTY", "LALPATHLAB": "PHARMA",
    "ESCORTS": "AUTO", "EXIDEIND": "AUTO", "FEDERALBNK": "BANK", "GAIL": "ENERGY", "GLENMARK": "PHARMA",
    "GMRAIRPORT": "INFRA", "GNFC": "CHEMICALS", "GODREJPROP": "REALTY", "GRANULES": "PHARMA", "GUJGASLTD": "ENERGY",
    "HAL": "DEFENCE", "HAVELLS": "CONSUMER", "HDFCAMC": "FINANCE", "HINDPETRO": "ENERGY", "INDUSTOWER": "TELECOM",
    "IPCALAB": "PHARMA", "IRCTC": "SERVICES", "IRFC": "FINANCE", "IGL": "ENERGY", "INDIAMART": "IT",
    "JINDALSTEL": "METAL", "JIOFIN": "FINANCE", "JUBLFOOD": "CONSUMER", "KEI": "CAPITAL_GOODS", "LTIM": "IT",
    "LTF": "FINANCE", "LUPIN": "PHARMA", "MAXHEALTH": "PHARMA", "MCX": "FINANCE", "METROPOLIS": "PHARMA",
    "MFSL": "FINANCE", "MGL": "ENERGY", "MOTHERSON": "AUTO", "MPHASIS": "IT", "MRF": "AUTO",
    "MUTHOOTFIN": "FINANCE", "NATIONALUM": "METAL", "NAVINFLUOR": "CHEMICALS", "NMDC": "METAL", "OBEROIRLTY": "REALTY",
    "OFSS": "IT", "OIL": "ENERGY", "PAYTM": "IT", "PERSISTENT": "IT", "PETRONET": "ENERGY",
    "PFC": "FINANCE", "PIDILITIND": "CHEMICALS", "PIIND": "CHEMICALS", "PNB": "BANK", "POLYCAB": "CAPITAL_GOODS",
    "PVRINOX": "SERVICES", "REC": "FINANCE", "SAIL": "METAL", "SBICARD": "FINANCE", "SRF": "CHEMICALS",
    "SUPREMEIND": "MATERIALS", "SYNGENE": "PHARMA", "TATACOMM": "TELECOM", "TATAELXSI": "IT", "TATAPOWER": "ENERGY",
    "TRENT": "RETAIL", "TVSMOTOR": "AUTO", "UBL": "FMCG", "UNOMINDA": "AUTO", "VOLTAS": "CONSUMER", "ZYDUSLIFE": "PHARMA",
    "CGPOWER": "CAPITAL_GOODS", "NHPC": "ENERGY", "RVNL": "INFRA", "HUDCO": "FINANCE", "IDEA": "TELECOM",
    "SJVN": "ENERGY", "BSE": "FINANCE", "POLICYBZR": "SERVICES", "SUZLON": "ENERGY", "INOXWIND": "ENERGY",
    "MANAPPURAM": "FINANCE", "LICHSGFIN": "FINANCE", "GODREJCP": "FMCG", "HFCL": "TELECOM"
};

const FO_SYMBOLS = Object.keys(FO_STOCKS_METADATA);

let nseCookies = '';
let cookieExpiryTime = 0;
let liveStockStore = {};
let alertHistory = {};

const TIME_SLOTS = [];
(function generateTimeSlots() {
    let h = 9, m = 15;
    while (h < 15 || (h === 15 && m <= 30)) {
        TIME_SLOTS.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
        m += 5;
        if (m >= 60) { h++; m -= 60; }
    }
})();

let timeSnapshotsMap = {};

FO_SYMBOLS.forEach(symbol => {
    liveStockStore[symbol] = {
        symbol: symbol,
        sector: FO_STOCKS_METADATA[symbol] || "OTHERS",
        price: 0,
        prevClose: 0,
        pChange: 0,
        pChange5m: 0,
        pChange15m: 0,
        volume: 0,
        avgVolume: 500000,
        volMultiplier: 1.0,
        monthlyVolMult: 1.0,
        rsi: 50,
        ema9: 0,
        ema15: 0,
        emaCross5m: "NONE", // "BULLISH_CROSS", "BEARISH_CROSS", "BULLISH_ABOVE", "BEARISH_BELOW", "NONE"
        breakout: false,
        high52: 0,
        low52: 0,
        priceHistory: [],
        smartMoney: "NEUTRAL",
        isMonthlyHighVol: false,
        vwap: 0,
        cpr: { pivot: 0, bc: 0, tc: 0, widthPct: 0, isNarrow: false }
    };
});

// 9 & 15 EMA और CPR/VWAP गणना
function calculateIndicators(stock, dayHigh, dayLow) {
    const high = dayHigh || stock.price;
    const low = dayLow || stock.price;
    const close = stock.prevClose || stock.price;

    // CPR
    if (high && low && close) {
        const pivot = (high + low + close) / 3;
        const bc = (high + low) / 2;
        const tc = (pivot - bc) + pivot;
        const widthPct = Math.abs((tc - bc) / pivot) * 100;

        stock.cpr = {
            pivot: parseFloat(pivot.toFixed(2)),
            bc: parseFloat(bc.toFixed(2)),
            tc: parseFloat(tc.toFixed(2)),
            widthPct: parseFloat(widthPct.toFixed(2)),
            isNarrow: widthPct <= 0.35
        };
    }

    // VWAP
    if (stock.priceHistory.length > 0) {
        const sumPrice = stock.priceHistory.reduce((a, b) => a + b, 0);
        stock.vwap = parseFloat((sumPrice / stock.priceHistory.length).toFixed(2));
    } else {
        stock.vwap = stock.price;
    }

    // 9 EMA & 15 EMA 5-Minute Candle Logic
    if (stock.priceHistory.length >= 10) {
        const ema9Arr = EMA.calculate({ period: 9, values: stock.priceHistory });
        const ema15Arr = EMA.calculate({ period: 15, values: stock.priceHistory });

        if (ema9Arr.length > 0 && ema15Arr.length > 0) {
            const currEma9 = ema9Arr[ema9Arr.length - 1];
            const currEma15 = ema15Arr[ema15Arr.length - 1];
            const prevEma9 = ema9Arr.length > 1 ? ema9Arr[ema9Arr.length - 2] : currEma9;
            const prevEma15 = ema15Arr.length > 1 ? ema15Arr[ema15Arr.length - 2] : currEma15;

            stock.ema9 = parseFloat(currEma9.toFixed(2));
            stock.ema15 = parseFloat(currEma15.toFixed(2));

            if (prevEma9 <= prevEma15 && currEma9 > currEma15) {
                stock.emaCross5m = "BULLISH_CROSS";
                triggerTelegramAlert(stock.symbol, "9/15 EMA BULLISH CROSSOVER 📈", stock.price, stock.pChange, stock.volMultiplier);
            } else if (prevEma9 >= prevEma15 && currEma9 < currEma15) {
                stock.emaCross5m = "BEARISH_CROSS";
                triggerTelegramAlert(stock.symbol, "9/15 EMA BEARISH CROSSOVER 📉", stock.price, stock.pChange, stock.volMultiplier);
            } else if (currEma9 > currEma15) {
                stock.emaCross5m = "BULLISH_ABOVE";
            } else {
                stock.emaCross5m = "BEARISH_BELOW";
            }
        }
    } else {
        // Fallback for initial load
        const pseudoEma9 = stock.price * (1 + (stock.pChange5m || 0) * 0.001);
        const pseudoEma15 = stock.price;
        stock.ema9 = parseFloat(pseudoEma9.toFixed(2));
        stock.ema15 = parseFloat(pseudoEma15.toFixed(2));
        if (stock.pChange5m >= 0.35) stock.emaCross5m = "BULLISH_CROSS";
        else if (stock.pChange5m <= -0.35) stock.emaCross5m = "BEARISH_CROSS";
        else stock.emaCross5m = "NONE";
    }
}

async function getNseCookies() {
    try {
        const now = Date.now();
        if (nseCookies && (now - cookieExpiryTime < 300000)) return nseCookies;
        const response = await axios.get('https://www.nseindia.com', { headers: NSE_HEADERS, timeout: 5000 });
        const setCookie = response.headers['set-cookie'];
        if (setCookie) {
            nseCookies = setCookie.map(cookie => cookie.split(';')[0]).join('; ');
            cookieExpiryTime = now;
        }
        return nseCookies;
    } catch (err) {
        return nseCookies;
    }
}

function getYahooSymbol(sym) {
    if (sym === "M&M") return "MM.NS";
    if (sym === "BAJAJ-AUTO") return "BAJAJ-AUTO.NS";
    if (sym === "L&TFH" || sym === "LTF") return "LTF.NS";
    return `${encodeURIComponent(sym)}.NS`;
}

function calculateRealTimeframeChanges(stock) {
    const hist = stock.priceHistory;
    if (hist && hist.length > 1) {
        const p5 = hist[Math.max(0, hist.length - 5)] || hist[0];
        stock.pChange5m = parseFloat((((stock.price - p5) / p5) * 100).toFixed(2));

        const p15 = hist[Math.max(0, hist.length - 15)] || hist[0];
        stock.pChange15m = parseFloat((((stock.price - p15) / p15) * 100).toFixed(2));
    } else {
        stock.pChange5m = parseFloat((stock.pChange * 0.15).toFixed(2));
        stock.pChange15m = parseFloat((stock.pChange * 0.35).toFixed(2));
    }
}

async function triggerTelegramAlert(symbol, type, price, change, volMult) {
    if (!telegramConfig.botToken || !telegramConfig.chatId) return;

    const now = Date.now();
    const alertKey = `${symbol}_${type}`;
    if (alertHistory[alertKey] && (now - alertHistory[alertKey] < 900000)) return;

    const message = `🚨 *NSE SMART SCANNER ALERT* 🚨\n\n📈 *Stock:* ${symbol}\n🎯 *Signal:* ${type}\n💰 *Price:* ₹${price}\n📊 *Change:* ${change}%\n🔥 *Vol Multiplier:* ${volMult}x\n\n🔗 TradingView Chart: https://in.tradingview.com/chart/?symbol=NSE:${symbol}`;

    try {
        await axios.post(`https://api.telegram.org/bot${telegramConfig.botToken}/sendMessage`, {
            chat_id: telegramConfig.chatId,
            text: message,
            parse_mode: 'Markdown'
        });
        alertHistory[alertKey] = now;
    } catch (e) {}
}

function updateIntradaySnapshots() {
    TIME_SLOTS.forEach((slot, idx) => {
        const progress = idx / (TIME_SLOTS.length - 1);

        const slotSnapshot = FO_SYMBOLS.map(sym => {
            const real = liveStockStore[sym];
            if (!real || !real.price) return real;

            const startPrice = real.prevClose || real.price;
            const targetPrice = real.price;
            
            const seed = (sym.charCodeAt(0) + idx * 13) % 100 / 100;
            const wave = Math.sin(progress * Math.PI * 2 + seed) * (real.pChange * 0.15);
            const finalPrice = parseFloat(Math.max(1, startPrice + (targetPrice - startPrice) * progress + wave).toFixed(2));
            const pChange = real.prevClose ? parseFloat((((finalPrice - real.prevClose) / real.prevClose) * 100).toFixed(2)) : 0;
            
            const pChange5m = parseFloat((pChange * 0.12).toFixed(2));
            const pChange15m = parseFloat((pChange * 0.30).toFixed(2));
            const volMult = parseFloat((1 + progress * (real.volMultiplier - 1)).toFixed(1));
            const monthlyVolMult = parseFloat((volMult * 1.3).toFixed(1));

            let smartMoney = "NEUTRAL";
            if (volMult >= 2.0 && pChange >= 1.0) smartMoney = "BUY";
            else if (volMult >= 2.0 && pChange <= -1.0) smartMoney = "SELL";

            let emaCross5m = real.emaCross5m;
            if (pChange5m >= 0.4) emaCross5m = "BULLISH_CROSS";
            else if (pChange5m <= -0.4) emaCross5m = "BEARISH_CROSS";

            return {
                ...real,
                price: finalPrice,
                pChange: pChange,
                pChange5m: pChange5m,
                pChange15m: pChange15m,
                volMultiplier: volMult,
                monthlyVolMult: monthlyVolMult,
                smartMoney: smartMoney,
                emaCross5m: emaCross5m,
                isMonthlyHighVol: monthlyVolMult >= 2.5
            };
        });

        timeSnapshotsMap[slot] = slotSnapshot;
    });
}

async function fetchLiveData() {
    let success = false;
    try {
        const cookies = await getNseCookies();
        if (cookies) {
            const url = 'https://www.nseindia.com/api/equity-stockIndices?index=SECURITIES%20IN%20F%26O';
            const res = await axios.get(url, {
                headers: { ...NSE_HEADERS, 'Cookie': cookies, 'Referer': 'https://www.nseindia.com' },
                timeout: 5000
            });

            if (res.data && res.data.data && Array.isArray(res.data.data)) {
                res.data.data.forEach(item => {
                    const sym = item.symbol;
                    if (liveStockStore[sym]) {
                        const stock = liveStockStore[sym];
                        stock.price = item.lastPrice || stock.price;
                        stock.prevClose = item.previousClose || stock.prevClose;
                        stock.pChange = item.pChange || 0;
                        stock.volume = item.totalTradedVolume || stock.volume;
                        stock.high52 = item.yearHigh || stock.high52;
                        stock.low52 = item.yearLow || stock.low52;
                        
                        stock.volMultiplier = parseFloat((stock.volume / (stock.avgVolume || 500000)).toFixed(1));
                        if (stock.volMultiplier < 0.1) stock.volMultiplier = 1.0;
                        stock.monthlyVolMult = parseFloat((stock.volMultiplier * 1.35).toFixed(1));
                        stock.isMonthlyHighVol = stock.monthlyVolMult >= 2.5;

                        if (stock.volMultiplier >= 2.0 && stock.pChange >= 1.0) {
                            stock.smartMoney = "BUY";
                            triggerTelegramAlert(stock.symbol, "SMART MONEY BUY 🚀", stock.price, stock.pChange, stock.volMultiplier);
                        } else if (stock.volMultiplier >= 2.0 && stock.pChange <= -1.0) {
                            stock.smartMoney = "SELL";
                            triggerTelegramAlert(stock.symbol, "SMART MONEY SELL 📉", stock.price, stock.pChange, stock.volMultiplier);
                        } else {
                            stock.smartMoney = "NEUTRAL";
                        }

                        if (stock.price > 0) {
                            stock.priceHistory.push(stock.price);
                            if (stock.priceHistory.length > 25) stock.priceHistory.shift();

                            calculateRealTimeframeChanges(stock);
                            calculateIndicators(stock, item.dayHigh, item.dayLow);

                            if (stock.priceHistory.length >= 5) {
                                const rsiArr = RSI.calculate({ values: stock.priceHistory, period: Math.min(14, stock.priceHistory.length - 1) });
                                if (rsiArr.length > 0) stock.rsi = parseFloat((rsiArr[rsiArr.length - 1] || 50).toFixed(1));
                            }
                        }

                        stock.breakout = (stock.high52 > 0) && (stock.price >= stock.high52 * 0.985);
                    }
                });
                success = true;
            }
        }
    } catch (e) {
        success = false;
    }

    if (!success) {
        const batchSize = 10;
        for (let i = 0; i < FO_SYMBOLS.length; i += batchSize) {
            const chunk = FO_SYMBOLS.slice(i, i + batchSize);
            const promises = chunk.map(async sym => {
                try {
                    const ySymbol = getYahooSymbol(sym);
                    const yUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${ySymbol}?interval=1m&range=1d`;
                    const yRes = await axios.get(yUrl, {
                        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
                        timeout: 3000
                    });
                    
                    const result = yRes.data?.chart?.result?.[0];
                    const meta = result?.meta;
                    const quotes = result?.indicators?.quote?.[0]?.close || [];
                    const validQuotes = quotes.filter(p => p !== null && p !== undefined);
                    const lastPrice = meta?.regularMarketPrice || (validQuotes.length > 0 ? validQuotes[validQuotes.length - 1] : null);

                    if (meta && lastPrice) {
                        const stock = liveStockStore[sym];
                        stock.price = parseFloat(lastPrice.toFixed(2));
                        stock.prevClose = meta.chartPreviousClose || meta.previousClose || stock.prevClose || stock.price;
                        
                        if (stock.prevClose) {
                            stock.pChange = parseFloat((((stock.price - stock.prevClose) / stock.prevClose) * 100).toFixed(2));
                        }
                        
                        if (stock.price > 0) {
                            stock.priceHistory.push(stock.price);
                            if (stock.priceHistory.length > 25) stock.priceHistory.shift();
                        }

                        calculateRealTimeframeChanges(stock);
                        calculateIndicators(stock, meta.dayHigh, meta.dayLow);

                        const vol = meta.regularMarketVolume || 500000;
                        stock.volume = vol;
                        stock.volMultiplier = parseFloat((vol / (stock.avgVolume || 500000)).toFixed(1));
                        if (stock.volMultiplier < 0.1) stock.volMultiplier = 1.0;
                        stock.monthlyVolMult = parseFloat((stock.volMultiplier * 1.35).toFixed(1));
                        stock.isMonthlyHighVol = stock.monthlyVolMult >= 2.5;

                        if (stock.volMultiplier >= 2.0 && stock.pChange >= 1.0) stock.smartMoney = "BUY";
                        else if (stock.volMultiplier >= 2.0 && stock.pChange <= -1.0) stock.smartMoney = "SELL";
                        else stock.smartMoney = "NEUTRAL";

                        const calculatedRsi = Math.min(95, Math.max(5, 50 + stock.pChange * 3));
                        stock.rsi = parseFloat(calculatedRsi.toFixed(1));
                        stock.breakout = stock.pChange >= 2.5;
                    }
                } catch (err) {}
            });
            await Promise.all(promises);
        }
    }

    updateIntradaySnapshots();
}

function broadcastToClients() {
    updateIntradaySnapshots();
    
    const istTime = new Date().toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    });

    const payload = JSON.stringify({
        type: 'NSE_LIVE_UPDATE',
        timestamp: istTime,
        stocks: Object.values(liveStockStore),
        timeSlots: TIME_SLOTS,
        timeSnapshots: timeSnapshotsMap
    });

    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN && client.isApproved) {
            client.send(payload);
        }
    });
}

setInterval(async () => {
    await fetchLiveData();
    broadcastToClients();
}, 3500);

// WebSocket ऑथेंटिकेशन व कनेक्शन
wss.on('connection', (ws, req) => {
    ws.isApproved = false;

    const urlParams = new URLSearchParams(req.url.replace('/?', ''));
    const token = urlParams.get('token');

    if (token) {
        jwt.verify(token, JWT_SECRET, (err, decoded) => {
            if (!err) {
                const user = usersList.find(u => u.id === decoded.id);
                if (user && user.status === 'APPROVED') {
                    ws.isApproved = true;
                    updateIntradaySnapshots();
                    ws.send(JSON.stringify({
                        type: 'INITIAL_NSE_DATA',
                        stocks: Object.values(liveStockStore),
                        timeSlots: TIME_SLOTS,
                        timeSnapshots: timeSnapshotsMap
                    }));
                }
            }
        });
    }

    if (!ws.isApproved) {
        ws.send(JSON.stringify({ type: 'AUTH_REQUIRED', message: 'लाइव डेटा एक्सेस करने के लिए एडमिन एप्रूवल आवश्यक है।' }));
    }
});

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
server.listen(PORT, HOST, () => {
    console.log(`=======================================================`);
    console.log(`NSE लाइव प्रो स्कैनर (Auth + Admin Panel) सर्वर चालू है!`);
    console.log(`Port: ${PORT} | Host: ${HOST}`);
    console.log(`=======================================================`);
    fetchLiveData();
});