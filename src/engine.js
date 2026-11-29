/**
 * Le Pli — Personal AI Morning Dispatch & Evening Catch-Up Engine (Baileys v7 + Gemini)
 * -------------------------------------------------------------------------------------
 * Shared local-first engine.
 *
 * Safety invariants strictly enforced here:
 *   1. The ONLY call to sock.sendMessage() targets your own JID (sock.user.id).
 *   2. sock.readMessages() / played receipts are NEVER called, and presence is
 *      never announced (markOnlineOnConnect: false) — nothing is marked read/played.
 */

import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  getContentType,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { isBoom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import ical from 'node-ical';
import { GoogleGenAI, Type } from '@google/genai';

const FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite-preview',
  'gemini-2.5-flash-lite',
];

const DEFAULT_TICKERS = '^GSPC:S&P 500,^IXIC:Nasdaq,^STOXX50E:Euro Stoxx 50,EURUSD=X:EUR/USD,GC=F:Gold,BTC-USD:BTC';
const BIRTHDAY_KEYWORDS = ['anniv', 'birthday', 'bday', 'b-day', 'fete', 'aniversario', 'cumple'];
const BOT_HEADERS = ['☀️ *MORNING BRIEFING*', '🌆 *EVENING CATCH-UP*'];
const DIVIDER = '━━━━━━━━━━━━━━━';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toLocaleTimeString()}]`, ...a);
const warn = (...a) => console.warn(`[${new Date().toLocaleTimeString()}] ⚠️`, ...a);

const normalize = (s = '') =>
  String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const oneLine = (s = '') => String(s).replace(/\s*\n+\s*/g, ' ').trim();
const isMaskedName = (s) => !s || /[∙•*]{2,}/u.test(String(s));
const isBotBriefingText = (t = '') => BOT_HEADERS.some((h) => String(t).trim().startsWith(h));

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => (t = setTimeout(() => rej(new Error(`${label} timed out after ${ms} ms`)), ms))),
  ]);
}

export function buildConfig(rootDir, overrides = {}) {
  const env = process.env;
  const primaryModel = (overrides.geminiModel ?? env.GEMINI_MODEL)?.trim();
  const models = primaryModel
    ? [primaryModel, ...FALLBACK_MODELS.filter((m) => m !== primaryModel)]
    : [...FALLBACK_MODELS];

  const rawMode = String(overrides.mode ?? env.BRIEFING_MODE ?? 'morning').toLowerCase();
  const mode = rawMode === 'evening' ? 'evening' : 'morning';

  const latRaw = overrides.lat ?? env.WEATHER_LAT;
  const lonRaw = overrides.lon ?? env.WEATHER_LON;
  const hasExplicitCoords =
    latRaw !== undefined && latRaw !== '' && lonRaw !== undefined && lonRaw !== '' &&
    !Number.isNaN(Number(latRaw)) && !Number.isNaN(Number(lonRaw));

  const enableFinance = overrides.enableFinance ?? !/^(0|false|no)$/i.test(env.ENABLE_FINANCE ?? 'true');

  return {
    rootDir,
    mode,
    pairOnly: Boolean(overrides.pairOnly),
    force: Boolean(overrides.force),
    dryRun: overrides.dryRun ?? /^(1|true|yes)$/i.test(env.DRY_RUN || ''),
    geminiKey: (overrides.geminiKey ?? env.GEMINI_API_KEY)?.trim() || '',
    models,
    icalUrl: (overrides.icalUrl ?? env.GOOGLE_ICAL_URL)?.trim() || '',
    fbIcsPath: path.join(rootDir, 'data', 'facebook_birthdays.ics'),
    authDir: path.join(rootDir, 'auth_info_baileys'),
    storePath: path.join(rootDir, 'data', 'chat_store.json'),
    statePath: path.join(rootDir, 'data', 'state.json'),
    voiceCacheDir: path.join(rootDir, 'data', 'voice_cache'),
    logsDir: path.join(rootDir, 'logs'),
    weatherLocation: (overrides.weatherLocation ?? env.WEATHER_LOCATION ?? env.WEATHER_CITY ?? 'auto').trim() || 'auto',
    explicitCoords: hasExplicitCoords ? { lat: Number(latRaw), lon: Number(lonRaw) } : null,
    enableFinance,
    financeTickers: (overrides.financeTickers ?? env.FINANCE_TICKERS ?? DEFAULT_TICKERS)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        const [symbol, ...rest] = entry.split(':');
        return { symbol: symbol.trim(), label: (rest.join(':') || symbol).trim() };
      }),
    maxTriageChats: Number(env.MAX_TRIAGE_CHATS) || 25,
    maxVoiceNotes: Number(env.MAX_VOICE_NOTES) || 6,
    maxVoiceBytes: 4 * 1024 * 1024,
    triageMaxAgeDays: Number(env.TRIAGE_MAX_AGE_DAYS) || 14,
    watchdogMinutes: Number(env.WATCHDOG_MINUTES) || 15,
    storeMaxChats: Number(env.STORE_MAX_CHATS) || 400,
    storeMsgsPerChat: Number(env.STORE_MSGS_PER_CHAT) || 60,
    baileysLogLevel: env.BAILEYS_LOG_LEVEL || 'silent',
    postOpenWaitMs: 10_000,
    syncIdleMs: 6_000,
    historyIdleMs: 8_000,
    historyMaxWaitMs: 120_000,
    triageHistory: 40,
    birthdayHistory: 30,
    onQr: overrides.onQr || null,
  };
}

// ───────────────────────── Dynamic Geolocation & Geocoding ─────────────────────────

/** Geocode a city/place name into { lat, lon, city, country } using Open-Meteo (free, no API key). */
export async function geocodeCity(query) {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query.trim())}&count=1&language=en&format=json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`Geocoding HTTP ${res.status}`);
  const hit = (await res.json())?.results?.[0];
  if (!hit || typeof hit.latitude !== 'number' || typeof hit.longitude !== 'number') {
    throw new Error(`No location found for "${query}"`);
  }
  return {
    lat: hit.latitude,
    lon: hit.longitude,
    city: hit.name || query.trim(),
    country: hit.country || '',
    source: 'geocoded',
  };
}

/** Detect current approximate location from public IP with 3-provider fallback (free, no API key). */
export async function detectAutoLocation() {
  const providers = [
    {
      name: 'ipwho.is',
      url: 'https://ipwho.is/',
      parse: (d) =>
        d && d.success !== false && typeof d.latitude === 'number' && typeof d.longitude === 'number'
          ? { lat: d.latitude, lon: d.longitude, city: d.city || '', country: d.country || '' }
          : null,
    },
    {
      name: 'geojs.io',
      url: 'https://get.geojs.io/v1/ip/geo.json',
      parse: (d) =>
        d && !Number.isNaN(Number(d.latitude)) && !Number.isNaN(Number(d.longitude))
          ? { lat: Number(d.latitude), lon: Number(d.longitude), city: d.city || '', country: d.country || '' }
          : null,
    },
    {
      name: 'ipapi.co',
      url: 'https://ipapi.co/json/',
      parse: (d) =>
        d && typeof d.latitude === 'number' && typeof d.longitude === 'number'
          ? { lat: d.latitude, lon: d.longitude, city: d.city || '', country: d.country_name || '' }
          : null,
    },
  ];

  for (const p of providers) {
    try {
      const res = await fetch(p.url, {
        headers: { 'User-Agent': 'le-pli/1.0' },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) continue;
      const parsed = p.parse(await res.json());
      if (parsed) return { ...parsed, source: p.name };
    } catch {
      // try next provider
    }
  }
  throw new Error('Could not auto-detect current location from network');
}

/**
 * Resolve weather coordinates:
 *  1. Explicit WEATHER_LAT + WEATHER_LON if provided
 *  2. Auto-detect current location if WEATHER_LOCATION=auto (updates automatically when traveling!)
 *  3. Geocode city name if WEATHER_LOCATION=<City>
 *  4. Fall back to cached lastLocation in state.json
 */
export async function resolveWeatherLocation(config, appState) {
  if (config.explicitCoords) {
    const label = config.weatherLocation && config.weatherLocation.toLowerCase() !== 'auto' ? config.weatherLocation : '';
    return { ...config.explicitCoords, city: label, country: '', source: 'explicit' };
  }

  const locSetting = (config.weatherLocation || 'auto').trim();
  if (locSetting.toLowerCase() === 'auto') {
    try {
      const loc = await detectAutoLocation();
      log(`Location auto-detected (${loc.source}): ${[loc.city, loc.country].filter(Boolean).join(', ') || `${loc.lat.toFixed(2)}, ${loc.lon.toFixed(2)}`}`);
      appState.lastLocation = loc;
      return loc;
    } catch (err) {
      if (appState?.lastLocation?.lat != null && appState?.lastLocation?.lon != null) {
        warn(`Auto-location unavailable (${err.message}); using last cached location (${appState.lastLocation.city || 'cached'}).`);
        return appState.lastLocation;
      }
      throw err;
    }
  }

  // City name pinned in WEATHER_LOCATION (e.g. "Lisbon" or "Brussels, Belgium")
  try {
    const loc = await geocodeCity(locSetting);
    appState.lastLocation = loc;
    return loc;
  } catch (err) {
    if (appState?.lastLocation?.lat != null && appState?.lastLocation?.lon != null) {
      warn(`Geocoding failed (${err.message}); using last cached location.`);
      return appState.lastLocation;
    }
    throw err;
  }
}

// ───────────────────────── State Persistence ─────────────────────────
function loadAppState(statePath) {
  try {
    const d = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      lastMorningRunTs: Number(d.lastMorningRunTs) || 0,
      lastEveningRunTs: Number(d.lastEveningRunTs) || 0,
      botMessageIds: Array.isArray(d.botMessageIds) ? d.botMessageIds.slice(-150) : [],
      lastLocation: d.lastLocation || null,
    };
  } catch {
    return { lastMorningRunTs: 0, lastEveningRunTs: 0, botMessageIds: [], lastLocation: null };
  }
}

function saveAppState(statePath, st) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const out = {
    lastMorningRunTs: st.lastMorningRunTs || 0,
    lastEveningRunTs: st.lastEveningRunTs || 0,
    botMessageIds: (st.botMessageIds || []).slice(-150),
    lastLocation: st.lastLocation || null,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(statePath, JSON.stringify(out, null, 2));
}

// ───────────────────────── Gemini Client ─────────────────────────
const RETRY_DELAYS_MS = [2_000, 4_000];

function isRetryableGeminiError(err) {
  const status = Number(err?.status ?? err?.code);
  if ([429, 500, 502, 503, 504].includes(status)) return true;
  return /429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|high demand|fetch failed|ECONNRESET|ETIMEDOUT|timed out/i.test(
    err?.message || ''
  );
}

async function callGemini(ai, models, contents, genConfig = {}) {
  if (!ai) throw new Error('Gemini not configured');
  let lastErr;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    for (let retry = 0; retry <= RETRY_DELAYS_MS.length; retry++) {
      try {
        const res = await withTimeout(
          ai.models.generateContent({ model, contents, config: genConfig }),
          60_000,
          `Gemini ${model}`
        );
        const text = res.text?.trim();
        if (!text) throw new Error(`Empty response from ${model}`);
        log(`Gemini completed via ${model}.`);
        return text;
      } catch (err) {
        lastErr = err;
        if (/API_KEY_INVALID|API key not valid/i.test(err?.message || '')) throw err;
        const status = err?.status ?? err?.code ?? 'error';
        if (isRetryableGeminiError(err) && retry < RETRY_DELAYS_MS.length) {
          const wait = RETRY_DELAYS_MS[retry];
          warn(`Gemini ${model} returned ${status}; retry ${retry + 1}/${RETRY_DELAYS_MS.length} in ${wait / 1000}s…`);
          await sleep(wait);
          continue;
        }
        if (i + 1 < models.length) {
          warn(`Gemini ${model} failed (${status}) — falling back to ${models[i + 1]}…`);
        }
        break;
      }
    }
  }
  throw lastErr || new Error('All Gemini models in fallback chain failed');
}

async function callGeminiJSON(ai, models, promptText, schema, audioAttachments = []) {
  const cfg = { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.55 };
  if (audioAttachments.length) {
    const parts = [
      ...audioAttachments.flatMap((a) => [
        { text: `[AUDIO ATTACHMENT ${a.tag} — chat="${a.chatName}", sender="${a.sender}", duration=${a.seconds || '?'}s]` },
        { inlineData: { mimeType: a.mimeType, data: a.base64 } },
      ]),
      { text: promptText },
    ];
    try {
      return JSON.parse(await callGemini(ai, models, parts, cfg));
    } catch (err) {
      warn('Multimodal audio call failed, retrying text-only:', err.message);
    }
  }
  return JSON.parse(await callGemini(ai, models, promptText, cfg));
}

// ───────────────────────── 1. Weather (Open-Meteo) ─────────────────────────
const WMO = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'rime fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'dense drizzle', 56: 'freezing drizzle', 57: 'dense freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'heavy freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers',
  82: 'violent showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm',
  96: 'thunderstorm with hail', 99: 'severe thunderstorm with hail',
};

async function fetchWeatherData(config, appState) {
  try {
    const loc = await resolveWeatherLocation(config, appState);
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = (await res.json()).daily;
    const code = d.weather_code?.[0];
    const max = d.temperature_2m_max?.[0];
    const min = d.temperature_2m_min?.[0];
    const rain = d.precipitation_probability_max?.[0] ?? 0;
    const desc = WMO[code] ?? `WMO code ${code}`;
    const cityLabel = loc.city || '';
    const fallbackNote = `${desc[0].toUpperCase() + desc.slice(1)}, ${Math.round(min)}–${Math.round(max)}°C, ${rain}% rain chance.${rain >= 40 ? ' Bring an umbrella ☂️' : ''}`;
    return { ok: true, city: cityLabel, country: loc.country || '', code, desc, max, min, rain, fallbackNote };
  } catch (err) {
    warn('Weather unavailable:', err.message);
    return { ok: false, city: '', country: '', fallbackNote: '_Weather unavailable this morning — take a peek outside before heading out._' };
  }
}

// ───────────────────────── 2. Markets & Finance News ─────────────────────────
const FINANCE_RSS_URLS = [
  { source: 'FT', url: 'https://www.ft.com/rss/home' },
  { source: 'CNBC', url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664' },
  { source: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories' },
];

function decodeXml(s = '') {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function formatQuotePrice(symbol, price) {
  if (symbol.includes('=X')) return price.toFixed(4);
  if (price >= 1000) return Math.round(price).toLocaleString('en-US');
  return price.toFixed(2);
}

async function fetchSingleTicker({ symbol, label }) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const result = (await res.json())?.chart?.result?.[0];
  const price = result?.meta?.regularMarketPrice;
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((x) => typeof x === 'number' && !Number.isNaN(x));
  if (typeof price !== 'number') throw new Error('No market price');
  const prev = closes.length >= 2 ? closes[closes.length - 2] : (result?.meta?.chartPreviousClose ?? price);
  const pct = prev ? ((price - prev) / prev) * 100 : 0;
  const sign = pct >= 0 ? '+' : '';
  return {
    symbol,
    label,
    price,
    changePct: Number(pct.toFixed(2)),
    display: `*${label}* ${formatQuotePrice(symbol, price)} (${sign}${pct.toFixed(2)}%)`,
  };
}

async function fetchFinanceRss({ source, url }) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`${source} HTTP ${res.status}`);
  const xml = await res.text();
  const items = [];
  for (const m of xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)) {
    const block = m[0];
    const title = decodeXml(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    const desc = decodeXml(block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] || '').slice(0, 220);
    if (title && title.length > 12) items.push({ source, title, desc });
    if (items.length >= 8) break;
  }
  return items;
}

async function fetchFinanceData(config) {
  if (!config.enableFinance) return { quotes: [], tickerLine: null, headlines: [] };
  const [quoteResults, rssResults] = await Promise.all([
    Promise.allSettled(config.financeTickers.map(fetchSingleTicker)),
    Promise.allSettled(FINANCE_RSS_URLS.map(fetchFinanceRss)),
  ]);

  const quotes = quoteResults.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const seen = new Set();
  const headlines = [];
  for (const r of rssResults) {
    if (r.status !== 'fulfilled') continue;
    for (const item of r.value) {
      const key = normalize(item.title).slice(0, 50);
      if (!seen.has(key)) {
        seen.add(key);
        headlines.push(item);
      }
    }
  }
  const tickerLine = quotes.length ? quotes.map((q) => q.display).join(' · ') : null;
  log(`Finance loaded: ${quotes.length}/${config.financeTickers.length} tickers, ${headlines.length} headlines.`);
  return { quotes, tickerLine, headlines: headlines.slice(0, 18) };
}

// ───────────────────────── 3. Calendars (Birthdays + Agenda) ─────────────────────────
async function loadCalendars(config) {
  const sources = [];
  if (config.icalUrl && !/your_calendar_id|xxxxxxxx/.test(config.icalUrl)) {
    try {
      const data = await withTimeout(ical.async.fromURL(config.icalUrl), 20_000, 'Google iCal fetch');
      sources.push({ name: 'google', isFacebook: false, data });
      log('Google Calendar loaded.');
    } catch (err) {
      warn('Could not load GOOGLE_ICAL_URL:', err.message);
    }
  }

  if (fs.existsSync(config.fbIcsPath)) {
    try {
      const data = await ical.async.parseFile(config.fbIcsPath);
      sources.push({ name: 'facebook', isFacebook: true, data });
      log('facebook_birthdays.ics loaded.');
    } catch (err) {
      warn('Could not parse facebook_birthdays.ics:', err.message);
    }
  }
  return sources;
}

const summaryText = (s) => (typeof s === 'string' ? s : s?.val ?? '');

function isBirthdayEvent(ev, isFacebook) {
  const norm = normalize(summaryText(ev.summary));
  return isFacebook || BIRTHDAY_KEYWORDS.some((k) => norm.includes(k));
}

function isBirthdayToday(event, isFacebook, today) {
  const start = event.start instanceof Date ? event.start : event.start ? new Date(event.start) : null;
  if (!start || Number.isNaN(start.getTime())) return false;
  const sameMonthDay = start.getMonth() === today.getMonth() && start.getDate() === today.getDate();
  if (event.rrule || isFacebook) {
    if (sameMonthDay) return true;
    if (event.rrule) {
      try {
        const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const dayEnd = new Date(dayStart.getTime() + 86_400_000 - 1);
        return event.rrule.between(dayStart, dayEnd, true).length > 0;
      } catch { /* ignore */ }
    }
    return false;
  }
  return sameMonthDay && start.getFullYear() === today.getFullYear();
}

function extractName(summary) {
  let s = summary
    .replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, '')
    .replace(/\(.*?\)/g, '')
    .trim();
  const patterns = [
    /^(happy\s+)?(birthday|bday|b-day)\s*(of|for|:|-|–)?\s*/i,
    /['’]s\s+(birthday|bday|b-day)\s*$/i,
    /\s*[-–:]?\s*(birthday|bday|b-day)\s*$/i,
    /^(joyeux\s+)?anniv(ersaire)?\.?\s*(de\s+|d['’]\s*|:|-|–)?\s*/i,
    /\s*[-–:]?\s*anniv(ersaire)?\.?\s*$/i,
    /^(bonne\s+)?f[eê]te\s*(de\s+|d['’]\s*|à\s+|:|-|–)?\s*/i,
    /^(feliz\s+)?anivers[aá]rio\s*(de|do|da)?\s*/i,
    /^(feliz\s+)?cumplea[nñ]os\s*(de)?\s*/i,
  ];
  for (const p of patterns) s = s.replace(p, '');
  return s.replace(/\s+/g, ' ').replace(/^[\s:–-]+|[\s:–-]+$/g, '').trim();
}

function expandScheduleEvents(sources, windowDays = 7) {
  const now = new Date();
  const rangeStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
  const rangeEnd = new Date(rangeStart.getTime() + windowDays * 86_400_000 - 1);
  const events = [];

  for (const src of sources) {
    if (src.isFacebook) continue;
    for (const ev of Object.values(src.data || {})) {
      if (ev?.type !== 'VEVENT' || isBirthdayEvent(ev, false)) continue;
      if (String(ev.status || '').toUpperCase() === 'CANCELLED') continue;
      const start = ev.start instanceof Date ? ev.start : ev.start ? new Date(ev.start) : null;
      if (!start || Number.isNaN(start.getTime())) continue;
      const end = ev.end instanceof Date ? ev.end : ev.end ? new Date(ev.end) : start;
      const durationMs = Math.max(0, end.getTime() - start.getTime());
      const allDay = ev.datetype === 'date' || (start.getHours() === 0 && start.getMinutes() === 0 && durationMs >= 86_400_000 && durationMs % 86_400_000 === 0);
      const title = summaryText(ev.summary) || 'Busy';
      const location = summaryText(ev.location);

      const pushOccurrence = (occStart) => {
        const occEnd = new Date(occStart.getTime() + durationMs);
        if (occEnd <= rangeStart || occStart > rangeEnd) return;
        const dateKey = `${occStart.getFullYear()}-${String(occStart.getMonth() + 1).padStart(2, '0')}-${String(occStart.getDate()).padStart(2, '0')}`;
        if (ev.exdate && (ev.exdate[dateKey] || ev.exdate[occStart.toISOString()])) return;
        events.push({ title, location: location || null, start: occStart, end: occEnd, allDay });
      };

      if (ev.rrule) {
        try {
          for (const dt of ev.rrule.between(new Date(rangeStart.getTime() - 86_400_000), rangeEnd, true)) {
            const occ = new Date(dt);
            if (!allDay) occ.setHours(start.getHours(), start.getMinutes(), 0, 0);
            pushOccurrence(occ);
          }
        } catch { /* ignore malformed rrule */ }
      } else {
        pushOccurrence(start);
      }
    }
  }

  events.sort((a, b) => a.start - b.start);
  const todayStart = rangeStart;
  const tomorrowStart = new Date(todayStart.getTime() + 86_400_000);
  const todayEvents = events.filter((e) => e.start < tomorrowStart && e.end > todayStart);

  const fmtTime = (d) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  const fmtDay = (d) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

  const todayLines = todayEvents.map((e) => {
    const when = e.allDay ? 'All day' : `${fmtTime(e.start)}–${fmtTime(e.end)}`;
    return `• \`${when}\` *${e.title}*${e.location ? ` _(${e.location})_` : ''}`;
  });

  const upcomingForAi = events.slice(0, 40).map((e) => ({
    day: fmtDay(e.start),
    time: e.allDay ? 'All day' : `${fmtTime(e.start)}-${fmtTime(e.end)}`,
    title: e.title,
    location: e.location,
  }));

  return { todayLines, upcomingForAi };
}

