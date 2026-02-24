const express = require('express');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const path = require('path');

const config = require('./config');
const GrokClient = require('./grokClient');
const ElevenLabsClient = require('./elevenLabsClient');
const sessionManager = require('./sessionManager');
const sheetsClient = require('./sheetsClient');
const twilioHandler = require('./twilioHandler');
const audioUtils = require('./audioUtils');
const timeUtils = require('./timeUtils');
// AI extraction now handled directly by the voice bot via end_call function (no extra API cost)

const app = express();
const server = http.createServer(app);

// WebSocket server for client connections (web UI)
const wss = new WebSocket.Server({ noServer: true });

// WebSocket server for Twilio Media Streams
const twilioWss = new WebSocket.Server({ noServer: true });

// Store active Grok connections, ElevenLabs TTS connections, and client connections
const grokConnections = new Map();
const elevenLabsConnections = new Map(); // sessionId -> ElevenLabsClient
const clientConnections = new Map();
const twilioConnections = new Map(); // Map of CallSid to WebSocket

// Store silence timeout state for web UI sessions
const sessionTimeouts = new Map(); // sessionId -> { warningTimer, finalTimer, hasWarned, lastUserAudioTime }

// Track whether we've already requested data dump for a session (prevent duplicate saves)
const dataDumpRequested = new Map(); // sessionId -> boolean

// Track safety timeouts for data dump requests (so we can cancel them when AI responds)
const dataDumpSafetyTimeouts = new Map(); // sessionId -> timeoutId

// Track sheet save locations for late recording URL updates (Twilio calls)
const pendingRecordingSaves = new Map(); // sessionId -> { sheetName, rowNumber }

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, '../frontend')));

// Health check endpoint
app.get('/api/health', async (req, res) => {
  const sessions = await sessionManager.getAllSessions();
  res.json({
    status: 'ok',
    activeSessions: sessions.length,
    timestamp: new Date().toISOString(),
  });
});

// Get session info endpoint
app.get('/api/session/:sessionId', async (req, res) => {
  const session = await sessionManager.getSession(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }
  res.json(session);
});

// Proxy endpoint for Twilio recordings (raw Twilio URLs require auth)
app.get('/api/recording/:recordingSid', (req, res) => {
  const { recordingSid } = req.params;
  if (!recordingSid || !recordingSid.startsWith('RE')) {
    return res.status(400).send('Invalid recording ID');
  }
  if (!config.twilio.accountSid || !config.twilio.authToken) {
    return res.status(500).send('Twilio not configured');
  }

  const auth = Buffer.from(
    `${config.twilio.accountSid}:${config.twilio.authToken}`
  ).toString('base64');

  function follow(url, includeAuth) {
    const parsed = new URL(url);
    https.get({
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      headers: includeAuth ? { 'Authorization': `Basic ${auth}` } : {},
    }, (proxyRes) => {
      if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
        follow(proxyRes.headers.location, false);
      } else if (proxyRes.statusCode === 200) {
        res.set('Content-Type', proxyRes.headers['content-type'] || 'audio/mpeg');
        proxyRes.pipe(res);
      } else {
        res.status(proxyRes.statusCode || 404).send('Recording not available');
      }
    }).on('error', (err) => {
      console.error('[Server] Recording proxy error:', err.message);
      if (!res.headersSent) res.status(500).send('Failed to fetch recording');
    });
  }

  follow(
    `https://api.twilio.com/2010-04-01/Accounts/${config.twilio.accountSid}/Recordings/${recordingSid}.mp3`,
    true
  );
});

// Twilio Voice Webhook - receives incoming calls
app.post('/twilio/voice', twilioHandler.handleVoiceWebhook);

// Twilio Status Webhook - receives call status updates
app.post('/twilio/status', twilioHandler.handleStatusWebhook);

// Twilio Recording Webhook - receives recording URLs
app.post('/twilio/recording', twilioHandler.handleRecordingWebhook);

// Handle WebSocket upgrade for /audio and /twilio/media endpoints
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;
  console.log(`[Server] WebSocket upgrade request received for: ${pathname}`);

  if (pathname === '/audio') {
    // Web UI connection
    console.log(`[Server] Upgrading to WebSocket for web UI connection`);
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  } else if (pathname === '/twilio/media') {
    // Twilio Media Stream connection
    console.log(`[Server] Upgrading to WebSocket for Twilio media stream`);
    twilioWss.handleUpgrade(request, socket, head, (ws) => {
      twilioWss.emit('connection', ws, request);
    });
  } else {
    console.log(`[Server] Unknown WebSocket path: ${pathname} - destroying socket`);
    socket.destroy();
  }
});

