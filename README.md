<p align="center">
  <img width="250" alt="1" src="https://github.com/user-attachments/assets/82a6432e-26c2-4207-ac03-01db541b9f91" />
  <img width="250" alt="2" src="https://github.com/user-attachments/assets/4a2c57f8-63cb-4568-9231-f0d25727de15" />
  <img width="250" alt="3" src="https://github.com/user-attachments/assets/d9923950-b47c-439f-b8df-a15e72091b88" />
</p>

# ☀️🌆 Le Pli — Private Local-First Morning Dispatch & Evening Catch-Up

> 💻 **Prefer a 1-click Mac & Windows Menu-Bar App (no terminal)?** Meet **Le Pli Desktop** — featuring **🎩 Archie** (British butler), **⚡ Emma** (direct & motivational), and **📋 Arthur** (keep it simple) personas, 5 languages, visual settings, and an on-screen QR scanner — [**download the free Early-Bird app →**](https://jeandebiolley.vercel.app/le-pli#download)

**Le Pli** (*French for “the private dispatch” / “prendre le pli”*) is a 100% local Node.js assistant powered by [Baileys](https://github.com/WhiskeySockets/Baileys) + [Gemini](https://ai.google.dev/) that runs quietly on your own laptop twice a day and sends your personal briefing **strictly to your own WhatsApp ("Message Yourself")**:

### ☀️ Morning Dispatch (`07:00`, customizable)
- 🌍 **Travel-Aware Weather & Outfit Note** — Automatically detects whichever city you wake up in (`WEATHER_LOCATION=auto`) and writes a crisp forecast + umbrella/outfit tip via Open-Meteo
- 📅 **Today's Schedule** — Your Google Calendar agenda with times & locations
- 📈 **Markets & Finance** — Live moves (`S&P 500`, `Nasdaq`, `Euro Stoxx 50`, `EUR/USD`, `Gold`, `BTC` — fully customizable) + 3 sharp macro/finance news bullets from FT, CNBC & MarketWatch
- 🎂 **Today's Birthdays** — Reads birthdays from Google Calendar + optional `data/facebook_birthdays.ics`, and writes a ready-to-send wish matching your language & texting style with that friend
- 🔴 / 🟡 **Unread Chat & Voice-Note Triage + Calendar-Aware Drafts** — Listens to **unread voice notes** in memory, summarizes unread DMs & group mentions, checks your next 7 days of Google Calendar for conflicts/free slots, and drafts 1-line replies in your exact tone & language

### 🌆 Evening Catch-Up (`18:00`, customizable)
- 📌 **"Message Yourself" Reminders** — Anytime during the day, drop a quick text, link, or voice memo into your own **Message Yourself** chat; at 6:00 PM Le Pli turns them into a clean reminder checklist
- 🔴 **New Today — Waiting for Your Reply** — Surfaces **only** daytime messages received since the morning dispatch that genuinely need an answer (`HIGH` urgency), with calendar-aware drafts
- 🤫 **Silent when empty** — If you have 0 self-reminders and 0 daytime messages waiting for an answer, nothing is sent

---

## 🔒 Privacy & Safety Guarantees

- **100% Local-First:** Your session credentials, chat cache, and voice notes never leave your computer (only the trimmed prompt for your unread triage goes to your own Gemini API key).
- **Zero Accidental Messages:** The **only** `sendMessage()` call in [`src/engine.js`](./src/engine.js) targets your own normalized JID (`sock.user.id`). It can never message another contact or group.
- **Zero Blue Ticks / Zero "Online" Status:** `readMessages()` and played receipts are never called, and `markOnlineOnConnect` is set to `false` — your chats and voice notes stay unread on your phone until you open them yourself.

---

## 🚀 2-Minute Quickstart (Windows, macOS & Linux)

**Prerequisites:** [Node.js 20+](https://nodejs.org/) and a free [Google Gemini API key](https://aistudio.google.com/apikey) (2 calls/day fit easily inside the free tier).

```bash
git clone https://github.com/jean2biolley/le-pli.git
cd le-pli
npm install
npm run setup
```

The interactive `npm run setup` wizard will:
1. Save your Gemini API key, travel-aware weather preference (`auto` or pinned city), optional Google Calendar iCal link, and preferred briefing hours to `.env`.
2. Display a QR code right in your terminal (`WhatsApp → Settings → Linked devices → Link a device`).
3. Automatically register your daily background schedule:
   - **Windows:** Task Scheduler (`WakeToRun` + instant lid-open wake trigger + sleep-prevention lock)
   - **macOS:** `LaunchAgents` + `caffeinate`
   - **Linux:** `crontab`
4. Let you preview a dry-run dispatch immediately.

---

## 🛠️ Manual Commands

```bash
npm run dry-run       # Preview Morning Dispatch in terminal (nothing sent)
npm run dry-evening   # Preview Evening Catch-Up in terminal (nothing sent)
npm start             # Send Morning Dispatch now
npm run evening       # Run Evening Catch-Up now (sends only if non-empty)
npm run pair          # Link / re-link QR code without sending
npm run setup         # Re-run interactive configuration wizard anytime
npm run unschedule    # Remove automatic daily background tasks
```

---

## 🎂 Optional: Importing Extra Birthdays (`.ics`)

If you export a birthday calendar `.ics` file (from Facebook, Contacts, etc.), drop it at:

```text
data/facebook_birthdays.ics
```

It will automatically be merged with your Google Calendar birthdays every morning (all `data/*.ics` files are git-ignored so personal data stays local).

---

## ⚙️ Configuration (`.env`)

| Variable | Default | Description |
|---|---|---|
| `GEMINI_API_KEY` | *(required)* | Free key from [Google AI Studio](https://aistudio.google.com/apikey) |
| `WEATHER_LOCATION` | `auto` | `auto` (detects current city dynamically when you travel) or a city name like `Lisbon` / `Brussels` |
| `GOOGLE_ICAL_URL` | *(empty)* | Google Calendar *Secret address in iCal format* |
| `ENABLE_FINANCE` | `true` | Toggle the Markets & Finance section (`true` / `false`) |
| `FINANCE_TICKERS` | `^GSPC:S&P 500,...` | Comma-separated Yahoo Finance `SYMBOL:Label` pairs |
| `MORNING_TIME` | `07:00` | Daily Morning Dispatch time (`HH:MM`, used by `npm run setup`) |
| `EVENING_TIME` | `18:00` | Daily Evening Catch-Up time (`HH:MM`, used by `npm run setup`) |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Primary Gemini model (auto-falls back across Flash / Flash-Lite) |
| `DRY_RUN` | `false` | `true` prints dispatches to console instead of sending |
| `MAX_TRIAGE_CHATS` | `25` | Max unread chats analyzed per run |
| `MAX_VOICE_NOTES` | `6` | Max unread voice notes attached as audio per run |
| `TRIAGE_MAX_AGE_DAYS` | `14` | Ignore unread chats older than this (morning mode) |

---

## ⚠️ Disclaimer

**Le Pli** is an independent open-source project and is not affiliated with, endorsed by, sponsored by, or officially connected with WhatsApp LLC or Meta Platforms, Inc. "WhatsApp" is a registered trademark of WhatsApp LLC, used here solely to describe compatibility as a personal companion client via [Baileys](https://github.com/WhiskeySockets/Baileys).

## 📄 License

[MIT](./LICENSE)