async function fetchCalendarBundle(config) {
  const today = new Date();
  const sources = await loadCalendars(config);
  const names = new Map();
  for (const src of sources) {
    for (const ev of Object.values(src.data || {})) {
      if (ev?.type !== 'VEVENT' || !isBirthdayEvent(ev, src.isFacebook)) continue;
      if (!isBirthdayToday(ev, src.isFacebook, today)) continue;
      const summary = summaryText(ev.summary);
      const name = extractName(summary) || summary;
      if (name && !names.has(normalize(name))) names.set(normalize(name), name);
    }
  }
  const { todayLines, upcomingForAi } = expandScheduleEvents(sources, 7);
  return { birthdayNames: [...names.values()], todayLines, upcomingForAi };
}

// ───────────────────────── Gemini Schemas & Generation ─────────────────────────
const MESSAGE_ITEM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    chatKey: { type: Type.STRING },
    urgency: { type: Type.STRING, enum: ['HIGH', 'LOW'] },
    summary: { type: Type.STRING },
    draft: { type: Type.STRING, nullable: true },
  },
  required: ['chatKey', 'urgency', 'summary', 'draft'],
  propertyOrdering: ['chatKey', 'urgency', 'summary', 'draft'],
};

const MORNING_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    weatherNote: { type: Type.STRING, nullable: true },
    financeNewsBullets: { type: Type.ARRAY, items: { type: Type.STRING } },
    birthdays: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: { name: { type: Type.STRING }, draftWish: { type: Type.STRING } },
        required: ['name', 'draftWish'],
        propertyOrdering: ['name', 'draftWish'],
      },
    },
    messages: { type: Type.ARRAY, items: MESSAGE_ITEM_SCHEMA },
  },
  required: ['weatherNote', 'financeNewsBullets', 'birthdays', 'messages'],
  propertyOrdering: ['weatherNote', 'financeNewsBullets', 'birthdays', 'messages'],
};

