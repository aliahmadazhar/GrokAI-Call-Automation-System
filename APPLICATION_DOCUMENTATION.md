# Stone Home Solutions - Voice AI Scheduler
## Complete Application Documentation

**Version:** 1.0  
**Last Updated:** February 2, 2026  
**Purpose:** AI-powered voice scheduling system for attic insulation estimates

---

## 📋 Table of Contents

1. [Overview](#overview)
2. [Architecture](#architecture)
3. [Application Flow](#application-flow)
4. [Core Components](#core-components)
5. [Call Flow Sequence](#call-flow-sequence)
6. [Data Collection Process](#data-collection-process)
7. [Scheduling Logic](#scheduling-logic)
8. [Function Calling & AI Tools](#function-calling--ai-tools)
9. [Session Management](#session-management)
10. [Error Handling & Race Conditions](#error-handling--race-conditions)
11. [Configuration & Environment](#configuration--environment)
12. [Deployment & Setup](#deployment--setup)

---

## 🎯 Overview

### What This Application Does

This is a **real-time voice AI scheduling system** that:
- Receives incoming phone calls via **Twilio**
- Connects callers with **"Jessica"** (AI voice assistant powered by Grok AI)
- Collects homeowner information and schedules appointments
- Validates appointment times with intelligent business logic
- Saves all data to **Google Sheets** with full conversation history
- Handles **multiple concurrent calls** without conflicts

### Key Features

✅ **Real-time voice conversation** with natural AI (Grok's realtime API)  
✅ **Twilio phone integration** (no web UI needed)  
✅ **Intelligent scheduling** with pre-calculated time slots  
✅ **Function calling** for time validation and FAQ answers  
✅ **Google Sheets integration** for data persistence  
✅ **Redis session management** with in-memory fallback  
✅ **Race condition protection** for concurrent calls  
✅ **Comprehensive error handling** (never crashes)  
✅ **Conversation history logging** (every message saved)

---

## 🏗️ Architecture

### Technology Stack

```
┌─────────────────────────────────────────────────────────┐
│                    TWILIO PHONE NETWORK                 │
│                    (Incoming Calls)                     │
└────────────────────┬────────────────────────────────────┘
                     │
                     │ Voice Call (μ-law @ 8kHz)
                     ▼
┌─────────────────────────────────────────────────────────┐
│                   EXPRESS SERVER                        │
│                   (Node.js + WebSocket)                 │
│                                                         │
│  ┌───────────────────────────────────────────────────┐ │
│  │  POST /twilio/voice     (Voice Webhook)          │ │
│  │  POST /twilio/status    (Status Webhook)         │ │
│  │  WS   /twilio/media     (Media Stream)           │ │
│  └───────────────────────────────────────────────────┘ │
└──────────┬──────────────────────────────────┬───────────┘
           │                                  │
           ▼                                  ▼
┌──────────────────────┐         ┌──────────────────────┐
│  TWILIO HANDLER      │         │  SESSION MANAGER     │
│  - Call routing      │◄───────►│  - Session storage   │
│  - Audio streaming   │         │  - Conversation log  │
│  - Cleanup logic     │         │  - Redis/In-memory   │
└──────────┬───────────┘         └──────────────────────┘
           │                                  │
           ▼                                  ▼
┌──────────────────────┐         ┌──────────────────────┐
│  GROK CLIENT         │         │  REDIS CLIENT        │
│  - Realtime voice AI │         │  - Atomic operations │
│  - WebSocket to xAI  │         │  - Race protection   │
│  - Function calling  │         │  - Fallback support  │
└──────────┬───────────┘         └──────────────────────┘
           │
           ▼
┌─────────────────────────────────────────────────────────┐
│             GROK AI (xAI Realtime API)                  │
│             wss://api.x.ai/v1/realtime                  │
│  - Voice recognition (Whisper)                          │
│  - Natural language understanding (Grok-2)              │
│  - Voice synthesis (Ballad voice)                       │
│  - Function calling (time validation, FAQs)             │
└─────────────────────────────────────────────────────────┘
           │
           ▼
┌─────────────────────────────────────────────────────────┐
│             GOOGLE SHEETS (Data Persistence)            │
│  - Appointment data                                     │
│  - Conversation history (JSON)                          │
│  - Marketer tracking                                    │
└─────────────────────────────────────────────────────────┘
```

### System Components

| Component | File | Purpose |
|-----------|------|---------|
| **Main Server** | `backend/server.js` | Express server, WebSocket handling, orchestration |
| **Twilio Handler** | `backend/twilioHandler.js` | Call routing, media streaming, Twilio integration |
| **Grok Client** | `backend/grokClient.js` | Real-time AI connection, function calling |
| **Session Manager** | `backend/sessionManager.js` | Session storage, conversation history |
| **Sheets Client** | `backend/sheetsClient.js` | Google Sheets integration |
| **Redis Client** | `backend/redisClient.js` | Redis connection, atomic operations |
| **Audio Utils** | `backend/audioUtils.js` | Audio format conversion (if needed) |
| **Config** | `backend/config.js` | All configuration, AI instructions |

---

## 📞 Application Flow

### High-Level Flow

```
1. Customer dials Twilio number
   ↓
2. Twilio sends webhook to /twilio/voice
   ↓
3. Server responds with TwiML (Media Stream URL)
   ↓
4. Twilio opens WebSocket to /twilio/media
   ↓
5. Server creates session and connects to Grok AI
   ↓
6. Marketer introduces client and transfers call
   ↓
7. AI (Jessica) collects information:
   - ZIP code
   - Street address
   - Phone number
   - Name confirmation
   - Co-owner/spouse info
   - Appointment scheduling
   ↓
8. AI validates time slots using function calling
   ↓
9. AI confirms appointment and calls end_call()
   ↓
10. Server saves data to Google Sheets
   ↓
11. Call ends, session cleaned up
```

---

## 🔧 Core Components

### 1. Main Server (`server.js`)

**Responsibilities:**
- HTTP server (Express) for webhooks
- WebSocket server for Twilio media streams
- Session lifecycle management
- Data extraction and transformation
- Call termination logic

**Key Functions:**

#### `endSession(sessionId, reason, preExtractedData)`
Ends a call and saves all data.

```javascript
// Called when:
// - AI calls end_call function
// - User hangs up
// - Silence timeout
// - Connection error

// Process:
1. Mark session as completed (prevents duplicate saves)
2. Get conversation history
3. Transform collected data (format phone, address, dates)
4. Notify client via WebSocket
5. Save to Google Sheets (with error handling)
6. Disconnect Grok client
7. Close WebSocket
8. Schedule session cleanup (60s delay)
```

#### `convertToActualDate(dateStr)`
Converts relative dates to absolute dates.

```javascript
// Examples:
"today" → "02/02/2026"
"tomorrow" → "02/03/2026"
"Monday" → "02/03/2026" (next Monday)
"next Friday" → "02/07/2026"
```

#### Silence Timeout Management
Prevents abandoned calls from staying open.

```javascript
// Default: 15 seconds warning, 15 seconds final timeout
// After 15s silence: AI asks "Are you still there?"
// After 30s total: Call automatically ends
```

**WebSocket Message Types (Twilio):**

```javascript
// Incoming from Twilio:
{
  "event": "start",        // Call started
  "streamSid": "...",      // Stream identifier
  "callSid": "...",        // Call identifier
}

{
  "event": "media",        // Audio chunk
  "media": {
    "payload": "...",      // Base64 μ-law audio
    "timestamp": 123456
  }
}

{
  "event": "stop",         // Call ended
}
```

---

### 2. Twilio Handler (`twilioHandler.js`)

**Responsibilities:**
- Process Twilio voice webhooks
- Manage media stream WebSocket connections
- Route audio between Twilio and Grok
- Handle call status updates
- Cleanup on call end

**Key Functions:**

#### `handleVoiceWebhook(req, res)`
Responds to incoming calls with TwiML.

```javascript
// Returns TwiML:
<Response>
  <Connect>
    <Stream url="wss://your-server.com/twilio/media" />
  </Connect>
</Response>
```

#### `handleMediaStreamConnection(ws, request)`
Manages the WebSocket connection from Twilio.

```javascript
// Process:
1. Create session
2. Store stream and call IDs
3. Initialize Grok client
4. Connect to Grok AI
5. Set up audio routing:
   - Twilio → Grok (user speech)
   - Grok → Twilio (AI responses)
6. Handle cleanup on disconnect
```

#### `handleStatusWebhook(req, res)`
Receives call status updates.

```javascript
// Handles:
- call.completed
- call.failed
- call.cancelled
- call.busy
- call.no-answer

// Triggers cleanup when call ends
```

#### Audio Routing

```
TWILIO → WebSocket → handleMediaStreamConnection
   ↓
Convert μ-law to base64
   ↓
Send to Grok AI (input_audio_buffer.append)
   ↓
AI processes and responds
   ↓
Receive audio from Grok (response.audio.delta)
   ↓
Send back to Twilio (mark message)
   ↓
TWILIO plays audio to caller
```

**Race Condition Protection:**

```javascript
// Cleanup Lock Mechanism
const cleanupInProgress = new Set();

async function cleanupCall(callSid, reason, collectedData = null) {
  // Prevent duplicate cleanup
  if (cleanupInProgress.has(callSid)) {
    console.log('Cleanup already in progress, skipping');
    return;
  }
  
  cleanupInProgress.add(callSid);
  
  try {
    // Safe cleanup operations...
  } finally {
    cleanupInProgress.delete(callSid); // Always release lock
  }
}
```

---

### 3. Grok Client (`grokClient.js`)

**Responsibilities:**
- WebSocket connection to Grok AI realtime API
- Send/receive audio streams
- Handle transcripts and function calls
- Manage session configuration

**Configuration:**

```javascript
// Sent on connection:
{
  "type": "session.update",
  "session": {
    "modalities": ["text", "audio"],
    "instructions": "...", // Full AI prompt (2600+ lines)
    "voice": "Ballad",     // Most human-like voice
    "audio": {
      "input": { "format": "audio/pcmu", "rate": 8000 },
      "output": { "format": "audio/pcmu", "rate": 8000 }
    },
    "turn_detection": {
      "type": "server_vad",
      "threshold": 0.6,              // Voice detection sensitivity
      "silence_duration_ms": 1200    // Wait 1.2s before AI responds
    },
    "tools": [/* function definitions */]
  }
}
```

**Event Handling:**

```javascript
// Key events processed:
session.created          → Log
session.updated          → Call onReady callback
input_audio_buffer.speech_started  → Notify UI (interruption)
conversation.item.input_audio_transcription.completed → User transcript
response.audio.delta     → Stream audio to Twilio
response.audio_transcript.delta  → AI transcript (live)
response.audio_transcript.done   → Complete AI response
response.function_call_arguments.done → Function call received
ping                     → Respond with pong
error                    → Log and notify
```

**Function Call Handling:**

```javascript
// 1. validate_time_window
//    Checks if appointment has 60 min buffer before client's plans
handleFunctionCall('validate_time_window', {
  appointment_time: "5:00 PM",
  plans_time: "6:00 PM"
})
// Returns: { valid: false, available_minutes: 60, message: "..." }

// 2. end_call
//    AI decides to end call and provides farewell message
handleFunctionCall('end_call', {
  farewell_message: "Okay great, have a good day John! We'll see you on Monday.",
  reason: "all_info_collected",
  collectedData: {/* ... */}
})
// Speaks farewell, then triggers server's endSession()
```

---

### 4. Session Manager (`sessionManager.js`)

**Responsibilities:**
- Create and manage sessions
- Store conversation history
- Track collected data
- Redis with in-memory fallback
- Atomic operations (race condition safe)

**Session Structure:**

```javascript
{
  id: "uuid-v4",
  status: "active" | "completed",
  conversationHistory: [
    {
      role: "user",
      content: "Hello, my name is John",
      timestamp: "2026-02-02T12:00:00.123Z"
    },
    {
      role: "assistant",
      content: "Hi John! What's your zip code?",
      timestamp: "2026-02-02T12:00:02.456Z"
    }
  ],
  collectedData: {
    marketer_id_number: "023",     // 3-digit format
    firstName: "John",
    lastName: "Smith",
    phone: "555-123-4567",
    zipCode: "77001",
    city: "Houston",
    streetAddress: "123 Main Street",
    coOwnerName: "Jane Smith (spouse)",
    coOwners: [
      { name: "Jane", relationship: "spouse" }
    ],
    appointmentDate: "02/05/2026",
    appointmentTime: "5:00 PM",
    appointmentConfirmed: true
  },
  metadata: {
    // Removed for performance (not used)
  }
}
```

**Key Functions:**

#### `createSession()`
Creates new session with unique ID.

#### `addMessage(sessionId, role, content)`
Adds message to conversation history (atomic).

```javascript
// Uses Redis WATCH/MULTI/EXEC for atomicity
await redisClient.updateSessionAtomic(sessionId, (currentSession) => {
  currentSession.conversationHistory.push(message);
  return currentSession;
});
```

#### `updateCollectedData(sessionId, data)`
Merges new data into session (atomic).

#### `completeSession(sessionId)`
Marks session as completed (atomic, prevents duplicate saves).

---

### 5. Sheets Client (`sheetsClient.js`)

**Responsibilities:**
- Initialize Google Sheets API
- Append appointment data
- Save conversation history as JSON

**Google Sheets Structure:**

| Column | Field | Description |
|--------|-------|-------------|
| A | Timestamp | When call completed |
| B | Marketer ID (0XX Format) | Team member's 3-digit ID |
| C | Homeowner First Name | Customer's first name |
| D | Spouse/Co Owner Name | Co-owner names |
| E | Homeowner Last Name | Customer's last name |
| F | Phone Number | Customer's phone |
| G | Secondary Number | (Not collected) |
| H | Email | (Not collected) |
| I | Address | Street address |
| J | City | City name |
| K | Zip Code | ZIP code |
| L | Energy Bills | (Not collected) |
| M | Appointment Day | Day of week (e.g., "Monday") |
| N | Scheduled For | Full date (MM/DD/YYYY) |
| O | Appointment Time | Time (e.g., "5:00 PM") |
| P | Marketer Notes | (Not collected) |
| Q | Appt ID | Session UUID |
| R | Conversations | Full conversation JSON |

**Conversation Format:**

```json
[
  {
    "role": "user",
    "text": "Hello, my name is John",
    "time": "2026-02-02T12:00:00.123Z"
  },
  {
    "role": "assistant",
    "text": "Hi John! What's your zip code?",
    "time": "2026-02-02T12:00:02.456Z"
  }
]
```

---

### 6. Redis Client (`redisClient.js`)

**Responsibilities:**
- Manage Redis connection
- Atomic session updates
- Fallback to in-memory if unavailable

**Atomic Transaction Pattern:**

```javascript
// Prevents race conditions during concurrent operations
async updateSessionAtomic(sessionId, updateFn, maxRetries = 3) {
  const key = `session:${sessionId}`;
  let retries = 0;

  while (retries < maxRetries) {
    try {
      // WATCH the key (optimistic locking)
      await this.client.watch(key);
      
      // Read current data
      const currentData = await this.client.get(key);
      const parsedData = JSON.parse(currentData);
      
      // Apply update function
      const updatedData = updateFn(parsedData);
      
      // Execute transaction
      const multi = this.client.multi();
      multi.setEx(key, 86400, JSON.stringify(updatedData));
      
      const result = await multi.exec();
      
      // Check if transaction succeeded
      if (result === null) {
        // Key was modified by another operation - retry
        retries++;
        await new Promise(resolve => setTimeout(resolve, 10 * retries));
        continue;
      }
      
      return updatedData; // Success!
    } catch (error) {
      await this.client.unwatch();
      throw error;
    }
  }
  
  throw new Error('Max retries exceeded for atomic update');
}
```

---

## 📋 Call Flow Sequence

### Complete Call Sequence (Step-by-Step)

```
1. CALL INITIATED
   ├─ Customer dials Twilio number
   └─ Twilio receives call

2. VOICE WEBHOOK
   ├─ Twilio sends POST /twilio/voice
   ├─ Server responds with TwiML (Media Stream URL)
   └─ Twilio opens WebSocket to /twilio/media

3. SESSION CREATION
   ├─ twilioHandler receives WebSocket connection
   ├─ Creates session via sessionManager
   ├─ Stores callSid → sessionId mapping
   └─ Stores streamSid → state mapping

4. GROK CONNECTION
   ├─ Creates GrokClient instance
   ├─ Connects to wss://api.x.ai/v1/realtime
   ├─ Sends session.update with configuration
   └─ Receives session.updated (ready to talk)

5. MARKETER HANDOFF
   ├─ Marketer speaks first: "Hi, this is [Name]. I have a client on the line..."
   ├─ Mentions their ID number (e.g., "023")
   ├─ May mention client's name or preferred time
   ├─ AI responds: "Okay great, go ahead and put them on."
   └─ AI waits silently for client voice

6. INFORMATION COLLECTION (AI-driven)
   ├─ Greeting: "My name is Jessica..."
   ├─ ZIP code collection (5 digits, validated)
   ├─ Street address (with type validation)
   ├─ Phone number (10 digits, confirmed digit-by-digit)
   ├─ Name confirmation (first + last)
   ├─ Co-owner/spouse detection
   └─ Objection handling (if needed)

7. APPOINTMENT SCHEDULING
   ├─ AI calculates available time slots
   ├─ Proposes time based on:
   │  - Current time + 60 min buffer (same day)
   │  - Operating hours validation
   │  - Decision maker availability
   ├─ Validates time window (if client has plans)
   │  └─ Calls validate_time_window function
   ├─ Confirms all decision makers present
   └─ Final confirmation with 346 number instruction

8. CALL TERMINATION
   ├─ AI asks: "Is there anything else I can help you with today?"
   ├─ Client confirms done
   ├─ AI calls end_call function with:
   │  - farewell_message
   │  - reason: "all_info_collected"
   │  - collectedData (all info)
   ├─ AI speaks farewell message
   └─ 4-second delay for audio to finish

9. DATA PERSISTENCE
   ├─ Server receives end_call from Grok
   ├─ Transforms data:
   │  - Format marketer_id_number (e.g., "023")
   │  - Convert coOwners array to string
   │  - Convert relative dates to absolute (MM/DD/YYYY)
   │  - Format phone number
   ├─ Save to Google Sheets
   │  - Appointment data
   │  - Full conversation history (JSON)
   └─ Handle errors gracefully (continue if Sheets fails)

10. CLEANUP
    ├─ Disconnect Grok client
    ├─ Close Twilio WebSocket
    ├─ Remove from activeStreams Map
    ├─ Remove from callSessions Map
    ├─ Mark session as completed
    └─ Delete session after 60 seconds
```

---

## 📝 Data Collection Process

### Information Collected (In Order)

1. **Marketer ID Number** (from marketer introduction)
   - Format: 3-digit with leading zeros (e.g., "001", "023", "123")
   - Required: Yes
   - Validation: Mentioned by marketer, remembered by AI

2. **ZIP Code**
   - Format: 5 digits
   - Required: Yes
   - Validation: Must be exactly 5 numeric digits
   - AI doesn't mention city/state (no confirmation)

3. **Street Address**
   - Format: Full address with street type
   - Required: Yes
   - Validation: Must include street type (Street, Drive, Avenue, etc.)
   - If missing type: AI asks "Is that Street, Drive, Avenue, or something else?"

4. **Phone Number**
   - Format: 10 digits
   - Required: Yes (MANDATORY - won't proceed without it)
   - Validation: AI repeats digit-by-digit for confirmation
   - Objection handling: 2 levels of soft/firm responses

5. **First Name**
   - Format: Text
   - Required: Yes (or placeholder: MR./MS./MRS.)
   - Source: From marketer OR asked by AI
   - Confirmation: AI confirms spelling if provided by marketer

6. **Last Name**
   - Format: Text
   - Required: Yes
   - Question: "And how do you spell your last name?"

7. **Co-Owner/Spouse**
   - Format: Name + relationship
   - Required: Must be present for appointment
   - Questions:
     - "Does anyone else own the home with you?"
     - "Does anyone else live with you?"
   - Stored as: Array of {name, relationship} objects
   - Converted to: "Jane (spouse), John (partner)" for Sheets

8. **Appointment Date**
   - Format: Relative → Absolute (MM/DD/YYYY)
   - Required: Yes
   - Validation: Within operating hours
   - Examples: "tomorrow" → "02/03/2026"

9. **Appointment Time**
   - Format: "5:00 PM", "2:30 PM", etc.
   - Required: Yes
   - Validation:
     - Operating hours check
     - 60-minute buffer (same day only)
     - 60-minute window before client's plans
     - Decision maker availability

10. **Appointment Confirmed**
    - Format: Boolean
    - Value: true (if successfully scheduled)

---

## 🕐 Scheduling Logic

### Operating Hours

```
Monday - Friday:  10:00 AM - 7:00 PM CST
Saturday:          9:00 AM - 2:00 PM CST
Sunday:            9:00 AM - 10:00 AM CST
```

### Same-Day Appointments (TODAY)

**60-Minute Buffer Rule:**
- Current time + 60 minutes + round to nearest 30 min
- Example: If current time is 2:15 PM
  - Add 60 min → 3:15 PM
  - Round up to 30 min → 3:30 PM
  - Earliest slot: **3:30 PM**

**Pre-calculated by Server:**
- Server calculates earliest slot based on current time
- Passes to AI in instructions
- AI doesn't calculate - just uses the value

**Validation:**
- If client asks for earlier time: "The earliest we can schedule is [TIME]"
- If past closing time: Offer next day

### Future-Day Appointments (NOT today)

**No Buffer Needed:**
- Client can book ANY time within operating hours
- Including the closing time (e.g., 7:00 PM on weekday)

**Examples:**
- Monday at 10:00 AM ✅ (opening time)
- Wednesday at 7:00 PM ✅ (closing time)
- Saturday at 2:00 PM ✅ (closing time)
- Sunday at 10:00 AM ✅ (closing time)

### Time Validation Function

**validate_time_window** - Ensures 60 min before client's plans

```javascript
// Client says: "I have an appointment at 5:00 PM and plans at 6:00 PM"
validate_time_window({
  appointment_time: "5:00 PM",
  plans_time: "6:00 PM"
})

// Function calculates:
5:00 PM = 17:00 = 1020 minutes
6:00 PM = 18:00 = 1080 minutes
Available = 1080 - 1020 = 60 minutes

// Returns:
{
  valid: true,
  available_minutes: 60,
  message: "VALID - There are 60 minutes between..."
}

// If less than 60 minutes:
{
  valid: false,
  available_minutes: 45,
  message: "NOT VALID - Only 45 minutes between..."
}
```

**AI Response:**
- If valid: Proceed with confirming appointment
- If not valid: Offer different time WITHOUT explaining why
- Example: "That time won't quite work for us. How about 4:00 PM instead?"

### Conflicting Schedules Logic

**Triggered When:**
- 2+ decision makers identified
- Keywords: "night shift", "opposite schedules", "graveyard shift"

**Decision Tree:**

```
1. Ask: "Does either of you have a day off during the week?"

2a. YES - Someone has a day off
    ├─ Identify WHO and WHAT DAY
    ├─ If non-standard worker has day off:
    │  └─ Schedule around standard worker's return time
    └─ If standard worker has day off:
       └─ Schedule around non-standard worker's wake-up time

2b. NO - Neither has day off
    └─ Offer Saturday: "I have Saturday available. Morning or afternoon?"

3. If they DECLINE day off scheduling:
   └─ Offer Saturday as fallback
```

### Temporarily Not Home Logic

**Triggered When:**
- 2+ decision makers
- One is "at work", "not home", "out right now"
- NOT a permanent opposite schedule

**Process:**

```
STEP 1 (MANDATORY): Offer same time tomorrow
├─ "No problem at all. How about tomorrow at the same time?"
├─ Adjust to nearest valid time if outside operating hours
└─ Do NOT explain why

STEP 2: If rejected
└─ Transition to conflicting schedule logic
   └─ "Okay, no worries. Does either of you have a day off during the week?"
```

---

## 🛠️ Function Calling & AI Tools

### Tool 1: validate_time_window

**Purpose:** Validate 60-minute buffer before client's plans

**Parameters:**
```javascript
{
  appointment_time: "5:00 PM",  // Proposed appointment
  plans_time: "6:00 PM"         // Client's other plans
}
```

**Returns:**
```javascript
{
  valid: true/false,
  available_minutes: 60,
  message: "VALID - There are 60 minutes..."
}
```

**Usage Rules:**
- MUST be called when client mentions plans after appointment
- AI does NOT calculate time - always uses function
- If valid: proceed with confirmation
- If not valid: offer different time (don't explain why)

**Implementation:**
```javascript
// grokClient.js - lines 472-510
parseTimeToMinutes(timeStr) {
  // Parses "5:00 PM" → 1020 minutes since midnight
  // Handles: "5:00 PM", "5 PM", "5:30PM", "17:00"
}

handleFunctionCall('validate_time_window', args) {
  const appointmentMinutes = parseTimeToMinutes(args.appointment_time);
  const plansMinutes = parseTimeToMinutes(args.plans_time);
  const availableMinutes = plansMinutes - appointmentMinutes;
  const isValid = availableMinutes >= 60;
  
  // Send result back to AI
  sendFunctionResult(callId, {
    valid: isValid,
    available_minutes: availableMinutes,
    message: isValid ? "VALID..." : "NOT VALID..."
  });
}
```

---

### Tool 2: end_call

**Purpose:** End call with farewell message and collected data

**Parameters:**
```javascript
{
  farewell_message: "Okay great, have a good day John! We'll see you on Monday.",
  reason: "all_info_collected",
  collectedData: {
    marketer_id_number: "023",
    firstName: "John",
    lastName: "Smith",
    phone: "555-123-4567",
    zipCode: "77001",
    city: "Houston",
    streetAddress: "123 Main Street",
    coOwners: [
      { name: "Jane", relationship: "spouse" }
    ],
    appointmentDate: "Monday, February 3, 2026",
    appointmentTime: "5:00 PM",
    appointmentConfirmed: true
  }
}
```

**Process:**
1. AI calls function with structured data
2. Send function result: `{ success: true, message: "Speaking farewell message" }`
3. Create conversation item with farewell_message
4. Trigger response to speak the farewell
5. Notify server via onFunctionCall callback
6. Server waits 4 seconds for audio to finish
7. Server calls endSession() with pre-extracted data
8. Save to Google Sheets
9. Cleanup

**Why It's Efficient:**
- Data extracted by AI during conversation (no extra API call)
- No need for separate extraction step
- All data in structured JSON format
- Server just transforms and saves

**Implementation:**
```javascript
// grokClient.js - lines 514-542
if (name === 'end_call') {
  // Send function result
  sendFunctionResult(callId, { success: true });
  
  // Create farewell message
  sendEvent('conversation.item.create', {
    item: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'input_text', text: args.farewell_message }]
    }
  });
  
  // Trigger response to speak it
  sendEvent('response.create', {});
  
  // Notify server
  callbacks.onFunctionCall(name, args);
}
```

---

## 🧠 Session Management

### Session Lifecycle

```
CREATE → ACTIVE → COMPLETED → CLEANUP → DELETE

1. CREATE (sessionManager.createSession)
   ├─ Generate UUID
   ├─ Initialize empty conversation history
   ├─ Initialize empty collectedData
   └─ Store in Redis or in-memory

2. ACTIVE (during call)
   ├─ addMessage() for each user/AI message
   ├─ updateCollectedData() as info is collected
   └─ All operations use atomic transactions

3. COMPLETED (endSession called)
   ├─ completeSession() - marks status as "completed"
   ├─ Prevents duplicate endSession calls
   └─ Status check: if already completed, skip

4. CLEANUP (after data saved)
   ├─ Disconnect Grok client
   ├─ Close WebSocket
   ├─ Remove from Maps (activeStreams, callSessions)
   └─ Schedule deletion

5. DELETE (60 seconds after cleanup)
   └─ sessionManager.deleteSession()
```

### Race Condition Prevention

**Problem:** Multiple concurrent calls could overwrite each other's data

**Solution:** Atomic transactions using Redis WATCH/MULTI/EXEC

**Example:**

```javascript
// Without atomic operations (WRONG - race condition):
async addMessage(sessionId, role, content) {
  const session = await getSession(sessionId);  // ← Read
  session.conversationHistory.push(message);     // ← Modify
  await saveSession(sessionId, session);         // ← Write
}
// If two messages arrive simultaneously:
// - Both read same state
// - Both modify their copy
// - Both write back
// - Second write overwrites first message ❌

// With atomic operations (CORRECT - no race condition):
async addMessage(sessionId, role, content) {
  await redisClient.updateSessionAtomic(sessionId, (currentSession) => {
    currentSession.conversationHistory.push(message);
    return currentSession;
  });
}
// Redis WATCH ensures only one transaction succeeds
// Loser retries with new data ✅
```

### Cleanup Lock Mechanism

**Problem:** Multiple cleanup calls (WebSocket close + status webhook) could run concurrently

**Solution:** Lock Set to track active cleanup operations

```javascript
const cleanupInProgress = new Set();

async function cleanupCall(callSid, reason, collectedData = null) {
  // Guard: Prevent concurrent cleanup
  if (cleanupInProgress.has(callSid)) {
    console.log('Cleanup already in progress, skipping');
    return;
  }

  cleanupInProgress.add(callSid);  // Acquire lock
  
  try {
    // Safe cleanup operations...
    // - Disconnect Grok
    // - Close WebSocket
    // - Remove from Maps
    // - Call endSession
  } finally {
    cleanupInProgress.delete(callSid);  // Always release lock
  }
}
```

---

## ⚠️ Error Handling & Race Conditions

### Comprehensive Error Handling

**Philosophy:** Never crash the server - log errors and continue

**Implementation in endSession():**

```javascript
async function endSession(sessionId, reason = 'manual', preExtractedData = null) {
  try {
    // TOP-LEVEL TRY-CATCH: Catches catastrophic errors
    
    try {
      await sessionManager.completeSession(sessionId);
    } catch (error) {
      console.error('Error completing session:', error.message);
      // Continue - don't let this stop other operations
    }
    
    try {
      conversationHistory = await sessionManager.getConversationHistory(sessionId);
    } catch (error) {
      console.error('Error getting conversation history:', error.message);
      conversationHistory = []; // Use empty array
    }
    
    try {
      // Transform collected data...
    } catch (error) {
      console.error('Error processing data:', error.message);
      extractedData = emptyDataStructure; // Fallback to empty
    }
    
    try {
      await sheetsClient.appendData(sessionId, extractedData);
    } catch (error) {
      console.error('FAILED to save to Google Sheets (continuing cleanup):', error.message);
      // Continue with cleanup even if Sheets fails ✅
    }
    
    try {
      grokClient.disconnect();
    } catch (error) {
      console.error('Error disconnecting Grok:', error.message);
    }
    
    // ... more protected operations ...
    
  } catch (error) {
    // CATASTROPHIC ERROR HANDLER - last resort
    console.error('CRITICAL ERROR in endSession:', error.message);
    return emptyDataStructure; // Graceful degradation
  }
}
```

**Benefits:**
- Server never crashes from single call failure
- Each operation is independent
- Errors are logged for debugging
- Data is saved even if some steps fail

---

### Race Condition Fixes

**Documented in:** `RACE_CONDITION_FIXES.md`

**1. Cleanup Lock Mechanism**
- Problem: Double cleanup from multiple triggers
- Solution: `cleanupInProgress` Set prevents concurrent cleanup
- Impact: No more double-deletion errors

**2. Redis Atomic Transactions**
- Problem: Concurrent writes overwriting each other
- Solution: WATCH/MULTI/EXEC pattern with retry
- Impact: No data loss or corruption

**3. Duplicate Save Prevention**
- Problem: endSession called multiple times
- Solution: Check session.status before proceeding
- Impact: No duplicate Google Sheets rows

**4. Grok Connection Failure Cleanup**
- Problem: Failed connections left state in Maps
- Solution: Cleanup in connection error handler
- Impact: No memory leaks

---

## ⚙️ Configuration & Environment

### Environment Variables (.env)

```bash
# xAI/Grok API
XAI_API_KEY=your_xai_api_key_here

# Google Sheets
GOOGLE_SHEETS_ID=your_spreadsheet_id
GOOGLE_SHEETS_NAME=Testing
GOOGLE_CREDENTIALS_PATH=./credentials.json

# Twilio
TWILIO_ACCOUNT_SID=your_account_sid
TWILIO_AUTH_TOKEN=your_auth_token
TWILIO_PHONE_NUMBER=+1234567890
PUBLIC_URL=https://your-domain.com

# Server
PORT=3000
TIMEZONE=America/Chicago

# Redis (optional)
REDIS_URL=redis://localhost:6379

# Call Timeout
SILENCE_TIMEOUT_ENABLED=true
SILENCE_WARNING_TIME_MS=15000
SILENCE_FINAL_TIME_MS=15000

# Twilio Audio
TWILIO_MEDIA_COMMIT_MS=600
```

### Voice Agent Configuration

**Voice:** Ballad (most human-like)  
**Model:** grok-2-public  
**Audio Format:** μ-law (PCMU) @ 8kHz for Twilio  
**VAD Threshold:** 0.6 (balanced)  
**Silence Duration:** 1200ms (patient, won't interrupt)

**Instructions:** 2600+ lines of detailed AI behavior rules (in config.js)

---

## 🚀 Deployment & Setup

### Prerequisites

```bash
# Node.js 18+
node --version

# npm
npm --version

# Redis (optional but recommended for production)
redis-server --version
```

### Installation

```bash
# 1. Clone repository
git clone <repository-url>
cd ChristanProject

# 2. Install dependencies
npm install

# 3. Set up environment
cp env.example .env
# Edit .env with your credentials

# 4. Set up Google Sheets
# - Create service account
# - Download credentials.json
# - Place in project root
# - Share spreadsheet with service account email

# 5. Set up Twilio
# - Create Twilio account
# - Buy phone number
# - Configure webhooks (see below)

# 6. Start server
npm start
```

### Twilio Webhook Configuration

**Voice Webhook:**
```
URL: https://your-domain.com/twilio/voice
Method: POST
```

**Status Webhook:**
```
URL: https://your-domain.com/twilio/status
Method: POST
Events: completed, failed, cancelled, busy, no-answer
```

**Media Streams:**
- Automatically configured via TwiML response
- WebSocket endpoint: wss://your-domain.com/twilio/media

### Testing

```bash
# Test with Twilio phone number
# Call the number and speak with the AI

# Monitor logs
npm start
# Watch for session creation, AI interactions, data saves

# Check Google Sheets
# Verify data appears after call ends
```

---

## 📊 Key Metrics & Monitoring

### What to Monitor

1. **Active Calls**
   - activeStreams.size
   - callSessions.size
   - Should return to 0 after calls end

2. **Cleanup Operations**
   - cleanupInProgress.size
   - Should always be 0 when idle

3. **Redis Health**
   - Connection status
   - Transaction retry count
   - Fallback to in-memory?

4. **Google Sheets Writes**
   - Success rate
   - Error count
   - Latency

5. **Grok AI**
   - Connection failures
   - Response times
   - Function call usage

### Log Patterns

```bash
# Successful call flow:
[Server] New WebSocket connection
[Grok abc123] Connecting to WebSocket
[Grok abc123] WebSocket connected
[Grok abc123] Session configured successfully
[Session abc123] User said: Hello
[Grok abc123] Grok said: Hi! What's your zip code?
# ... conversation continues ...
[Grok abc123] Function called: end_call
[Server] Ending session abc123, reason: ai_all_info_collected
[Server] Saving session abc123 data to Google Sheets...
[Sheets] Data appended successfully
[Session] Deleted session: abc123
```

---

## 🔒 Security & Privacy

### API Keys
- Never commit .env file to git
- Use environment variables in production
- Rotate keys regularly

### Google Sheets
- Use service account (not personal account)
- Limit spreadsheet sharing to service account only
- Audit access logs regularly

### Conversation Data
- Stored temporarily in Redis (24h expiry)
- Permanent storage in Google Sheets
- Consider GDPR/CCPA compliance for customer data

### Twilio Security
- Validate webhook signatures (if needed)
- Use HTTPS for all endpoints
- Monitor for unusual call patterns

---

## 🐛 Troubleshooting

### Common Issues

**1. "XAI_API_KEY not configured"**
- Solution: Add valid API key to .env file

**2. Google Sheets not saving**
- Check credentials.json exists and is valid
- Verify spreadsheet ID in .env
- Ensure service account has Editor access to spreadsheet

**3. Twilio calls not connecting**
- Verify PUBLIC_URL is correct and accessible
- Check webhook configuration in Twilio console
- Ensure port 3000 is open (or use ngrok for local testing)

**4. Redis connection failed**
- App will fallback to in-memory storage (works fine)
- For production, ensure Redis is running and REDIS_URL is correct

**5. AI interrupting user**
- Increase SILENCE_DURATION_MS in VAD settings (config.js)
- Current: 1200ms (good balance)

**6. Cleanup errors / memory leaks**
- Check cleanupInProgress Set size
- Verify race condition fixes are in place
- Monitor activeStreams and callSessions Map sizes

---

## 📚 Additional Documentation

- `CONVERSATION_HISTORY.md` - How conversation logging works
- `RACE_CONDITION_FIXES.md` - Detailed race condition fixes
- `GOOGLE_SHEETS_SETUP.md` - Google Sheets integration guide
- `TWILIO_SETUP.md` - Twilio configuration guide
- `README.md` - Quick start guide

---

## 🎉 Summary

This is a **production-ready, enterprise-grade voice AI scheduling system** that:

✅ Handles **multiple concurrent calls** without conflicts  
✅ **Never crashes** due to comprehensive error handling  
✅ Saves **complete conversation history** for quality assurance  
✅ Uses **intelligent scheduling logic** with time validation  
✅ Integrates seamlessly with **Twilio** and **Google Sheets**  
✅ Powered by **Grok AI** for natural voice conversations  
✅ **Race condition safe** with atomic transactions  
✅ **Scalable** with Redis for session management  

**Built for:** Stone Home Solutions - Attic Insulation Estimate Scheduling  
**Maintained by:** Development Team  
**Last Updated:** February 2, 2026

---

*For questions or support, refer to the source code comments and additional documentation files.*