/**
 * Convert relative date expressions to actual dates
 * Uses Intl.DateTimeFormat to get correct CST date regardless of server timezone.
 * @param {string} dateStr - Date string like "tomorrow", "today", "next Monday", etc.
 * @returns {string} - Formatted date string (e.g., "Monday, February 3, 2026")
 */
function convertToActualDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') {
    return null;
  }

  const cst = timeUtils.getDateParts();
  const lowerDateStr = dateStr.toLowerCase().trim();

  // First, check if this is already a full date string (e.g., "Wednesday, February 11, 2026")
  // Detect by checking for a month name AND a number in the string
  const monthNames = ['january', 'february', 'march', 'april', 'may', 'june',
                      'july', 'august', 'september', 'october', 'november', 'december'];
  const hasMonth = monthNames.some(m => lowerDateStr.includes(m));
  const hasNumber = /\d/.test(lowerDateStr);

  if (hasMonth && hasNumber) {
    // Parse month, day, year manually to avoid JavaScript Date constructor timezone issues
    // Handles: "February 11, 2026", "Wednesday, February 11, 2026", etc.
    const monthIndex = monthNames.findIndex(m => lowerDateStr.includes(m));
    const numberMatch = dateStr.match(/(\d{1,2})\s*,?\s*(\d{4})/);
    if (monthIndex !== -1 && numberMatch) {
      const day = parseInt(numberMatch[1]);
      const year = parseInt(numberMatch[2]);
      const targetDate = timeUtils.buildUTCDate(year, monthIndex + 1, day);
      return timeUtils.formatUTCDate(targetDate);
    }
  }

  let dayOffset = 0;

  // Handle "today"
  if (lowerDateStr === 'today') {
    dayOffset = 0;
  }
  // Handle "tomorrow"
  else if (lowerDateStr === 'tomorrow') {
    dayOffset = 1;
  }
  // Handle "next [day of week]" or just "[day of week]"
  else if (['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
            .some(d => lowerDateStr.includes(d))) {
    
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    let targetDayIndex = -1;
    
    for (let i = 0; i < days.length; i++) {
      if (lowerDateStr.includes(days[i])) {
        targetDayIndex = i;
        break;
      }
    }
    
    if (targetDayIndex !== -1) {
      let daysToAdd = targetDayIndex - cst.dayOfWeek;
      
      // If the target day is today or has passed, move to next week
      if (daysToAdd <= 0) {
        daysToAdd += 7;
      }
      
      dayOffset = daysToAdd;
    }
  }
  // If it's already a formatted date, try to parse numeric formats
  else {
    // Handle MM/DD/YYYY format
    const slashMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (slashMatch) {
      const targetDate = timeUtils.buildUTCDate(
        parseInt(slashMatch[3]), parseInt(slashMatch[1]), parseInt(slashMatch[2])
      );
      return timeUtils.formatUTCDate(targetDate);
    }
    // Handle YYYY-MM-DD format
    const dashMatch = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (dashMatch) {
      const targetDate = timeUtils.buildUTCDate(
        parseInt(dashMatch[1]), parseInt(dashMatch[2]), parseInt(dashMatch[3])
      );
      return timeUtils.formatUTCDate(targetDate);
    }
    // Return the original string if we can't parse it
    return dateStr;
  }

  // Build target date in UTC from CST calendar date + offset
  // Using UTC avoids any local timezone interference
  const targetDate = timeUtils.buildUTCDate(cst.year, cst.month, cst.day + dayOffset);
  return timeUtils.formatUTCDate(targetDate);
}

/**
 * End session gracefully - use data from AI's end_call function
 * Data extraction is handled directly by the voice bot (no extra API cost)
 * COMPREHENSIVE ERROR HANDLING: Each operation is wrapped to prevent crashes
 */
