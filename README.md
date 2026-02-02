# Grok Voice Data Collector with Twilio Integration

A real-time voice data collection system using Grok AI's Voice API. Users can have natural conversations with an AI assistant through web browser or phone calls (Twilio). The system supports multiple concurrent users and automatically saves collected data to Google Sheets.

## Features

- **Real-time Voice Conversation**: Live bidirectional voice streaming with Grok AI
- **Twilio Phone Integration**: Accept real phone calls - users can call and talk to the bot
- **Multi-User Support**: Multiple users can call simultaneously with Redis session management
- **Automatic Data Extraction**: AI collects and extracts contact information naturally
- **Google Sheets Integration**: Collected data is automatically saved to your spreadsheet
- **Beautiful Web UI**: Modern, responsive interface with visual feedback
- **Session Management**: Track conversation progress and collected data with Redis

## Architecture

```
┌─────────────────┐     WebSocket     ┌─────────────────┐     WebSocket     ┌─────────────────┐
│   Browser UI    │ ◄───────────────► │                 │ ◄───────────────► │   Grok AI API   │
│  (Microphone)   │                   │                 │                   │                 │
└─────────────────┘                   │                 │                   └─────────────────┘
                                      │  Node.js Server │
┌─────────────────┐     Twilio        │   + WebSocket   │
│   Phone Call    │────Media Stream──►│                 │
│   (Caller 1)    │                   │                 │
└─────────────────┘                   └────────┬────────┘
                                               │
┌─────────────────┐     Twilio                │ HTTP
│   Phone Call    │────Media Stream──►         │
│   (Caller 2)    │                   ┌────────▼────────┐
└─────────────────┘                   │  Google Sheets  │
                                      │   Redis Cache   │
                                      └─────────────────┘
```

## Prerequisites

- Node.js 18+
- xAI API Key (for Grok AI)
- Google Cloud Project with Sheets API enabled (optional)
- Twilio Account with phone number (for phone call integration)
- Redis Server (local or cloud) - optional, falls back to in-memory storage

## Quick Start

### Option A: Web Interface Only (Simple)

### 1. Clone and Install

```bash
cd grok-voice-data-collector
npm install
```

### 2. Configure Environment

Copy the example environment file and fill in your values:

```bash
cp env.example .env
```

Edit `.env`:

```env
XAI_API_KEY=your_xai_api_key_here
GOOGLE_SHEETS_ID=your_spreadsheet_id_here
PORT=3000
```

### Option B: With Twilio Phone Integration (Advanced)

For full phone call support with multiple concurrent users:

```bash
# Run the setup script
node setup-twilio.js
```

Or manually configure `.env`:

```env
XAI_API_KEY=your_xai_api_key_here
GOOGLE_SHEETS_ID=your_spreadsheet_id_here
PORT=3000
PUBLIC_URL=https://your-ngrok-url.ngrok.io

# Twilio Configuration
TWILIO_ACCOUNT_SID=your_twilio_account_sid
TWILIO_AUTH_TOKEN=your_twilio_auth_token
TWILIO_PHONE_NUMBER=+1234567890

# Redis Configuration
REDIS_URL=redis://localhost:6379
```

📖 **See [TWILIO_SETUP.md](TWILIO_SETUP.md) for detailed Twilio integration guide**

### 3. Get Your API Keys