const EVENING_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    reminders: { type: Type.ARRAY, items: { type: Type.STRING } },
    messages: { type: Type.ARRAY, items: MESSAGE_ITEM_SCHEMA },
  },
  required: ['reminders', 'messages'],
  propertyOrdering: ['reminders', 'messages'],
};

function mapTriagedMessages(unreadInputs, aiMessages) {
  const arr = Array.isArray(aiMessages) ? aiMessages : [];
  return unreadInputs.map((u, idx) => {
    const match =
      arr.find((x) => x?.chatKey === u.chatKey) ||
      arr.find((x) => x?.chatKey === u.chatId) ||
      (arr.length === unreadInputs.length ? arr[idx] : null);
    if (!match) {
      return { name: u.name, isGroup: u.isGroup, urgency: 'LOW', summary: u.fallbackSummary, draft: null };
    }
    const rawDraft = match.draft && String(match.draft).trim();
    const urgency = match.urgency === 'HIGH' ? 'HIGH' : 'LOW';
    log(`Triaged: ${u.name} → ${urgency}`);
    return {
      name: u.name,
      isGroup: u.isGroup,
      urgency,
      summary: match.summary && String(match.summary).trim() ? oneLine(match.summary) : u.fallbackSummary,
      draft: rawDraft && rawDraft.toLowerCase() !== 'null' ? oneLine(rawDraft) : null,
    };
  });
}