async function endSession(sessionId, reason = 'manual', preExtractedData = null, recordingUrl = null) {
  console.log(`[Server] Ending session ${sessionId}, reason: ${reason}${recordingUrl ? `, recording: ${recordingUrl}` : ''}`);

  let extractedData = null;
  let userMessageCount = 0;
  let conversationHistory = [];

  try {
    // Check if session has already been ended (prevent duplicate saves)
    const session = await sessionManager.getSession(sessionId);
    if (!session || session.status === 'completed') {
      console.log(`[Server] Session ${sessionId} already completed, skipping duplicate end`);
      return;
    }

    const clientWs = clientConnections.get(sessionId);
    const grokClient = grokConnections.get(sessionId);

    // Mark session as complete (with error handling)
    try {
      await sessionManager.completeSession(sessionId);
    } catch (error) {
      console.error(`[Server] Error completing session ${sessionId}:`, error.message);
    }

    // Get conversation history for logging (with error handling)
    try {
      conversationHistory = await sessionManager.getConversationHistory(sessionId);
      userMessageCount = conversationHistory.filter(msg => msg.role === 'user').length;
      console.log(`[Server] User messages: ${userMessageCount}, Total messages: ${conversationHistory.length}`);
    } catch (error) {
      console.error(`[Server] Error getting conversation history:`, error.message);
    }

    // Short call check: if call lasted less than 15 seconds, save only the conversation
    const callDurationMs = session.createdAt ? Date.now() - session.createdAt : Infinity;
    const callDurationSec = callDurationMs / 1000;
    const isShortCall = callDurationSec < 15;

    if (isShortCall) {
      console.log(`[Server] Short call detected (${callDurationSec.toFixed(1)}s < 15s) — saving conversation only, skipping data extraction`);
      preExtractedData = null;
    }

    // Use data from AI's end_call function (FREE - no extra API call!)
    if (preExtractedData && Object.keys(preExtractedData).length > 0) {
      try {
        console.log(`[Server] Using data from AI end_call function`);
        
        // Transform coOwners array to coOwnerName string for sheets compatibility
        let coOwnerName = null;
        if (preExtractedData.coOwners && preExtractedData.coOwners.length > 0) {
          coOwnerName = preExtractedData.coOwners.map(co => 
            co.relationship ? `${co.name} (${co.relationship})` : co.name
          ).join(', ');
        }
        
        // Format marketer_id_number to 3-digit format with leading zeros
        let marketerIdNumber = null;
        if (preExtractedData.marketer_id_number) {
          const idStr = preExtractedData.marketer_id_number.toString().replace(/\D/g, ''); // Remove non-digits
          marketerIdNumber = idStr.padStart(3, '0');
        }
        
        // Convert relative date to actual date
        const actualDate = preExtractedData.appointmentDate 
          ? convertToActualDate(preExtractedData.appointmentDate)
          : null;
        
        // Log the date conversion
        if (preExtractedData.appointmentDate && actualDate) {
          console.log(`[Server] Converted date: "${preExtractedData.appointmentDate}" -> "${actualDate}"`);
        }
        
        extractedData = {
          marketer_id_number: marketerIdNumber,
          firstName: preExtractedData.firstName || null,
          lastName: preExtractedData.lastName || null,
          phone: preExtractedData.phone || null,
          zipCode: preExtractedData.zipCode || null,
          city: preExtractedData.city || null,
          streetAddress: preExtractedData.streetAddress || null,
          coOwnerName: coOwnerName,
          coOwners: preExtractedData.coOwners || [],
          appointmentDate: actualDate,
          appointmentTime: preExtractedData.appointmentTime || null,
          appointmentConfirmed: preExtractedData.appointmentConfirmed || false,
          recordingUrl: recordingUrl,
        };
        
        // Update session with extracted data (with error handling)
        try {
          await sessionManager.updateCollectedData(sessionId, extractedData);
        } catch (error) {
          console.error(`[Server] Error updating collected data:`, error.message);
        }
      } catch (error) {
        console.error(`[Server] Error processing pre-extracted data:`, error.message);
        extractedData = {
          marketer_id_number: null, firstName: null, lastName: null, phone: null, zipCode: null,
          city: null, streetAddress: null, coOwnerName: null, coOwners: [],
          appointmentDate: null, appointmentTime: null, appointmentConfirmed: false,
          recordingUrl: recordingUrl,
        };
      }
    } else {
      // No data from AI - session ended without proper data collection
      console.log(`[Server] No data from AI end_call - session ended early or manually`);
      extractedData = {
        marketer_id_number: null, firstName: null, lastName: null, phone: null, zipCode: null,
        city: null, streetAddress: null, coOwnerName: null, coOwners: [],
        appointmentDate: null, appointmentTime: null, appointmentConfirmed: false,
        recordingUrl: recordingUrl,
      };
    }

    // Notify client of extracted data (with error handling)
    if (clientWs && clientWs.readyState === WebSocket.OPEN) {
      try {
        clientWs.send(
          JSON.stringify({
            type: 'data.extracted',
            data: extractedData,
            userMessageCount,
            reason,
          })
        );

        // Notify client that call is ending
        clientWs.send(
          JSON.stringify({
            type: 'call.ending',
            reason,
            data: extractedData,
          })
        );
      } catch (error) {
        console.error(`[Server] Error sending WebSocket messages to client:`, error.message);
      }
    }

    // Save to Google Sheets - always save whatever data we have (even partial)
    try {
      console.log(`[Server] Saving session ${sessionId} data to Google Sheets (reason: ${reason}, duration: ${callDurationSec.toFixed(1)}s${isShortCall ? ', SHORT CALL — conversation only' : ''})...`);
      const saveResult = await sheetsClient.appendData(sessionId, extractedData, conversationHistory);
      console.log(`[Server] Successfully saved to Google Sheets`);

      // If saved without a recording URL, store the row location for late recording updates
      if (saveResult && saveResult.rowNumber && !recordingUrl) {
        pendingRecordingSaves.set(sessionId, {
          sheetName: saveResult.sheetName,
          rowNumber: saveResult.rowNumber,
        });
        setTimeout(() => pendingRecordingSaves.delete(sessionId), 5 * 60 * 1000);
      }
    } catch (error) {
      console.error(`[Server] FAILED to save to Google Sheets (continuing cleanup):`, error.message);
      // Continue with cleanup even if Sheets write fails
    }

    // Clear silence timers (with error handling)
    try {
      clearSilenceTimers(sessionId);
    } catch (error) {
      console.error(`[Server] Error clearing silence timers:`, error.message);
    }

    // Clear data dump request flag
    dataDumpRequested.delete(sessionId);
    
    // Clear safety timeout if exists
    const safetyTimeout = dataDumpSafetyTimeouts.get(sessionId);
    if (safetyTimeout) {
      clearTimeout(safetyTimeout);
      dataDumpSafetyTimeouts.delete(sessionId);
    }

    // Disconnect ElevenLabs TTS client (with error handling)
    const elClient = elevenLabsConnections.get(sessionId);
    if (elClient) {
      try {
        elClient.close();
        elevenLabsConnections.delete(sessionId);
      } catch (error) {
        console.error(`[Server] Error closing ElevenLabs client:`, error.message);
      }
    }

    // Disconnect Grok client (with error handling)
    if (grokClient) {
      try {
        grokClient.disconnect();
        grokConnections.delete(sessionId);
      } catch (error) {
        console.error(`[Server] Error disconnecting Grok client:`, error.message);
      }
    }

    // Close client connection after a short delay (let final messages arrive)
    setTimeout(() => {
      try {
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          clientWs.close();
        }
        clientConnections.delete(sessionId);
      } catch (error) {
        console.error(`[Server] Error closing client connection:`, error.message);
      }

      // Clean up session after delay
      setTimeout(() => {
        try {
          sessionManager.deleteSession(sessionId);
        } catch (error) {
          console.error(`[Server] Error deleting session:`, error.message);
        }
      }, 60000);
    }, 2000);

    return extractedData;
    
  } catch (error) {
    // CATASTROPHIC ERROR HANDLER - should never reach here, but just in case
    console.error(`[Server] CRITICAL ERROR in endSession for ${sessionId}:`, error.message);
    console.error(error.stack);
    
    // Return empty data to prevent further errors
    return {
      marketer_id_number: null, firstName: null, lastName: null, phone: null, zipCode: null,
      city: null, streetAddress: null, coOwnerName: null, coOwners: [],
      appointmentDate: null, appointmentTime: null, appointmentConfirmed: false,
      recordingUrl: recordingUrl,
    };
  }
}

