# Stone Home Solutions — AI Voice Scheduling Agent

An AI-powered voice agent that handles inbound and outbound phone calls, converses naturally with leads, and books in-home stone countertop consultations — all without human involvement. Collected appointment data is automatically saved to Google Sheets.

---

## What It Does

The system runs a real-time AI voice bot that:

1. **Takes or places phone calls** via Twilio
2. **Converses with leads** using xAI Grok's real-time voice API (speech-to-speech)
3. **Schedules appointments** by validating requested times against operating hours and a 60-minute same-day buffer
4. **Extracts structured data** (name, address, appointment date/time) from the conversation
5. **Saves results to Google Sheets** — completed bookings go to one tab, incomplete/dropped calls to another
6. **Records calls** via Twilio and attaches recording links to each Sheet row
7. **Handles silence** by warning and gracefully ending idle calls

A browser-based web UI is also included for testing the voice agent without a phone call.

---

## Architecture

```
Browser / Phone Call
       │
       ▼
  Express Server  (backend/server.js)
       │
       ├── WebSocket ──► xAI Grok Realtime API   (voice AI brain)
       │                  grokClient.js
       │
       ├── WebSocket ──► ElevenLabs TTS           (optional high-quality TTS)
       │                  elevenLabsClient.js
       │
       ├── Twilio ──────► Phone call media stream  (inbound/outbound PSTN)
       │                  twilioHandler.js
       │
       ├── Redis ───────► Session storage
       │                  sessionManager.js
       │
       └── Google Sheets ► CRM / appointment log
                           sheetsClient.js
```

### Key Backend Files

| File | Role |
|------|------|
| `server.js` | Express + WebSocket server, routes, session orchestration |
| `config.js` | Centralised config, AI system prompt, scheduling logic |
| `grokClient.js` | WebSocket client for xAI Grok Realtime API |
| `elevenLabsClient.js` | ElevenLabs TTS WebSocket client |
| `twilioHandler.js` | Twilio call handling, TwiML, media streaming |
| `sessionManager.js` | Redis-backed session state |
| `sheetsClient.js` | Google Sheets read/write (appointments, incomplete calls) |
| `timeUtils.js` | CST-aware time helpers, scheduling validation |
| `aiExtractor.js` | Fallback structured data extraction from transcripts |

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js |
| Web Framework | Express 4 |
| Real-time voice AI | xAI Grok (`grok-2-public`) via WebSocket |
| TTS (optional) | ElevenLabs (`eleven_flash_v2_5`) |
| Phone calls | Twilio (Media Streams) |
| Session storage | Redis |
| CRM / data store | Google Sheets v4 API |
| Tunneling (dev) | ngrok |

---

## Scheduling Rules

The agent enforces these rules when booking appointments:

- **Operating hours:** Mon–Fri 10 AM–7 PM, Sat 9 AM–2 PM, Sun 9–10 AM (CST)
- **60-minute buffer:** Same-day bookings must be at least 60 minutes from the current time
- **Future days:** No buffer required — any time within operating hours is valid
- **"Next [day]" handling:** Never treated as the current day
- **Ambiguous day names:** If the requested time has already passed today, treated as next week

---

## Prerequisites

- Node.js 18+
- A Redis instance
- A Twilio account with a phone number
- An xAI API key (Grok Realtime access)
- An ElevenLabs API key
- A Google Cloud service account with Sheets API access
- ngrok (for local development with Twilio webhooks)

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment variables

Copy the example below into a `.env` file at the project root and fill in your credentials:

```env
# xAI / Grok
XAI_API_KEY=

# Twilio
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_PHONE_NUMBER=
PUBLIC_URL=https://your-ngrok-url.ngrok-free.app

# Google Sheets
GOOGLE_SHEETS_ID=
GOOGLE_SHEETS_NAME=Testing
GOOGLE_SHEETS_INCOMPLETE_NAME=Incomplete Calls
GOOGLE_CREDENTIALS_PATH=./credentials.json

# Redis
REDIS_URL=redis://...

# ElevenLabs (optional — falls back to Grok TTS)
ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID=
ELEVENLABS_MODEL=eleven_flash_v2_5

# Timezone
TIMEZONE=America/Chicago

# Silence timeout
SILENCE_TIMEOUT_ENABLED=true
SILENCE_WARNING_TIME_MS=15000
SILENCE_FINAL_TIME_MS=15000
```

### 3. Add Google credentials

Place your Google service account `credentials.json` file in the project root (or wherever `GOOGLE_CREDENTIALS_PATH` points).

### 4. Set Twilio webhooks

Point your Twilio phone number's **Voice webhook** to:
```
https://<your-public-url>/twilio/voice
```

---

## Running

**Development** (auto-restarts on file changes):
```bash
npm run dev
```

**Production:**
```bash
npm start
```

The server starts on port `3000` by default (configurable via `PORT`).

Open `http://localhost:3000` in a browser to access the web UI for testing the voice agent directly without a phone call.

---

## Google Sheets Structure

Two tabs are used:

| Tab | Contents |
|-----|----------|
| `Testing` (or `GOOGLE_SHEETS_NAME`) | Completed calls — name, address, appointment date/time, recording link |
| `Incomplete Calls` (or `GOOGLE_SHEETS_INCOMPLETE_NAME`) | Calls that ended without a booking |

---

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Server health check + active session count |
| GET | `/api/session/:id` | Session data by ID |
| GET | `/api/recording/:sid` | Proxied Twilio recording (authenticated) |
| POST | `/twilio/voice` | Twilio inbound call webhook |
| POST | `/twilio/recording` | Twilio recording status callback |
