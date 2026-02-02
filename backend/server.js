const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const config = require('./config');
const GrokClient = require('./grokClient');
const sessionManager = require('./sessionManager');
const sheetsClient = require('./sheetsClient');
const twilioHandler = require('./twilioHandler');
const audioUtils = require('./audioUtils');
// AI extraction now handled directly by the voice bot via end_call function (no extra API cost)

const app = express();
const server = http.createServer(app);

// WebSocket server for client connections (web UI)
const wss = new WebSocket.Server({ noServer: true });

// WebSocket server for Twilio Media Streams
const twilioWss = new WebSocket.Server({ noServer: true });

// Store active Grok connections and client connections
const grokConnections = new Map();
const clientConnections = new Map();
const twilioConnections = new Map(); // Map of CallSid to WebSocket

// Store silence timeout state for web UI sessions
const sessionTimeouts = new Map(); // sessionId -> { warningTimer, finalTimer, hasWarned, lastUserAudioTime }

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
// UI ENDPOINT - COMMENTED OUT
// app.use(express.static(path.join(__dirname, '../frontend')));

// UI ENDPOINT - COMMENTED OUT
// Health check endpoint
// app.get('/api/health', async (req, res) => {
//   const sessions = await sessionManager.getAllSessions();
//   res.json({
//     status: 'ok',
//     activeSessions: sessions.length,
//     timestamp: new Date().toISOString(),
//   });
// });

// UI ENDPOINT - COMMENTED OUT
// Get session info endpoint
// app.get('/api/session/:sessionId', async (req, res) => {
//   const session = await sessionManager.getSession(req.params.sessionId);
//   if (!session) {
//     return res.status(404).json({ error: 'Session not found' });
//   }
//   res.json(session);
// });

// Twilio Voice Webhook - receives incoming calls
app.post('/twilio/voice', twilioHandler.handleVoiceWebhook);

// Twilio Status Webhook - receives call status updates
app.post('/twilio/status', twilioHandler.handleStatusWebhook);

// Handle WebSocket upgrade for /audio and /twilio/media endpoints
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;
  console.log(`[Server] WebSocket upgrade request received for: ${pathname}`);

  // UI ENDPOINT - COMMENTED OUT
  // if (pathname === '/audio') {
  //   // Web UI connection
  //   console.log(`[Server] Upgrading to WebSocket for web UI connection`);
  //   wss.handleUpgrade(request, socket, head, (ws) => {
  //     wss.emit('connection', ws, request);
  //   });
  // } else
  if (pathname === '/twilio/media') {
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
 * @param {string} dateStr - Date string like "tomorrow", "today", "next Monday", etc.
 * @returns {string} - Formatted date string (e.g., "Monday, February 3, 2026")
 */
function convertToActualDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') {
    return null;
  }

  const now = new Date();
  const chicagoTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
  let targetDate = new Date(chicagoTime);

  const lowerDateStr = dateStr.toLowerCase().trim();

  // Handle "today"
  if (lowerDateStr === 'today') {
    // targetDate is already set to today
  }
  // Handle "tomorrow"
  else if (lowerDateStr === 'tomorrow') {
    targetDate.setDate(targetDate.getDate() + 1);
  }
  // Handle "next [day of week]" or just "[day of week]"
  else if (lowerDateStr.includes('monday') || lowerDateStr.includes('tuesday') || 
           lowerDateStr.includes('wednesday') || lowerDateStr.includes('thursday') ||
           lowerDateStr.includes('friday') || lowerDateStr.includes('saturday') || 
           lowerDateStr.includes('sunday')) {
    
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    let targetDayIndex = -1;
    
    for (let i = 0; i < days.length; i++) {
      if (lowerDateStr.includes(days[i])) {
        targetDayIndex = i;
        break;
      }
    }
    
    if (targetDayIndex !== -1) {
      const currentDayIndex = targetDate.getDay();
      let daysToAdd = targetDayIndex - currentDayIndex;
      
      // If the target day is today or has passed, move to next week
      if (daysToAdd <= 0) {
        daysToAdd += 7;
      }
      
      targetDate.setDate(targetDate.getDate() + daysToAdd);
    }
  }
  // If it's already a formatted date, try to parse it
  else {
    // Try to parse as an actual date
    const parsed = new Date(dateStr);
    if (!isNaN(parsed.getTime())) {
      targetDate = parsed;
    } else {
      // Return the original string if we can't parse it
      return dateStr;
    }
  }

  // Format the date as "MM/DD/YYYY"
  const month = String(targetDate.getMonth() + 1).padStart(2, '0');
  const day = String(targetDate.getDate()).padStart(2, '0');
  const year = targetDate.getFullYear();
  
  return `${month}/${day}/${year}`;
}