/**
 * Clear all silence timeout timers for a session
 */
function clearSilenceTimers(sessionId) {
  const timeoutState = sessionTimeouts.get(sessionId);
  if (timeoutState) {
    if (timeoutState.warningTimer) {
      clearTimeout(timeoutState.warningTimer);
    }
    if (timeoutState.finalTimer) {
      clearTimeout(timeoutState.finalTimer);
    }
    sessionTimeouts.delete(sessionId);
  }
}

/**
 * Start silence timeout monitoring for a web UI session
 * After 30 seconds of no user audio, AI warns the user
 * After another 15 seconds with no response, call is ended
 */
function startSilenceTimeout(sessionId) {
  // Check if feature is enabled
  if (!config.callTimeout.enabled) {
    return;
  }

  // Clear any existing timers
  clearSilenceTimers(sessionId);

  const timeoutState = {
    warningTimer: null,
    finalTimer: null,
    hasWarned: false,
    lastUserAudioTime: Date.now(),
  };

  // Set warning timer (default: 30 seconds)
  timeoutState.warningTimer = setTimeout(() => {
    const grokClient = grokConnections.get(sessionId);
    const clientWs = clientConnections.get(sessionId);
    
    if (!grokClient || !clientWs) return;

    console.log(`[Server ${sessionId}] Silence timeout - sending warning`);
    timeoutState.hasWarned = true;

    // Notify client about the warning
    try {
      clientWs.send(
        JSON.stringify({
          type: 'silence.warning',
          message: 'Are you still there?',
        })
      );
    } catch (error) {
      console.error(`[Server ${sessionId}] Failed to send warning:`, error.message);
    }

    // Send a text prompt through Grok to check if user is still there
    try {
      grokClient.sendTextMessage('user', '...');
    } catch (error) {
      console.error(`[Server ${sessionId}] Failed to trigger AI warning:`, error.message);
    }

    // Set final timeout (default: 15 seconds after warning)
    timeoutState.finalTimer = setTimeout(async () => {
      console.log(`[Server ${sessionId}] No response after warning - ending call`);
      
      // Check if we've already requested a data dump (prevent duplicates)
      if (dataDumpRequested.get(sessionId)) {
        console.log(`[Server ${sessionId}] Data dump already requested, skipping duplicate on silence timeout`);
        return;
      }
      
      // Try to get data from the bot before ending
      const grokConn = grokConnections.get(sessionId);
      if (grokConn && grokConn.isConnected) {
        dataDumpRequested.set(sessionId, true); // Mark as requested
        grokConn.dataDumpMode = true; // Skip farewell wait - call back immediately with data
        console.log(`[Server ${sessionId}] Requesting data dump from AI before ending (silence_timeout)...`);
        try {
          grokConn.sendTextMessage('user', '[SYSTEM] The call has ended due to silence. You MUST call the end_call function RIGHT NOW with all data you have collected so far in collectedData. Use null for any fields not collected. Do NOT speak any words - just call end_call immediately.');
        } catch (error) {
          console.error(`[Server ${sessionId}] Failed to request data dump:`, error.message);
          await endSession(sessionId, 'silence_timeout');
          return;
        }
        // Safety timeout - if AI doesn't call end_call within 5 seconds, force end
        const safetyTimeout = setTimeout(async () => {
          dataDumpSafetyTimeouts.delete(sessionId); // Clean up
          const s = await sessionManager.getSession(sessionId);
          if (s && s.status !== 'completed') {
            console.log(`[Server ${sessionId}] AI did not respond with end_call - forcing session end`);
            await endSession(sessionId, 'silence_timeout');
          }
        }, 5000);
        dataDumpSafetyTimeouts.set(sessionId, safetyTimeout);
      } else {
        await endSession(sessionId, 'silence_timeout');
      }
    }, config.callTimeout.finalTimeMs);

  }, config.callTimeout.warningTimeMs);

  sessionTimeouts.set(sessionId, timeoutState);
}