#### xAI API Key
1. Go to [xAI Console](https://console.x.ai/)
2. Create an API key
3. Copy the key to `XAI_API_KEY` in `.env`

#### Google Sheets (Optional)
1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project or select existing
3. Enable the **Google Sheets API**
4. Create a **Service Account**
5. Download the JSON credentials as `credentials.json` in the project root
6. Create a Google Sheet and share it with the service account email
7. Copy the Sheet ID from the URL: `https://docs.google.com/spreadsheets/d/SHEET_ID_HERE/edit`
8. Add the Sheet ID to `GOOGLE_SHEETS_ID` in `.env`

### 4. Run the Server

```bash
npm start
```

Or with auto-reload for development:

```bash
npm run dev
```

### 5. Open the App

Open http://localhost:3000 in your browser.

## Usage

### Web Interface

1. Open http://localhost:3000 in your browser
2. Click **Start Conversation**
3. Allow microphone access when prompted
4. Speak naturally with the AI assistant
5. Provide your information when asked
6. Watch the data cards update as information is collected
7. Click **End Conversation** when done
8. Data is automatically saved to Google Sheets

### Phone Calls (Twilio)

1. Call your Twilio phone number from any phone
2. The AI assistant will greet you
3. Speak naturally with the assistant
4. Provide your information when asked
5. Multiple people can call simultaneously
6. Data is automatically saved to Google Sheets when call ends

### Monitor Active Sessions

Check the health endpoint to see active sessions:

```bash
curl http://localhost:3000/api/health
```

Response:
```json
{
  "status": "ok",
  "activeSessions": 5,
  "activeCallCount": 3,
  "timestamp": "2026-01-28T..."
}
```

## Project Structure

```
grok-voice-data-collector/
├── backend/
│   ├── server.js          # Express server + WebSocket handling (Web + Twilio)
│   ├── grokClient.js      # Grok AI WebSocket client
│   ├── twilioHandler.js   # Twilio Media Stream handler (NEW)
│   ├── redisClient.js     # Redis session storage (NEW)
│   ├── sessionManager.js  # Session state management (Redis + in-memory)
│   ├── sheetsClient.js    # Google Sheets API integration
│   ├── aiExtractor.js     # AI-powered data extraction
│   └── config.js          # Configuration loading
├── frontend/
│   ├── index.html         # Main UI
│   ├── app.js             # WebSocket client + audio handling
│   └── styles.css         # Styling
├── .env                   # Environment variables (create from env.example)
├── credentials.json       # Google service account (not committed)
├── TWILIO_SETUP.md        # Twilio integration guide (NEW)
├── setup-twilio.js        # Setup helper script (NEW)
├── package.json
└── README.md
```

## How It Works

### Voice Flow
1. Browser captures microphone audio using Web Audio API
2. Audio is converted to PCM16 format and base64 encoded
3. Chunks are streamed via WebSocket to the Node.js server
4. Server forwards audio to Grok AI's realtime WebSocket API
5. Grok processes speech and generates voice responses
6. Response audio is streamed back and played in the browser

### Data Collection
1. User's speech is transcribed by Grok
2. Server extracts contact info using regex patterns
3. Session manager tracks collected data
4. When conversation ends, data is saved to Google Sheets

## Customization

### Voice Agent Instructions
Edit the instructions in `backend/config.js` to change what data the AI collects:

```javascript
voiceAgent: {
  instructions: `Your custom instructions here...`,
  voice: 'Alloy', // or other available voices
}
```

### Data Fields
Modify `backend/dataExtractor.js` to extract different data types.

## Troubleshooting

### Microphone Not Working
- Ensure you're using HTTPS or localhost
- Check browser permissions
- Try a different browser

### No Audio Playback
- Click anywhere on the page first (browser requirement)
- Check browser audio settings
- Ensure speakers/headphones are connected

### Grok Connection Failed
- Verify your XAI_API_KEY is correct
- Check your internet connection
- Ensure you have API access

### Google Sheets Not Saving
- Verify credentials.json is in the project root
- Ensure the service account has edit access to the sheet
- Check the Sheet ID is correct

## Twilio Integration

✅ **Now Available!** The system fully supports Twilio phone integration:

1. Accept real phone calls through Twilio
2. Multiple concurrent callers supported
3. Redis-backed session management for scalability
4. Automatic audio format conversion (mulaw ↔ PCM16)
5. Same Grok AI integration and Sheets saving as web interface

See **[TWILIO_SETUP.md](TWILIO_SETUP.md)** for complete setup instructions.

## Deployment

### Local Development
- Use ngrok for public URL: `ngrok http 3000`
- Configure Twilio webhook to ngrok URL
- Use local Redis or cloud Redis

### Production
- Deploy to cloud platform (AWS, GCP, Azure, Heroku, etc.)
- Use cloud Redis (Redis Cloud, AWS ElastiCache, etc.)
- Configure Twilio webhook to production URL
- Ensure HTTPS is enabled

## API Endpoints

### Health Check
```http
GET /api/health
```

### Session Info
```http
GET /api/session/:sessionId
```

### Twilio Voice Webhook
```http
POST /twilio/voice
```

### Twilio Status Webhook
```http
POST /twilio/status
```

### WebSocket Endpoints
- `/audio` - Web browser connections
- `/twilio/media` - Twilio Media Stream connections

## License

ISC