/**
 * End session gracefully - use data from AI's end_call function
 * Data extraction is handled directly by the voice bot (no extra API cost)
 * COMPREHENSIVE ERROR HANDLING: Each operation is wrapped to prevent crashes
 */
async function endSession(sessionId, reason = 'manual', preExtractedData = null) {
  console.log(`[Server] Ending session ${sessionId}, reason: ${reason}`);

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
        };
      }
    } else {
      // No data from AI - session ended without proper data collection
      console.log(`[Server] No data from AI end_call - session ended early or manually`);
      extractedData = {
        marketer_id_number: null, firstName: null, lastName: null, phone: null, zipCode: null,
        city: null, streetAddress: null, coOwnerName: null, coOwners: [],
        appointmentDate: null, appointmentTime: null, appointmentConfirmed: false,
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

    // Save to Google Sheets (only if we have meaningful data) - WITH ERROR HANDLING
    const hasData = extractedData && (
      extractedData.firstName || 
      extractedData.phone || 
      extractedData.streetAddress ||
      extractedData.appointmentConfirmed
    );
    
    if (hasData) {
      try {
        console.log(`[Server] Saving session ${sessionId} data to Google Sheets...`);
        console.log(`[Server] Conversation has ${conversationHistory.length} messages`);
        await sheetsClient.appendData(sessionId, extractedData, conversationHistory);
        console.log(`[Server] Successfully saved to Google Sheets (including conversation history)`);
      } catch (error) {
        console.error(`[Server] FAILED to save to Google Sheets (continuing cleanup):`, error.message);
        // Continue with cleanup even if Sheets write fails
      }
    } else {
      console.log(`[Server] Not saving to Sheets - no meaningful data collected`);
    }

    // Clear silence timers (with error handling)
    try {
      clearSilenceTimers(sessionId);
    } catch (error) {
      console.error(`[Server] Error clearing silence timers:`, error.message);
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
      await endSession(sessionId, 'silence_timeout');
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

// Initialize Twilio handler with end-session callback
twilioHandler.initialize({ endSession });

// Handle Twilio Media Stream connections
twilioWss.on('connection', (ws, request) => {
  twilioHandler.handleMediaStreamConnection(ws, request);
});

// UI ENDPOINT - COMMENTED OUT
// Handle new WebSocket connections
// wss.on('connection', async (clientWs, request) => {
//   console.log('[Server] New WebSocket connection');

//   // Create new session
//   const sessionId = await sessionManager.createSession();

//   // Store client connection
//   clientConnections.set(sessionId, clientWs);

//   // Send session ID to client
//   clientWs.send(
//     JSON.stringify({
//       type: 'session.created',
//       sessionId,
//     })
//   );

//   // Create Grok client with callbacks
//   const grokClient = new GrokClient(sessionId, {
//     onReady: () => {
//       clientWs.send(
//         JSON.stringify({
//           type: 'grok.ready',
//           message: 'Connected to Grok AI',
//         })
//       );
      
//       // Start silence timeout monitoring
//       startSilenceTimeout(sessionId);
//     },

//     onTranscript: (role, text) => {
//       // Save to session history (for later AI extraction)
//       if (role === 'user') {
//         sessionManager.addMessage(sessionId, 'user', text);
//       } else if (role === 'assistant') {
//         sessionManager.addMessage(sessionId, 'assistant', text);
//       }

//       // Forward transcript to client for display (excluding deltas)
//       if (role !== 'assistant_delta') {
//         clientWs.send(
//           JSON.stringify({
//             type: 'transcript',
//             role: role === 'assistant_delta' ? 'assistant' : role,
//             text,
//           })
//         );
//       }
//     },

//     onAudioResponse: (base64Audio) => {
//       // Forward audio to client for playback
//       clientWs.send(
//         JSON.stringify({
//           type: 'audio',
//           data: base64Audio,
//         })
//       );
//     },

//     onUserSpeechStarted: () => {
//       // User started speaking - tell frontend to clear audio queue (interruption)
//       clientWs.send(
//         JSON.stringify({
//           type: 'user.speech.started',
//         })
//       );
//     },

//     onFunctionCall: async (functionName, args) => {
//       // Handle function calls from the AI
//       if (functionName === 'end_call') {
//         console.log(`[Server] AI called end_call: ${args.reason}`);
        
//         // Log collected data from the AI (structured JSON - no extra API call needed!)
//         const collectedData = args.collectedData || {};
//         console.log('\n==================================================');
//         console.log('[Server] DATA COLLECTED BY AI (from end_call):');
//         console.log('==================================================');
//         console.log(JSON.stringify(collectedData, null, 2));
//         console.log('==================================================\n');

//         // Notify client that AI is ending the call
//         clientWs.send(
//           JSON.stringify({
//             type: 'call.ending.ai',
//             reason: args.reason,
//             collectedData: collectedData,
//           })
//         );

//         // Add a delay to allow the goodbye message to be spoken before disconnecting
//         console.log(`[Server] end_call received, waiting 4 seconds for goodbye message to complete...`);
//         setTimeout(async () => {
//           // End the session with the pre-extracted data (no API call needed)
//           await endSession(sessionId, `ai_${args.reason}`, collectedData);
//         }, 4000); // 4 second delay to allow audio to finish
//       }
//     },

//     onError: (error) => {
//       clientWs.send(
//         JSON.stringify({
//           type: 'error',
//           message: error.message,
//         })
//       );
//     },

//     onClose: () => {
//       clientWs.send(
//         JSON.stringify({
//           type: 'grok.disconnected',
//         })
//       );
//     },
//   });

//   // Store Grok connection
//   grokConnections.set(sessionId, grokClient);

//   // Connect to Grok
//   try {
//     await grokClient.connect();
//   } catch (error) {
//     console.error(`[Server] Failed to connect to Grok:`, error.message);
//     clientWs.send(
//       JSON.stringify({
//         type: 'error',
//         message: `Failed to connect to Grok AI: ${error.message}`,
//       })
//     );
//   }

//   // Handle messages from client
//   clientWs.on('message', (message) => {
//     try {
//       const data = JSON.parse(message);

//       switch (data.type) {
//         case 'audio':
//           // Forward audio to Grok
//           if (data.data) {
//             // sessionManager.incrementAudioChunks(sessionId); // NOT USED - commented out
//             // sessionManager.updateActivity(sessionId); // NOT USED - commented out
//             grokClient.sendAudio(data.data);
            
//             // Reset silence timeout - user is speaking
//             resetSilenceTimeout(sessionId);
//           }
//           break;

//         case 'commit':
//           grokClient.commitAudio();
//           break;

//         case 'cancel':
//           grokClient.cancelResponse();
//           break;

//         case 'end_call':
//           // Manual end call from client
//           console.log(`[Server] Client requested end call`);
//           endSession(sessionId, 'user_requested');
//           break;

//         default:
//           console.log(`[Server] Unknown message type: ${data.type}`);
//       }
//     } catch (error) {
//       console.error('[Server] Failed to parse client message:', error.message);
//     }
//   });

//   // Handle client disconnect
//   clientWs.on('close', async () => {
//     console.log(`[Server] Client disconnected: ${sessionId}`);

//     // Clear silence timers
//     clearSilenceTimers(sessionId);

//     // Only process if session hasn't been ended already
//     const session = await sessionManager.getSession(sessionId);
//     if (session && session.status !== 'completed') {
//       await endSession(sessionId, 'client_disconnected');
//     }
//   });

//   // Handle errors
//   clientWs.on('error', (error) => {
//     console.error(`[Server] WebSocket error for ${sessionId}:`, error.message);
//   });
// });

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
    // WEB INTERFACE - DISABLED
    // console.log(`\n   WEB INTERFACE:`);
    // console.log(`   1. Open http://localhost:${config.server.port} in your browser`);
    // console.log(`   2. Click "Start Conversation" and allow microphone access`);
    // console.log(`   3. Speak to provide your information\n`);
    
    if (config.twilio.accountSid && config.twilio.authToken) {
      console.log(`\n   TWILIO PHONE CALLS ONLY:`);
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