/**
 * Reset silence timeout when user speaks
 */
function resetSilenceTimeout(sessionId) {
  if (!config.callTimeout.enabled) {
    return;
  }

  const timeoutState = sessionTimeouts.get(sessionId);
  
  // If we already warned and user responded, log it
  if (timeoutState && timeoutState.hasWarned) {
    console.log(`[Server ${sessionId}] User responded after warning - resetting timeout`);
  }
  
  startSilenceTimeout(sessionId);
}

// Initialize Twilio handler with end-session callback and late recording handler
twilioHandler.initialize({
  endSession,
  onRecordingReady: async (sessionId, recordingUrl) => {
    const pending = pendingRecordingSaves.get(sessionId);
    if (pending) {
      pendingRecordingSaves.delete(sessionId);
      console.log(`[Server] Updating late recording URL for session ${sessionId} (row ${pending.rowNumber})`);
      try {
        await sheetsClient.updateRecordingUrl(pending.sheetName, pending.rowNumber, recordingUrl);
      } catch (error) {
        console.error(`[Server] Failed to update late recording URL:`, error.message);
      }
    }
  },
});

// Handle Twilio Media Stream connections
twilioWss.on('connection', (ws, request) => {
  twilioHandler.handleMediaStreamConnection(ws, request);
});