async function generateMorningContent({ ai, config, weatherData, financeData, calendarBundle, birthdayInputs, unreadInputs, audioAttachments, ctx }) {
  const buildFallback = () => ({
    weather: weatherData.fallbackNote,
    financeBullets: financeData.headlines.slice(0, 3).map((h) => `${h.title} _(${h.source})_`),
    birthdays: birthdayInputs.map((b) => ({ name: b.name, chatName: b.chatName, wish: b.fallbackWish })),
    triage: unreadInputs.map((u) => ({ name: u.name, isGroup: u.isGroup, urgency: 'LOW', summary: u.fallbackSummary, draft: null })),
  });

  if (!ai) return buildFallback();

  const payload = {
    myName: ctx.myName,
    todayDate: new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
    weather: weatherData.ok
      ? {
          city: weatherData.city || null,
          country: weatherData.country || null,
          wmoCode: weatherData.code,
          condition: weatherData.desc,
          tempMinC: weatherData.min,
          tempMaxC: weatherData.max,
          precipProbMaxPct: weatherData.rain,
        }
      : null,
    calendarNext7Days: calendarBundle.upcomingForAi,
    markets: {
      quotes: financeData.quotes.map((q) => ({ label: q.label, price: q.price, changePct: q.changePct })),
      headlines: financeData.headlines,
    },
    birthdaysToday: birthdayInputs.map((b) => ({
      name: b.name,
      matchedContactName: b.chatName,
      recentTranscript: b.transcript || null,
    })),
    unansweredChats: unreadInputs.map((u) => ({
      chatKey: u.chatKey,
      name: u.name,
      chatType: u.isGroup ? 'group_mention' : 'direct',
      unreadCount: u.unreadCount,
      recentTranscript: u.transcript,
    })),
  };

  const prompt = `You prepare my personal Morning Briefing on WhatsApp in ONE structured JSON response.
In all transcripts, "ME" is me (${ctx.myName}). If audio clips are attached (VOICE_1, VOICE_2, …), listen to them carefully.

Tasks:
1. "weatherNote":
   - If "weather" is null, return null.
   - Otherwise write ONE crisp English line (~25 words max): short forecast + temp range + practical outfit/umbrella/outdoor note. 1–2 emojis max, no line breaks.

2. "financeNewsBullets":
   - From "markets.headlines" (and "markets.quotes" context), return 3 ultra-crisp 1-line bullets summarizing the 3 most important macro, central-bank, market-moving, or major corporate finance stories today. Keep each bullet under ~22 words, plain text (no leading "•"). Return [] if headlines is empty.

3. "birthdays":
   - Return one { "name", "draftWish" } for EVERY entry in "birthdaysToday" (keep "name" identical).
   - Match the language, relationship, and MY ("ME") personal texting style in "recentTranscript" (or warm 1-line English wish if null).

4. "messages":
   - You MUST return one { "chatKey", "urgency", "summary", "draft" } for EVERY item in "unansweredChats" (exact same "chatKey": "C1", "C2", …).
   - If a message references an attached voice note (VOICE_N), listen to the audio and summarize what they actually said/asked!
   - Cross-check "calendarNext7Days" whenever someone proposes a time, meeting, call, or plan: mention in "summary" if I'm free or have a calendar conflict, and reflect my real availability naturally in "draft"!
   - "urgency": "HIGH" for questions, plans, invitations, voice notes needing an answer, or time-sensitive requests; "LOW" for memes, reactions, thank-yous, closers, or FYI.
   - "summary": ONE short English sentence summarizing what they said/need (plus any calendar conflict/free note if relevant).
   - "draft": ready-to-copy 1-line reply strictly in MY ("ME") language & texting style with THAT specific person/group (or null if no reply needed).

INPUT DATA (JSON):
${JSON.stringify(payload, null, 2)}`;

  try {
    log(`Calling Gemini [morning] (chats=${unreadInputs.length}, voices=${audioAttachments.length}, headlines=${financeData.headlines.length})…`);
    const res = await callGeminiJSON(ai, config.models, prompt, MORNING_SCHEMA, audioAttachments);

    const rawWeather = res?.weatherNote && String(res.weatherNote).trim();
    const weather = weatherData.ok && rawWeather && rawWeather.toLowerCase() !== 'null' ? oneLine(rawWeather) : weatherData.fallbackNote;

    const financeBullets = Array.isArray(res?.financeNewsBullets) && res.financeNewsBullets.length
      ? res.financeNewsBullets.slice(0, 4).map((b) => oneLine(String(b).replace(/^[•\-*]\s*/, ''))).filter(Boolean)
      : financeData.headlines.slice(0, 3).map((h) => `${h.title} _(${h.source})_`);

    const aiBirthdays = Array.isArray(res?.birthdays) ? res.birthdays : [];
    const birthdays = birthdayInputs.map((b, idx) => {
      const match =
        aiBirthdays.find((x) => x?.name === b.name) ||
        aiBirthdays.find((x) => normalize(x?.name) === normalize(b.name)) ||
        (aiBirthdays.length === birthdayInputs.length ? aiBirthdays[idx] : null);
      const wish = match?.draftWish && String(match.draftWish).trim() ? oneLine(match.draftWish) : b.fallbackWish;
      return { name: b.name, chatName: b.chatName, wish };
    });

    const triage = mapTriagedMessages(unreadInputs, res?.messages);
    return { weather, financeBullets, birthdays, triage };
  } catch (err) {
    warn('All Gemini models failed — using fallback morning briefing:', err.message);
    return buildFallback();
  }
}

async function generateEveningContent({ ai, config, selfNotes, unreadInputs, calendarBundle, audioAttachments, ctx }) {
  const fallbackReminders = selfNotes.map((n) => `${n.text} _(${n.time})_`);
  if (!ai) {
    return {
      reminders: fallbackReminders,
      waitingMessages: unreadInputs.map((u) => ({ name: u.name, isGroup: u.isGroup, urgency: 'HIGH', summary: u.fallbackSummary, draft: null })),
    };
  }

  const payload = {
    myName: ctx.myName,
    nowLocal: new Date().toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }),
    calendarNext7Days: calendarBundle.upcomingForAi,
    selfNotes,
    daytimeUnansweredChats: unreadInputs.map((u) => ({
      chatKey: u.chatKey,
      name: u.name,
      chatType: u.isGroup ? 'group_mention' : 'direct',
      unreadCount: u.unreadCount,
      recentTranscript: u.transcript,
    })),
  };

  const prompt = `You prepare my Evening Catch-Up on WhatsApp in ONE structured JSON response.
In all transcripts, "ME" is me (${ctx.myName}). Listen carefully to any attached audio clips (VOICE_1, VOICE_2, …).

Tasks:
1. "reminders":
   - Turn each entry in "selfNotes" (notes or voice memos I sent to my own "Message Yourself" chat today) into a clean, actionable 1-line reminder in the same language I wrote/spoke it, keeping all URLs, numbers, names, and details intact. Return [] if "selfNotes" is empty.

2. "messages":
   - Return one { "chatKey", "urgency", "summary", "draft" } for EVERY item in "daytimeUnansweredChats" (exact same "chatKey": "C1", "C2", …).
   - Listen to any attached VOICE_N audio clips and summarize what they actually said/asked.
   - Cross-check "calendarNext7Days" whenever they propose plans/calls/times: note in "summary" if I'm free or have a conflict, and reflect my availability in "draft".
   - Be strict with "urgency": mark "HIGH" ONLY if the message genuinely waits for an answer from me (questions, plans, requests, calls, actionable voice notes). Mark "LOW" for casual reactions, thumbs-up, thank-yous, memes, closers ("ok", "merci", "à plus"), or pure FYI.
   - "draft": ready-to-copy 1-line reply strictly in MY ("ME") language & texting style with THAT specific person/group (or null if "LOW").

INPUT DATA (JSON):
${JSON.stringify(payload, null, 2)}`;

  try {
    log(`Calling Gemini [evening] (selfNotes=${selfNotes.length}, daytimeChats=${unreadInputs.length}, voices=${audioAttachments.length})…`);
    const res = await callGeminiJSON(ai, config.models, prompt, EVENING_SCHEMA, audioAttachments);
    const reminders = selfNotes.length
      ? (Array.isArray(res?.reminders) && res.reminders.length
          ? res.reminders.map((r) => oneLine(String(r).replace(/^[•\-*]\s*/, ''))).filter(Boolean)
          : fallbackReminders)
      : [];
    const triaged = mapTriagedMessages(unreadInputs, res?.messages);
    return {
      reminders,
      waitingMessages: triaged.filter((t) => t.urgency === 'HIGH'),
    };
  } catch (err) {
    warn('All Gemini models failed in evening mode — using fallback:', err.message);
    return {
      reminders: fallbackReminders,
      waitingMessages: unreadInputs.map((u) => ({ name: u.name, isGroup: u.isGroup, urgency: 'HIGH', summary: u.fallbackSummary, draft: null })),
    };
  }
}