// Handle new WebSocket connections
wss.on('connection', async (clientWs, request) => {
  console.log('[Server] New WebSocket connection');

  // Create new session
  const sessionId = await sessionManager.createSession();

  // Store client connection
  clientConnections.set(sessionId, clientWs);

  // Send session ID to client
  clientWs.send(
    JSON.stringify({
      type: 'session.created',
      sessionId,
    })
  );

  // Create ElevenLabs TTS client for this session (web UI uses PCM 24kHz)
  const elevenLabsClient = new ElevenLabsClient(sessionId, {
    onAudio: (base64Audio) => {
      // Latency tracking: mark first audio chunk sent to user
      const gc = grokConnections.get(sessionId);
      if (gc) gc.markFirstAudioSent();

      // Forward ElevenLabs audio to client for playback
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(
          JSON.stringify({
            type: 'audio',
            data: base64Audio,
          })
        );
      }
    },
    onError: (error) => {
      console.error(`[Server ${sessionId}] ElevenLabs error:`, error.message);
    },
    onReady: () => {
      console.log(`[Server ${sessionId}] ElevenLabs TTS ready (web UI)`);
    },
  }, {
    outputFormat: 'pcm_24000', // PCM 24kHz for web browser playback
  });

  // Store ElevenLabs connection
  elevenLabsConnections.set(sessionId, elevenLabsClient);

  // Create Grok client with callbacks
  const grokClient = new GrokClient(sessionId, {
    onReady: () => {
      clientWs.send(
        JSON.stringify({
          type: 'grok.ready',
          message: 'Connected to Grok AI',
        })
      );
      
      // Start silence timeout monitoring
      startSilenceTimeout(sessionId);
      
      // Trigger the initial greeting - bot speaks first
      console.log(`[Server ${sessionId}] Triggering initial greeting...`);
      grokClient.sendTextMessage('user', '[SYSTEM] The call has just connected. Begin the call now by saying your greeting: "Hello, Stone Home Solutions, what\'s your employee ID?"');
    },

    onTranscript: (role, text) => {
      // Save to session history (for later AI extraction)
      if (role === 'user') {
        sessionManager.addMessage(sessionId, 'user', text);
      } else if (role === 'assistant') {
        sessionManager.addMessage(sessionId, 'assistant', text);
      }

      // Forward transcript to client for display (excluding deltas)
      if (role !== 'assistant_delta') {
        clientWs.send(
          JSON.stringify({
            type: 'transcript',
            role: role === 'assistant_delta' ? 'assistant' : role,
            text,
          })
        );
      }
    },

    // Stream text deltas to ElevenLabs for TTS generation
    onTextDelta: (textChunk) => {
      elevenLabsClient.sendText(textChunk);
    },

    // Text generation complete - flush ElevenLabs to get remaining audio
    onTextDone: (fullText) => {
      elevenLabsClient.flush();
      // Reset silence timer so the user gets a fresh window to respond AFTER
      // the bot finishes speaking. Without this, the timer runs during the bot's
      // own speech and can fire before the user even has a chance to reply.
      resetSilenceTimeout(sessionId);
    },

    onAudioResponse: (base64Audio) => {
      // Legacy: Only fires if Grok is in audio mode (shouldn't happen with text-only)
      // ElevenLabs handles audio generation now
    },

    onUserSpeechStarted: () => {
      // User started speaking - INTERRUPT ElevenLabs and clear frontend audio queue
      // This ensures the bot stops talking immediately when user speaks
      elevenLabsClient.interrupt();
      
      // Tell frontend to clear audio queue (existing interruption behavior)
      clientWs.send(
        JSON.stringify({
          type: 'user.speech.started',
        })
      );
    },

    onUserSpeechStopped: () => {
      // Latency tracking: user finished speaking - timer started in grokClient
      // First audio chunk arrival will be logged by markFirstAudioSent()
    },

    onFunctionCall: async (functionName, args) => {
      // Handle function calls from the AI
      if (functionName === 'end_call') {
        console.log(`[Server] AI called end_call: ${args.reason}`);
        
        // Cancel safety timeout - AI responded successfully
        const safetyTimeout = dataDumpSafetyTimeouts.get(sessionId);
        if (safetyTimeout) {
          clearTimeout(safetyTimeout);
          dataDumpSafetyTimeouts.delete(sessionId);
          console.log(`[Server] Cancelled safety timeout for ${sessionId} - AI responded successfully`);
        }
        
        // Log collected data from the AI (structured JSON - no extra API call needed!)
        const collectedData = args.collectedData || {};
        console.log('\n==================================================');
        console.log('[Server] DATA COLLECTED BY AI (from end_call):');
        console.log('==================================================');
        console.log(JSON.stringify(collectedData, null, 2));
        console.log('==================================================\n');

        // Notify client that AI is ending the call (may be closed if user disconnected)
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          try {
            clientWs.send(
              JSON.stringify({
                type: 'call.ending.ai',
                reason: args.reason,
                collectedData: collectedData,
              })
            );
          } catch (error) {
            console.error(`[Server] Error notifying client of AI end_call:`, error.message);
          }
        }

        // End the session with the pre-extracted data (no API call needed)
        await endSession(sessionId, `ai_${args.reason}`, collectedData);
      }
    },

    onError: (error) => {
      clientWs.send(
        JSON.stringify({
          type: 'error',
          message: error.message,
        })
      );
    },

    onClose: () => {
      clientWs.send(
        JSON.stringify({
          type: 'grok.disconnected',
        })
      );
    },
  });

  // Store Grok connection
  grokConnections.set(sessionId, grokClient);

  // Connect to ElevenLabs TTS first, then Grok
  try {
    await elevenLabsClient.connect();
  } catch (error) {
    console.error(`[Server] Failed to connect to ElevenLabs:`, error.message);
    clientWs.send(
      JSON.stringify({
        type: 'error',
        message: `Failed to connect to ElevenLabs TTS: ${error.message}`,
      })
    );
  }

  // Connect to Grok
  try {
    await grokClient.connect();
  } catch (error) {
    console.error(`[Server] Failed to connect to Grok:`, error.message);
    clientWs.send(
      JSON.stringify({
        type: 'error',
        message: `Failed to connect to Grok AI: ${error.message}`,
      })
    );
  }

  // Handle messages from client
  clientWs.on('message', (message) => {
    try {
      const data = JSON.parse(message);

      switch (data.type) {
        case 'audio':
          // Forward audio to Grok
          if (data.data) {
            // sessionManager.incrementAudioChunks(sessionId); // NOT USED - commented out
            // sessionManager.updateActivity(sessionId); // NOT USED - commented out
            grokClient.sendAudio(data.data);
            
            // Reset silence timeout - user is speaking
            resetSilenceTimeout(sessionId);
          }
          break;

        case 'commit':
          grokClient.commitAudio();
          break;

        case 'cancel':
          grokClient.cancelResponse();
          break;

        case 'end_call':
          // Manual end call from client - try to get data from bot first
          console.log(`[Server] Client requested end call`);
          {
            // Check if we've already requested a data dump (prevent duplicates)
            if (dataDumpRequested.get(sessionId)) {
              console.log(`[Server] Data dump already requested for ${sessionId}, skipping duplicate`);
              break;
            }
            
            const grokConn = grokConnections.get(sessionId);
            if (grokConn && grokConn.isConnected) {
              dataDumpRequested.set(sessionId, true); // Mark as requested
              grokConn.dataDumpMode = true; // Skip farewell wait - call back immediately with data
              console.log(`[Server] Requesting data dump from AI before ending (user_requested)...`);
              try {
                grokConn.sendTextMessage('user', '[SYSTEM] The call has ended. You MUST call the end_call function RIGHT NOW with all data you have collected so far in collectedData. Use null for any fields not collected. Do NOT speak any words - just call end_call immediately.');
              } catch (error) {
                console.error(`[Server] Failed to request data dump:`, error.message);
                endSession(sessionId, 'user_requested');
                break;
              }
              // Safety timeout - if AI doesn't call end_call within 5 seconds, force end
              const safetyTimeout = setTimeout(async () => {
                dataDumpSafetyTimeouts.delete(sessionId); // Clean up
                const s = await sessionManager.getSession(sessionId);
                if (s && s.status !== 'completed') {
                  console.log(`[Server] AI did not respond with end_call - forcing session end`);
                  await endSession(sessionId, 'user_requested');
                }
              }, 5000);
              dataDumpSafetyTimeouts.set(sessionId, safetyTimeout);
            } else {
              endSession(sessionId, 'user_requested');
            }
          }
          break;

        default:
          console.log(`[Server] Unknown message type: ${data.type}`);
      }
    } catch (error) {
      console.error('[Server] Failed to parse client message:', error.message);
    }
  });

  // Handle client disconnect
  clientWs.on('close', async () => {
    console.log(`[Server] Client disconnected: ${sessionId}`);

    // Clear silence timers
    clearSilenceTimers(sessionId);

    // Only process if session hasn't been ended already
    const session = await sessionManager.getSession(sessionId);
    if (session && session.status !== 'completed') {
      // Check if we've already requested a data dump (prevent duplicates)
      if (dataDumpRequested.get(sessionId)) {
        console.log(`[Server] Data dump already requested for ${sessionId}, skipping duplicate on disconnect`);
        return;
      }
      
      // Try to get data from the bot before ending
      const grokConn = grokConnections.get(sessionId);
      if (grokConn && grokConn.isConnected) {
        dataDumpRequested.set(sessionId, true); // Mark as requested
        grokConn.dataDumpMode = true; // Skip farewell wait - call back immediately with data
        console.log(`[Server] Requesting data dump from AI before ending (client_disconnected)...`);
        try {
          grokConn.sendTextMessage('user', '[SYSTEM] The call has ended. You MUST call the end_call function RIGHT NOW with all data you have collected so far in collectedData. Use null for any fields not collected. Do NOT speak any words - just call end_call immediately.');
        } catch (error) {
          console.error(`[Server] Failed to request data dump:`, error.message);
          await endSession(sessionId, 'client_disconnected');
          return;
        }
        // Safety timeout - if AI doesn't call end_call within 5 seconds, force end
        const safetyTimeout = setTimeout(async () => {
          dataDumpSafetyTimeouts.delete(sessionId); // Clean up
          const s = await sessionManager.getSession(sessionId);
          if (s && s.status !== 'completed') {
            console.log(`[Server] AI did not respond with end_call - forcing session end`);
            await endSession(sessionId, 'client_disconnected');
          }
        }, 5000);
        dataDumpSafetyTimeouts.set(sessionId, safetyTimeout);
      } else {
        await endSession(sessionId, 'client_disconnected');
      }
    }
  });

  // Handle errors
  clientWs.on('error', (error) => {
    console.error(`[Server] WebSocket error for ${sessionId}:`, error.message);
  });
});