// ───────────────────────── Formatters ─────────────────────────
function formatMorningBriefing({ weatherCity, weather, todayLines, enableFinance, financeTickerLine, financeBullets, birthdays, triage }) {
  const date = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const high = triage.filter((t) => t.urgency === 'HIGH');
  const low = triage.filter((t) => t.urgency === 'LOW');
  const label = (t) => `*${t.name}*${t.isGroup ? ' _(group, mentioned you)_' : ''}`;
  const L = [];

  L.push(`☀️ *MORNING BRIEFING*`, `_${date}_`, DIVIDER, '');
  L.push(`🌤️ *Weather & Note${weatherCity ? ` (${weatherCity})` : ''}:*`, weather, '', DIVIDER, '');

  L.push(`📅 *Today's Schedule:*`);
  if (!todayLines.length) L.push('_Clear calendar today._');
  else L.push(...todayLines);
  L.push('', DIVIDER, '');

  if (enableFinance) {
    L.push(`📈 *Markets & Finance:*`);
    if (financeTickerLine) L.push(financeTickerLine);
    if (financeBullets.length) {
      for (const b of financeBullets) L.push(`• ${b}`);
    } else if (!financeTickerLine) {
      L.push('_Market feed unavailable this morning._');
    }
    L.push('', DIVIDER, '');
  }

  L.push(`🎂 *Today's Birthdays:*`);
  if (!birthdays.length) L.push('_No birthdays today._');
  for (const b of birthdays) {
    L.push(`• *${b.name}*${b.chatName ? '' : ' _(no chat found)_'}`, `💬 ${b.wish}`, '');
  }
  L.push('', DIVIDER, '');

  L.push(`🔴 *Needs Reply Today:*`);
  if (!high.length) L.push('_Nothing urgent — enjoy your coffee ☕_');
  for (const t of high) {
    L.push(`• ${label(t)}`, `_${t.summary}_`);
    if (t.draft) L.push(`💬 ${t.draft}`);
    L.push('');
  }
  L.push('', DIVIDER, '');

  L.push(`🟡 *Low Priority / FYI:*`);
  if (!low.length) L.push('_All quiet._');
  for (const t of low) {
    L.push(`• ${label(t)} — _${t.summary}_`);
    if (t.draft) L.push(`💬 ${t.draft}`);
  }

  return L.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function formatEveningCatchUp({ reminders, waitingMessages }) {
  const date = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const label = (t) => `*${t.name}*${t.isGroup ? ' _(group, mentioned you)_' : ''}`;
  const L = [`🌆 *EVENING CATCH-UP*`, `_${date}_`, DIVIDER, ''];

  if (reminders.length) {
    L.push(`📌 *Your Reminders:*`);
    for (const r of reminders) L.push(`• ${r}`);
    L.push('');
    if (waitingMessages.length) L.push(DIVIDER, '');
  }

  if (waitingMessages.length) {
    L.push(`🔴 *New Today — Waiting for Your Reply:*`);
    for (const t of waitingMessages) {
      L.push(`• ${label(t)}`, `_${t.summary}_`);
      if (t.draft) L.push(`💬 ${t.draft}`);
      L.push('');
    }
  }

  return L.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ───────────────────────── Session Runner ─────────────────────────
export async function runBriefingSession(config) {
  if (typeof makeWASocket !== 'function' || !useMultiFileAuthState) {
    throw new Error('Could not load @whiskeysockets/baileys. Run "npm install" first.');
  }

  // Guard: skip missed 18:00 tasks if Task Scheduler/launchd fires them the next morning (< 12:00).
  if (!config.pairOnly && config.mode === 'evening' && !config.force && !config.dryRun && new Date().getHours() < 12) {
    log('Skipping missed evening task during morning hours (< 12:00).');
    return { skipped: true };
  }

  const ai = config.geminiKey && !/your_gemini_api_key/i.test(config.geminiKey)
    ? new GoogleGenAI({ apiKey: config.geminiKey })
    : null;
  if (!ai && !config.pairOnly) {
    warn('GEMINI_API_KEY missing – AI summaries/drafts will use plain fallbacks.');
  }

  const store = { chats: {}, contacts: {}, messages: {}, lidMap: {} };
  const sentCache = new Map();
  const liveAudioMsgs = new Map();
  let lastHistoryAt = 0;
  let lastSyncActivityAt = 0;
  let syncedMsgCount = 0;

  const toNum = (v) => Number(v?.toNumber?.() ?? v ?? 0) || 0;
  const normJid = (jid) => {
    if (!jid) return '';
    try { return jidNormalizedUser(jid) || jid; } catch { return jid; }
  };
  const isGroupJid = (jid) => jid.endsWith('@g.us');
  const isIgnoredJid = (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter');
  const ensureChat = (jid) => (store.chats[jid] ||= { id: jid, unreadCount: 0, ts: 0 });

  function addMessage(jid, sm) {
    const record = { ...sm };
    delete record.jid;
    const arr = (store.messages[jid] ||= []);
    const idx = arr.findIndex((x) => x.id === record.id);
    if (idx >= 0) arr[idx] = { ...arr[idx], ...record };
    else {
      arr.push(record);
      if (arr.length > 1 && arr[arr.length - 2].ts > record.ts) arr.sort((a, b) => a.ts - b.ts);
      if (arr.length > config.storeMsgsPerChat * 2) arr.splice(0, arr.length - config.storeMsgsPerChat);
    }
    const chat = ensureChat(jid);
    chat.ts = Math.max(chat.ts || 0, record.ts);
    if (record.pushName && !record.fromMe && !isMaskedName(record.pushName)) {
      const who = isGroupJid(jid) ? record.sender : jid;
      if (who) (store.contacts[who] ||= {}).notify = record.pushName;
    }
  }

  function linkLidPn(a, b) {
    const ja = normJid(a);
    const jb = normJid(b);
    if (!ja || !jb || ja === jb) return;
    const lid = isLidUser(ja) ? ja : isLidUser(jb) ? jb : null;
    const pn = isPnUser(ja) ? ja : isPnUser(jb) ? jb : null;
    if (!lid || !pn || store.lidMap[lid] === pn) return;
    store.lidMap[lid] = pn;
    if (store.contacts[lid]) store.contacts[pn] = { ...store.contacts[lid], ...store.contacts[pn] };
    if (store.chats[lid]) {
      const src = store.chats[lid];
      const dst = ensureChat(pn);
      if (!dst.name && src.name && !isMaskedName(src.name)) dst.name = src.name;
      dst.unreadCount = Math.max(dst.unreadCount || 0, src.unreadCount || 0);
      dst.ts = Math.max(dst.ts || 0, src.ts || 0);
      delete store.chats[lid];
    }
    if (store.messages[lid]?.length) {
      for (const m of store.messages[lid]) addMessage(pn, m);
      delete store.messages[lid];
    }
  }

  const resolveJid = (jid, altJid) => {
    const n = normJid(jid);
    if (altJid) linkLidPn(n, altJid);
    return store.lidMap[n] || n;
  };

  function loadStore() {
    try {
      const data = JSON.parse(fs.readFileSync(config.storePath, 'utf8'));
      store.chats = data.chats || {};
      store.contacts = data.contacts || {};
      store.messages = data.messages || {};
      store.lidMap = data.lidMap || {};
      for (const c of Object.values(store.chats)) if (isMaskedName(c.name)) delete c.name;
      for (const ct of Object.values(store.contacts)) if (isMaskedName(ct.name)) delete ct.name;
      log(`Loaded chat cache: ${Object.keys(store.chats).length} chats.`);
    } catch {
      log('No local chat cache yet — it will populate from WhatsApp sync.');
    }
  }

  function saveStore() {
    const lastTs = (jid) => Math.max(store.chats[jid]?.ts || 0, store.messages[jid]?.at(-1)?.ts || 0);
    const keep = Object.keys(store.chats)
      .sort((a, b) => lastTs(b) - lastTs(a))
      .slice(0, config.storeMaxChats);
    const out = { savedAt: new Date().toISOString(), chats: {}, contacts: store.contacts, messages: {}, lidMap: store.lidMap };
    for (const jid of keep) {
      out.chats[jid] = store.chats[jid];
      if (store.messages[jid]?.length) out.messages[jid] = store.messages[jid].slice(-config.storeMsgsPerChat);
    }
    fs.mkdirSync(path.dirname(config.storePath), { recursive: true });
    const tmp = `${config.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, config.storePath);
    log(`Chat cache saved (${keep.length} chats).`);
  }

  const SKIP_TYPES = new Set([
    'protocolMessage', 'senderKeyDistributionMessage', 'reactionMessage', 'encReactionMessage', 'messageContextInfo',
    'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage', 'callLogMesssage', 'deviceSentMessage',
  ]);
  const MEDIA_LABELS = {
    imageMessage: 'photo', videoMessage: 'video', audioMessage: 'audio', stickerMessage: 'sticker',
    documentMessage: 'document', locationMessage: 'location', liveLocationMessage: 'live location',
    contactMessage: 'contact card', contactsArrayMessage: 'contact cards', pollCreationMessage: 'poll',
    pollCreationMessageV2: 'poll', pollCreationMessageV3: 'poll', eventMessage: 'event',
  };

  function simplify(m) {
    const jid = resolveJid(m?.key?.remoteJid, m?.key?.remoteJidAlt);
    if (isIgnoredJid(jid) || !m.message || !m.key?.id) return null;
    const content = normalizeMessageContent(m.message);
    if (!content) return null;
    const type = getContentType(content) || Object.keys(content)[0];
    if (!type || SKIP_TYPES.has(type)) return null;
    const inner = content[type];

    const text = type === 'conversation' ? content.conversation : inner?.text || inner?.caption || inner?.name || '';
    let label = MEDIA_LABELS[type];
    const isVoice = type === 'audioMessage';
    if (isVoice && inner?.ptt) label = 'voice note';
    if (type === 'videoMessage' && inner?.gifPlayback) label = 'gif';
    if (!text && !label) return null;

    const ts = toNum(m.messageTimestamp);
    const secs = isVoice ? toNum(inner?.seconds) : 0;
    const body = label ? `[${label}${secs ? ` ${secs}s` : ''}]${text ? ' ' + text : ''}` : text;

    if (isVoice && Date.now() / 1000 - ts < 48 * 3600 && toNum(inner?.fileLength) <= config.maxVoiceBytes) {
      liveAudioMsgs.set(m.key.id, m);
    }

    const ctxInfo = typeof inner === 'object' ? inner?.contextInfo : undefined;
    const sender = m.key.participant ? resolveJid(m.key.participant, m.key.participantAlt) : null;
    const rec = {
      jid,
      id: m.key.id,
      fromMe: !!m.key.fromMe,
      sender,
      pushName: m.pushName || null,
      ts,
      text: String(body).slice(0, 1500),
      mentions: (ctxInfo?.mentionedJid || []).map((x) => resolveJid(x)),
      quoted: !!ctxInfo?.quotedMessage,
    };
    if (isVoice) {
      rec.voice = true;
      rec.voiceMime = (inner?.mimetype || 'audio/ogg').split(';')[0].trim();
      if (secs) rec.voiceSecs = secs;
    }
    return rec;
  }

  function upsertChat(c, absolute = true) {
    if (c.lidJid || c.accountLid) linkLidPn(c.lidJid || c.accountLid, c.pnJid || c.id);
    if (c.pnJid) linkLidPn(c.id, c.pnJid);
    const jid = resolveJid(c.id, c.pnJid || c.lidJid);
    if (isIgnoredJid(jid)) return;
    const chat = ensureChat(jid);
    const chatName = [c.name, c.subject, c.displayName].find((x) => x && !isMaskedName(x));
    if (chatName) chat.name = chatName;
    if (c.conversationTimestamp) chat.ts = Math.max(chat.ts || 0, toNum(c.conversationTimestamp));
    if ('archived' in c && c.archived != null) chat.archived = !!c.archived;
    if (typeof c.unreadCount === 'number') {
      if (absolute) chat.unreadCount = Math.max(c.unreadCount, c.unreadCount < 0 ? 1 : 0);
      else if (c.unreadCount > 0) chat.unreadCount = (chat.unreadCount || 0) + c.unreadCount;
      else if (c.unreadCount === 0) chat.unreadCount = 0;
      else chat.unreadCount = Math.max(chat.unreadCount || 0, 1);
    }
  }

  function upsertContact(c) {
    if (c.lid && c.phoneNumber) linkLidPn(c.lid, c.phoneNumber);
    if (c.lid) linkLidPn(c.lid, c.id);
    if (c.phoneNumber) linkLidPn(c.id, c.phoneNumber);
    const jid = resolveJid(c.id, c.phoneNumber || c.lid);
    if (!jid) return;
    const ct = (store.contacts[jid] ||= {});
    if (c.name && !isMaskedName(c.name)) ct.name = c.name;
    if (c.notify && !isMaskedName(c.notify)) ct.notify = c.notify;
    if (c.username) ct.username = c.username;
    if (c.verifiedName && !isMaskedName(c.verifiedName)) ct.verifiedName = c.verifiedName;
  }

  function displayName(jid) {
    const ct = store.contacts[jid];
    const candidates = [ct?.name, store.chats[jid]?.name, ct?.notify, ct?.verifiedName, ct?.username];
    const named = candidates.find((x) => x && !isMaskedName(x));
    if (named) return named;
    return isPnUser(jid) ? `+${jid.split('@')[0]}` : jid.split('@')[0];
  }

  function senderName(msg, chat) {
    if (msg.fromMe) return 'ME';
    if (!chat.isGroup) return chat.name || 'THEM';
    const ct = msg.sender ? store.contacts[msg.sender] : null;
    const candidate = [ct?.name, msg.pushName, ct?.notify].find((x) => x && !isMaskedName(x));
    if (candidate) return candidate;
    return msg.sender && isPnUser(msg.sender) ? `+${msg.sender.split('@')[0]}` : 'Someone';
  }

  function renderTranscript(msgs, chat, voiceTagByMsgId = new Map()) {
    return msgs
      .map((m) => {
        if (!m.text) return null;
        const ts = new Date(m.ts * 1000).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
        const vTag = voiceTagByMsgId.get(m.id);
        const tagSuffix = vTag ? ` (AUDIO ATTACHED AS ${vTag} — listen & summarize)` : '';
        return `[${ts}] ${senderName(m, chat)}${m.quoted ? ' (reply)' : ''}: ${m.text}${tagSuffix}`;
      })
      .filter(Boolean)
      .join('\n');
  }

  async function resolveVoiceBuffer(msgId, sock) {
    const safeId = String(msgId).replace(/[^a-zA-Z0-9_-]/g, '');
    const diskPath = path.join(config.voiceCacheDir, `${safeId}.bin`);
    if (fs.existsSync(diskPath)) {
      try { return fs.readFileSync(diskPath); } catch { /* ignore */ }
    }
    const raw = liveAudioMsgs.get(msgId);
    if (!raw) return null;
    try {
      const buf = await withTimeout(
        downloadMediaMessage(raw, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }),
        12_000,
        `voice download ${msgId}`
      );
      if (buf?.length && buf.length <= config.maxVoiceBytes) {
        try {
          fs.mkdirSync(config.voiceCacheDir, { recursive: true });
          fs.writeFileSync(diskPath, buf);
        } catch { /* non-fatal */ }
        return buf;
      }
    } catch (err) {
      warn(`Could not download voice note ${msgId}:`, err.message);
    }
    return null;
  }

  function pruneVoiceCache() {
    try {
      if (!fs.existsSync(config.voiceCacheDir)) return;
      const cutoff = Date.now() - 48 * 3_600_000;
      for (const f of fs.readdirSync(config.voiceCacheDir)) {
        const p = path.join(config.voiceCacheDir, f);
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      }
    } catch { /* non-fatal */ }
  }

  function findChatForName(name, chats) {
    const target = normalize(name);
    const tokens = target.split(' ').filter((t) => t.length > 1);
    if (!tokens.length) return null;
    const individuals = chats.filter((c) => !c.isGroup && c.name && !c.name.startsWith('+'));
    const exact = individuals.find((c) => normalize(c.name) === target);
    if (exact) return exact;
    const allTokens = individuals.filter((c) => {
      const words = normalize(c.name).split(' ');
      return tokens.every((t) => words.includes(t));
    });
    if (allTokens.length) return allTokens.sort((a, b) => b.messages.length - a.messages.length)[0];
    const first = individuals.filter((c) => normalize(c.name).split(' ')[0] === tokens[0]);
    return first.length === 1 ? first[0] : null;
  }

  async function prepareUnreadChats(chats, ctx, sock, minMessageTs = null) {
    const mentionsMe = (msg) =>
      (msg.mentions || []).some((id) => ctx.myIds.has(id)) ||
      ctx.myUsers.some((u) => (msg.text || '').includes(`@${u}`));

    const minTs = minMessageTs ?? (Date.now() / 1000 - config.triageMaxAgeDays * 86_400);
    const candidates = chats
      .filter((c) => c.unreadCount > 0 && c.last && !c.last.fromMe && c.last.ts >= minTs)
      .filter((c) => {
        const incomingUnread = c.messages.filter((m) => !m.fromMe).slice(-c.unreadCount);
        if (minMessageTs != null && !incomingUnread.some((m) => m.ts > minMessageTs)) return false;
        if (c.isGroup && !incomingUnread.some((m) => mentionsMe(m))) return false;
        return true;
      })
      .sort((a, b) => b.ts - a.ts)
      .slice(0, config.maxTriageChats);

    log(`${candidates.length} unanswered chat(s) selected (${config.mode} mode).`);

    const audioAttachments = [];
    const voiceTagByMsgId = new Map();
    const voiceCandidates = [];
    for (const chat of candidates) {
      const unreadMsgs = chat.messages.filter((m) => !m.fromMe).slice(-chat.unreadCount);
      for (const m of unreadMsgs) {
        if (m.voice && (minMessageTs == null || m.ts > minMessageTs)) voiceCandidates.push({ chat, msg: m });
      }
    }
    voiceCandidates.sort((a, b) => b.msg.ts - a.msg.ts);

    for (const { chat, msg } of voiceCandidates.slice(0, config.maxVoiceNotes)) {
      const buf = await resolveVoiceBuffer(msg.id, sock);
      if (!buf) continue;
      const tag = `VOICE_${audioAttachments.length + 1}`;
      voiceTagByMsgId.set(msg.id, tag);
      audioAttachments.push({
        tag,
        msgId: msg.id,
        chatName: chat.name,
        sender: senderName(msg, chat),
        seconds: msg.voiceSecs || null,
        mimeType: msg.voiceMime || 'audio/ogg',
        base64: buf.toString('base64'),
      });
    }
    if (audioAttachments.length) log(`Attached ${audioAttachments.length} unread voice note(s) for Gemini audio analysis.`);

    const unreadInputs = candidates
      .map((chat, idx) => {
        const transcript = renderTranscript(chat.messages.slice(-config.triageHistory), chat, voiceTagByMsgId);
        const snippet = oneLine(chat.last?.text || '').slice(0, 110);
        return {
          chatKey: `C${idx + 1}`,
          chatId: chat.jid,
          name: chat.name,
          isGroup: chat.isGroup,
          unreadCount: chat.unreadCount,
          transcript,
          fallbackSummary: snippet ? `Latest: "${snippet}"` : `${chat.unreadCount} unread message(s).`,
        };
      })
      .filter((u) => u.transcript);

    return { unreadInputs, audioAttachments };
  }

  async function collectSelfReminders(ctx, appState, sock, existingAudio) {
    const now = new Date();
    const startOfTodayTs = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).getTime() / 1000);
    const sinceTs = appState.lastEveningRunTs || startOfTodayTs;
    const botIds = new Set(appState.botMessageIds || []);

    const seenIds = new Set();
    const rawNotes = [];
    for (const selfId of ctx.myIds) {
      for (const m of store.messages[selfId] || []) {
        if (seenIds.has(m.id)) continue;
        seenIds.add(m.id);
        if (m.ts <= sinceTs) continue;
        if (botIds.has(m.id) || isBotBriefingText(m.text)) continue;
        if (m.text === '[sticker]') continue;
        rawNotes.push(m);
      }
    }
    rawNotes.sort((a, b) => a.ts - b.ts);

    const notes = [];
    for (const m of rawNotes) {
      let voiceTag = null;
      if (m.voice && existingAudio.length < config.maxVoiceNotes) {
        const buf = await resolveVoiceBuffer(m.id, sock);
        if (buf) {
          voiceTag = `VOICE_${existingAudio.length + 1}`;
          existingAudio.push({
            tag: voiceTag,
            msgId: m.id,
            chatName: 'Message Yourself (Self-Reminder)',
            sender: 'ME',
            seconds: m.voiceSecs || null,
            mimeType: m.voiceMime || 'audio/ogg',
            base64: buf.toString('base64'),
          });
        }
      }
      const ts = new Date(m.ts * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
      notes.push({ time: ts, text: m.text, voiceTag });
    }
    log(`Self-reminders found since last evening check: ${notes.length}.`);
    return notes;
  }

  async function deliverMessage(sock, myJid, text, appState, logFileName) {
    try {
      fs.mkdirSync(config.logsDir, { recursive: true });
      fs.writeFileSync(path.join(config.logsDir, logFileName), text, 'utf8');
    } catch { /* non-fatal */ }

    if (config.dryRun) {
      console.log(`\n──── DRY RUN [${config.mode.toUpperCase()}] (not sent) ────\n${text}\n────────────────────────────────────────\n`);
      return;
    }

    // SAFETY INVARIANT: The ONLY outgoing message ever sent — strictly to our own JID.
    const sent = await sock.sendMessage(myJid, { text });
    if (sent?.key?.id) {
      sentCache.set(sent.key.id, sent.message);
      appState.botMessageIds.push(sent.key.id);
    }
    log(`✅ ${config.mode === 'evening' ? 'Evening Catch-Up' : 'Morning Briefing'} sent to yourself (${myJid}).`);
  }

  async function runPipeline(sock, authState) {
    const runStartTs = Math.floor(Date.now() / 1000);
    const myJid = normJid(sock.user.id);
    const myLid = normJid(sock.user?.lid || authState.creds?.me?.lid || '');
    if (myLid && myJid) linkLidPn(myLid, myJid);

    if (config.pairOnly) {
      const userName = sock.user?.name || authState.creds?.me?.name || myJid;
      log(`✅ WhatsApp linked successfully as ${userName} (${myJid}).`);
      return { paired: true, myJid, userName };
    }

    const ctx = {
      myJid,
      myIds: new Set([myJid, myLid].filter(Boolean)),
      myUsers: [myJid, myLid].filter(Boolean).map((j) => j.split('@')[0]),
      myName: sock.user?.name || authState.creds?.me?.name || 'me',
    };

    const appState = loadAppState(config.statePath);

    try {
      const groups = await withTimeout(sock.groupFetchAllParticipating(), 15_000, 'groupFetchAllParticipating');
      Object.values(groups || {}).forEach((g) => upsertChat({ id: g.id, subject: g.subject }));
    } catch (err) {
      warn('Could not refresh group names:', err.message);
    }

    const chats = Object.values(store.chats)
      .filter((c) => !isIgnoredJid(c.id) && !ctx.myIds.has(c.id))
      .map((c) => {
        const messages = (store.messages[c.id] || []).slice().sort((a, b) => a.ts - b.ts);
        const last = messages.at(-1);
        return {
          jid: c.id,
          name: displayName(c.id),
          isGroup: isGroupJid(c.id),
          unreadCount: c.unreadCount || 0,
          messages,
          last,
          ts: Math.max(c.ts || 0, last?.ts || 0),
        };
      });

    log(`${chats.length} chats in local cache (mode=${config.mode}).`);

    if (config.mode === 'morning') {
      const [weatherData, financeData, calendarBundle] = await Promise.all([
        fetchWeatherData(config, appState),
        fetchFinanceData(config).catch((err) => {
          warn('Finance fetch failed:', err.message);
          return { quotes: [], tickerLine: null, headlines: [] };
        }),
        fetchCalendarBundle(config).catch((err) => {
          warn('Calendar check failed:', err.message);
          return { birthdayNames: [], todayLines: [], upcomingForAi: [] };
        }),
      ]);

      log(`Birthdays today: ${calendarBundle.birthdayNames.length ? calendarBundle.birthdayNames.join(', ') : 'none'}`);
      const birthdayInputs = calendarBundle.birthdayNames.map((name) => {
        const chat = findChatForName(name, chats);
        return {
          name,
          chatName: chat?.name ?? null,
          transcript: chat ? renderTranscript(chat.messages.slice(-config.birthdayHistory), chat) : '',
          fallbackWish: `Happy birthday ${name.split(' ')[0]}! 🎉 Hope you have an amazing day!`,
        };
      });

      const { unreadInputs, audioAttachments } = await prepareUnreadChats(chats, ctx, sock, null);
      const { weather, financeBullets, birthdays, triage } = await generateMorningContent({
        ai,
        config,
        weatherData,
        financeData,
        calendarBundle,
        birthdayInputs,
        unreadInputs,
        audioAttachments,
        ctx,
      });

      const briefing = formatMorningBriefing({
        weatherCity: weatherData.city,
        weather,
        todayLines: calendarBundle.todayLines,
        enableFinance: config.enableFinance,
        financeTickerLine: financeData.tickerLine,
        financeBullets,
        birthdays,
        triage,
      });

      await deliverMessage(sock, myJid, briefing, appState, 'last_briefing.txt');
      if (!config.dryRun) {
        appState.lastMorningRunTs = runStartTs;
        saveAppState(config.statePath, appState);
      } else if (appState.lastLocation) {
        // Persist cached location even on dry runs without advancing briefing timestamps
        saveAppState(config.statePath, appState);
      }
      pruneVoiceCache();
      return { sent: !config.dryRun, text: briefing };
    }

    // EVENING MODE
    const now = new Date();
    const today7amTs = Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 7, 0, 0).getTime() / 1000);
    let sinceMorningTs = Math.max(appState.lastMorningRunTs || 0, appState.lastEveningRunTs || 0);
    if (!sinceMorningTs) {
      const latestBotMorning = (store.messages[myJid] || [])
        .filter((m) => String(m.text || '').startsWith('☀️ *MORNING BRIEFING*'))
        .at(-1)?.ts;
      sinceMorningTs = latestBotMorning || today7amTs;
    }

    const [{ unreadInputs, audioAttachments }, calendarBundle] = await Promise.all([
      prepareUnreadChats(chats, ctx, sock, sinceMorningTs),
      fetchCalendarBundle(config).catch((err) => {
        warn('Calendar check failed:', err.message);
        return { birthdayNames: [], todayLines: [], upcomingForAi: [] };
      }),
    ]);

    const selfNotes = await collectSelfReminders(ctx, appState, sock, audioAttachments);

    if (!selfNotes.length && !unreadInputs.length) {
      log('✅ Evening Catch-Up is empty (0 self-reminders, 0 new daytime unanswered chats) — nothing sent.');
      if (!config.dryRun) {
        appState.lastEveningRunTs = runStartTs;
        saveAppState(config.statePath, appState);
      }
      pruneVoiceCache();
      return { sent: false, empty: true };
    }

    const { reminders, waitingMessages } = await generateEveningContent({
      ai,
      config,
      selfNotes,
      unreadInputs,
      calendarBundle,
      audioAttachments,
      ctx,
    });

    if (!reminders.length && !waitingMessages.length) {
      log('✅ Evening Catch-Up has no reminders and no HIGH-urgency daytime messages — staying silent.');
      if (!config.dryRun) {
        appState.lastEveningRunTs = runStartTs;
        saveAppState(config.statePath, appState);
      }
      pruneVoiceCache();
      return { sent: false, empty: true };
    }

    const catchUp = formatEveningCatchUp({ reminders, waitingMessages });
    await deliverMessage(sock, myJid, catchUp, appState, 'last_evening.txt');
    if (!config.dryRun) {
      appState.lastEveningRunTs = runStartTs;
      saveAppState(config.statePath, appState);
    }
    pruneVoiceCache();
    return { sent: !config.dryRun, text: catchUp };
  }

  let waVersion = DEFAULT_CONNECTION_CONFIG.version;
  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const live = await withTimeout(fetchLatestWaWebVersion(), 5_000, 'fetchLatestWaWebVersion');
      if (Array.isArray(live?.version) && live.version.length === 3) waVersion = live.version;
    } catch { /* fallback */ }
  }

  loadStore();
  log(`Starting WhatsApp (Baileys) — mode: ${config.pairOnly ? 'pair' : config.mode}…`);

  return new Promise((resolve, reject) => {
    let currentSock = null;
    let sockOpen = false;
    let shuttingDown = false;
    let pipelineStarted = false;
    let pipelineTimer = null;
    let reconnectAttempts = 0;

    const watchdog = setTimeout(() => {
      finish(new Error(`Watchdog exceeded ${config.watchdogMinutes} min`));
    }, config.watchdogMinutes * 60_000);

    async function finish(err, result) {
      if (shuttingDown) return;
      shuttingDown = true;
      clearTimeout(watchdog);
      clearTimeout(pipelineTimer);
      try { saveStore(); } catch (e) { warn('Could not save chat cache:', e.message); }
      try {
        currentSock?.ev?.removeAllListeners?.();
        currentSock?.end(undefined);
      } catch { /* ignore */ }
      // Let libuv finish closing WebSocket/TLS async handles cleanly on Windows
      await sleep(600);
      if (err) reject(err);
      else resolve(result);
    }

    function registerEvents(sock) {
      sock.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [], lidPnMappings = [], syncType }) => {
        const now = Date.now();
        lastHistoryAt = now;
        lastSyncActivityAt = now;
        lidPnMappings.forEach((m) => linkLidPn(m.lid, m.pn));
        contacts.forEach(upsertContact);
        chats.forEach((c) => upsertChat(c, true));
        let n = 0;
        for (const m of messages) {
          const sm = simplify(m);
          if (sm) { addMessage(sm.jid, sm); n++; }
        }
        syncedMsgCount += n;
        log(`History sync${syncType != null ? ` (type ${syncType})` : ''}: ${chats.length} chats, ${n} messages.`);
      });

      sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
        lastSyncActivityAt = Date.now();
        linkLidPn(lid, pn);
      });

      sock.ev.on('messages.upsert', ({ messages = [] }) => {
        lastSyncActivityAt = Date.now();
        for (const m of messages) {
          const sm = simplify(m);
          if (!sm) continue;
          syncedMsgCount++;
          addMessage(sm.jid, sm);
          if (sm.fromMe) ensureChat(sm.jid).unreadCount = 0;
        }
      });

      sock.ev.on('chats.upsert', (cs) => {
        if (cs.length) lastSyncActivityAt = Date.now();
        cs.forEach((c) => upsertChat(c, true));
      });
      sock.ev.on('chats.update', (us) => {
        if (us.length) lastSyncActivityAt = Date.now();
        us.forEach((u) => upsertChat(u, false));
      });
      sock.ev.on('chats.delete', (ids) => ids.forEach((id) => {
        const jid = resolveJid(id);
        delete store.chats[jid];
        delete store.messages[jid];
      }));
      sock.ev.on('contacts.upsert', (cs) => cs.forEach(upsertContact));
      sock.ev.on('contacts.update', (cs) => cs.forEach(upsertContact));
      sock.ev.on('groups.upsert', (gs) => gs.forEach((g) => upsertChat({ id: g.id, subject: g.subject })));
      sock.ev.on('groups.update', (gs) => gs.forEach((g) => g.subject && upsertChat({ id: g.id, subject: g.subject })));
    }

    function schedulePipeline(sock, authState) {
      if (pipelineStarted) return;
      clearTimeout(pipelineTimer);
      const openedAt = Date.now();
      log(`Connected [${config.pairOnly ? 'pair' : config.mode}]. Waiting ${config.postOpenWaitMs / 1000}s+ for messages/history to sync…`);
      pipelineTimer = setTimeout(async () => {
        if (pipelineStarted || sock !== currentSock || !sockOpen) return;
        while (
          (Date.now() - lastHistoryAt < config.historyIdleMs ||
            Date.now() - lastSyncActivityAt < config.syncIdleMs) &&
          Date.now() - openedAt < config.historyMaxWaitMs
        ) {
          if (shuttingDown || sock !== currentSock || !sockOpen) return;
          await sleep(1000);
        }
        if (pipelineStarted || sock !== currentSock || !sockOpen) return;
        pipelineStarted = true;
        log(`Sync settled after ${((Date.now() - openedAt) / 1000).toFixed(1)}s (${syncedMsgCount} message(s) received).`);
        try {
          saveStore();
          const res = await runPipeline(sock, authState);
          log('Waiting 3 s before closing…');
          await sleep(3000);
          await finish(null, res);
        } catch (err) {
          await finish(err);
        }
      }, config.postOpenWaitMs);
    }

    async function startSock() {
      const authState = await useMultiFileAuthState(config.authDir);
      const { state, saveCreds } = authState;
      log(`Using WhatsApp Web version ${waVersion.join('.')}`);

      const sock = makeWASocket({
        version: waVersion,
        auth: state,
        logger: pino({ level: config.baileysLogLevel }),
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: true,
        generateHighQualityLinkPreview: false,
        getMessage: async (key) => sentCache.get(key.id),
      });
      currentSock = sock;

      sock.ev.on('creds.update', saveCreds);
      registerEvents(sock);

      sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          if (typeof config.onQr === 'function') config.onQr(qr);
          else {
            console.log('\n📱 Scan this QR code with WhatsApp → Settings → Linked devices → Link a device:\n');
            qrcode.generate(qr, { small: true });
          }
        }

        if (connection === 'open') {
          sockOpen = true;
          reconnectAttempts = 0;
          schedulePipeline(sock, { creds: state.creds });
        }

        if (connection === 'close') {
          if (sock === currentSock) sockOpen = false;
          if (shuttingDown || sock !== currentSock) return;
          const err = lastDisconnect?.error;
          const code = isBoom(err) ? err.output.statusCode : err?.output?.statusCode;

          if (code === DisconnectReason.restartRequired) {
            log('Restart required after pairing — reconnecting…');
            startSock().catch((e) => finish(e));
            return;
          }
          if (code === DisconnectReason.loggedOut) {
            finish(new Error('Logged out from WhatsApp. Delete "auth_info_baileys" and run "npm run setup" or "npm run pair" to re-link.'));
            return;
          }
          if (code === DisconnectReason.connectionReplaced) {
            finish(new Error('Connection replaced by another session using the same credentials.'));
            return;
          }
          if (++reconnectAttempts > 5) {
            finish(new Error(`Connection closed (code ${code}) — giving up after 5 attempts.`));
            return;
          }
          const wait = 2000 * reconnectAttempts;
          warn(`Connection closed (code ${code ?? 'unknown'}: ${err?.message ?? ''}). Reconnecting in ${wait / 1000}s…`);
          setTimeout(() => startSock().catch((e) => finish(e)), wait);
        }
      });
    }

    startSock().catch((e) => finish(e));
  });
}