async function start() {
  console.log('='.repeat(50));
  console.log('Grok Voice Data Collector');
  console.log('='.repeat(50));

  // Check for API key
  if (!config.xai.apiKey) {
    console.warn('\n⚠️  WARNING: XAI_API_KEY not set in .env file');
    console.warn('   The application will not work without a valid API key.\n');
  }

  // Initialize session manager (Redis fallback)
  await sessionManager.initialize();

  // Initialize Google Sheets client
  await sheetsClient.initialize();

  // Start server
  server.listen(config.server.port, () => {
    const publicUrl = config.twilio.publicUrl || `http://localhost:${config.server.port}`;
    
    console.log(`\n🚀 Server running at http://localhost:${config.server.port}`);
    console.log(`\n📋 Usage Options:`);
    console.log(`\n   WEB INTERFACE:`);
    console.log(`   1. Open http://localhost:${config.server.port} in your browser`);
    console.log(`   2. Click "Start Conversation" and allow microphone access`);
    console.log(`   3. Speak to provide your information\n`);
    
    if (config.twilio.accountSid && config.twilio.authToken) {
      console.log(`   TWILIO PHONE CALLS:`);
      console.log(`   1. Call ${config.twilio.phoneNumber || 'your Twilio number'}`);
      console.log(`   2. Speak naturally with the AI assistant`);
      console.log(`   3. Multiple users can call simultaneously\n`);
      console.log(`   TWILIO WEBHOOK URL (configure in Twilio Console):`);
      console.log(`   ${publicUrl}/twilio/voice\n`);
    } else {
      console.log(`   ⚠️  Twilio not configured - add credentials to .env for phone support\n`);
    }
    
    console.log('='.repeat(50));
  });
}

start().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
