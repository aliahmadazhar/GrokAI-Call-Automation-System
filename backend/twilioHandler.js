const WebSocket = require('ws');
const twilio = require('twilio');

const config = require('./config');
const GrokClient = require('./grokClient');
const ElevenLabsClient = require('./elevenLabsClient');
const sessionManager = require('./sessionManager');

const activeStreams = new Map(); // streamSid -> state
const callSessions = new Map(); // callSid -> sessionId
const safetyTimeouts = new Map(); // callSid -> timeoutId (for cancelling when AI responds)
const callRecordings = new Map(); // callSid -> recordingUrl
const silenceTimeouts = new Map(); // callSid -> { warningTimer, finalTimer, hasWarned }
const pendingRecordingCallbacks = new Map(); // callSid -> sessionId (for late recording URLs)

let endSessionHandler = null;
let onRecordingReadyHandler = null;
let twilioClient = null;

function initialize({ endSession, onRecordingReady } = {}) {
  endSessionHandler = endSession || null;
  onRecordingReadyHandler = onRecordingReady || null;
  if (config.twilio.accountSid && config.twilio.authToken) {
    twilioClient = twilio(config.twilio.accountSid, config.twilio.authToken);
  }
}

function getPublicUrl(req) {
  if (config.twilio.publicUrl) {
    return config.twilio.publicUrl.replace(/\/$/, '');
  }

  const forwardedProto = req.headers['x-forwarded-proto'];
  const protocol = forwardedProto ? forwardedProto.split(',')[0].trim() : 'http';
  return `${protocol}://${req.headers.host}`;
}

function getStreamUrl(req) {
  const publicUrl = getPublicUrl(req);
  if (publicUrl.startsWith('https://')) {
    return `wss://${publicUrl.slice('https://'.length)}/twilio/media`;
  }
  if (publicUrl.startsWith('http://')) {
    return `ws://${publicUrl.slice('http://'.length)}/twilio/media`;
  }
  if (publicUrl.startsWith('wss://') || publicUrl.startsWith('ws://')) {
    return `${publicUrl}/twilio/media`;
  }
  return `wss://${publicUrl.replace(/^\/*/, '')}/twilio/media`;
}

function generateTwiML(req) {
  const streamUrl = getStreamUrl(req);
  
  const response = new twilio.twiml.VoiceResponse();
  
  const connect = response.connect();
  const stream = connect.stream({
    url: streamUrl,
    track: 'inbound_track',
  });

  const { From, To, CallSid } = req.body || {};
  if (From) stream.parameter({ name: 'From', value: From });
  if (To) stream.parameter({ name: 'To', value: To });
  if (CallSid) stream.parameter({ name: 'CallSid', value: CallSid });

  return response.toString();
}

function handleVoiceWebhook(req, res) {
  try {
    const twiml = generateTwiML(req);
    const { CallSid, From, To } = req.body || {};
    console.log(`[Twilio] Voice webhook: CallSid=${CallSid || 'unknown'} From=${From || 'unknown'} To=${To || 'unknown'}`);
    res.type('text/xml').send(twiml);
  } catch (error) {
    console.error('[Twilio] Failed to generate TwiML:', error.message);
    res.status(500).send('TwiML Error');
  }
}

async function handleStatusWebhook(req, res) {
  const { CallSid, CallStatus } = req.body || {};
  if (CallSid && CallStatus) {
    console.log(`[Twilio] Call status update: ${CallSid} -> ${CallStatus}`);
    if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(CallStatus)) {
      await cleanupCall(CallSid, `status_${CallStatus}`);
    }
  }
  res.sendStatus(200);
}

async function handleRecordingWebhook(req, res) {
  const { CallSid, RecordingUrl, RecordingSid, RecordingStatus } = req.body || {};
  
  if (CallSid && RecordingUrl && RecordingStatus === 'completed') {
    console.log(`[Twilio] Recording completed for ${CallSid}: ${RecordingUrl}`);
    
    // Build a proxy URL so the link works without Twilio auth credentials
    const publicUrl = (config.twilio.publicUrl || '').replace(/\/$/, '');
    const accessibleUrl = publicUrl
      ? `${publicUrl}/api/recording/${RecordingSid}`
      : `${RecordingUrl}.mp3`;

    callRecordings.set(CallSid, accessibleUrl);
    
    // If the call session still exists, update it with recording URL
    const sessionId = callSessions.get(CallSid);
    if (sessionId) {
      const streamState = Array.from(activeStreams.values()).find((state) => state.callSid === CallSid);
      if (streamState) {
        streamState.recordingUrl = accessibleUrl;
      }
    }

    // If the session already saved to sheets without a recording URL, update it now
    const pendingSessionId = pendingRecordingCallbacks.get(CallSid);
    if (pendingSessionId && onRecordingReadyHandler) {
      console.log(`[Twilio ${CallSid}] Late recording URL arrived - updating sheet`);
      pendingRecordingCallbacks.delete(CallSid);
      callRecordings.delete(CallSid);
      try {
        await onRecordingReadyHandler(pendingSessionId, accessibleUrl);
      } catch (error) {
        console.error(`[Twilio ${CallSid}] Failed to update late recording URL:`, error.message);
      }
    }
  }
  
  res.sendStatus(200);
}

/**
 * Send audio to Twilio - Direct passthrough (NO CONVERSION!)
 * ElevenLabs outputs native μ-law @ 8kHz (ulaw_8000 format),
 * which Twilio expects natively. Zero conversion needed.
 */
function sendAudioToTwilio(state, mulawBase64) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN || !state.streamSid) {
    return;
  }

  try {
    // Direct passthrough - no conversion needed!
    // ElevenLabs sends μ-law @ 8kHz, Twilio expects μ-law @ 8kHz
    state.ws.send(
      JSON.stringify({
        event: 'media',
        streamSid: state.streamSid,
        media: { payload: mulawBase64 },
      })
    );
  } catch (error) {
    console.error(`[Twilio ${state.callSid || 'unknown'}] Failed to send audio:`, error.message);
  }
}

/**
 * Clear Twilio's audio buffer - used for interruption handling
 * Sends a 'clear' event to stop playback of any buffered audio
 */

function clearTwilioAudio(state) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN || !state.streamSid) {
    return;
  }
  try {
    state.ws.send(
      JSON.stringify({
        event: 'clear',
        streamSid: state.streamSid,
      })
    );
  } catch (error) {
    console.error(`[Twilio ${state.callSid || 'unknown'}] Failed to clear audio:`, error.message);
  }
}
/**
 * Clear all silence timeout timers for a Twilio call
 */

function clearSilenceTimers(callSid) {
  const timeoutState = silenceTimeouts.get(callSid);
  if (timeoutState) {
    if (timeoutState.warningTimer) clearTimeout(timeoutState.warningTimer);
    if (timeoutState.finalTimer) clearTimeout(timeoutState.finalTimer);
    silenceTimeouts.delete(callSid);
  }
}

/**
 * Start silence timeout monitoring for a Twilio call.
 * Uses Grok VAD events (speech_started) to reset, since Twilio streams
 * audio continuously (raw media events can't indicate real speech).
 */
function startSilenceTimeout(callSid, state) {
  if (!config.callTimeout.enabled) return;

  clearSilenceTimers(callSid);

  const timeoutState = {
    warningTimer: null,
    finalTimer: null,
    hasWarned: false,
  };

  timeoutState.warningTimer = setTimeout(() => {
    if (!state.grokClient || state.ended) return;

    console.log(`[Twilio ${callSid}] Silence timeout - sending warning`);
    timeoutState.hasWarned = true;

    try {
      state.grokClient.sendTextMessage('user', '...');
    } catch (error) {
      console.error(`[Twilio ${callSid}] Failed to trigger AI warning:`, error.message);
    }

    timeoutState.finalTimer = setTimeout(async () => {
      console.log(`[Twilio ${callSid}] No response after warning - ending call`);
      await cleanupCall(callSid, 'silence_timeout');
    }, config.callTimeout.finalTimeMs);

  }, config.callTimeout.warningTimeMs);

  silenceTimeouts.set(callSid, timeoutState);
}

/**
 * Reset silence timeout when user speaks (triggered by Grok VAD).
 * Skips reset if the call is already ending (data dump requested or ended).
 */
function resetSilenceTimeout(callSid, state) {
  if (!config.callTimeout.enabled) return;
  if (state.ended || state.dataDumpRequested) return;

  const timeoutState = silenceTimeouts.get(callSid);
  if (timeoutState && timeoutState.hasWarned) {
    console.log(`[Twilio ${callSid}] User responded after warning - resetting timeout`);
  }

  startSilenceTimeout(callSid, state);
}

async function handleMediaStreamConnection(ws) {
  console.log('[Twilio] Media stream connected');
  const state = {
    ws,
    streamSid: null,
    callSid: null,
    from: null,
    to: null,
    sessionId: null,
    grokClient: null,
    elevenLabsClient: null,
    isGrokReady: false,
    ended: false,
    dataDumpRequested: false,
  };

  ws.on('message', async (rawMessage) => {
    let data;
    try {
      data = JSON.parse(rawMessage.toString());
    } catch (error) {
      console.error('[Twilio] Failed to parse WebSocket message:', error.message);
      return;
    }

    switch (data.event) {
      case 'start': {
        const startData = data.start || {};
        const custom = startData.customParameters || {};

        state.streamSid = data.streamSid || startData.streamSid || state.streamSid;
        state.callSid = startData.callSid || custom.CallSid || state.callSid;
        state.from = custom.From || startData.from || state.from;
        state.to = custom.To || startData.to || state.to;

        if (state.streamSid) {
          activeStreams.set(state.streamSid, state);
        }

        state.sessionId = await sessionManager.createSession();
        if (state.callSid) {
          callSessions.set(state.callSid, state.sessionId);
        }

        // Start call recording via REST API (non-blocking, runs in background)
        if (twilioClient && state.callSid) {
          const publicUrl = config.twilio.publicUrl || '';
          twilioClient.calls(state.callSid).recordings
            .create({
              recordingStatusCallback: `${publicUrl}/twilio/recording`,
              recordingStatusCallbackEvent: ['completed'],
              recordingStatusCallbackMethod: 'POST',
            })
            .then((recording) => {
              console.log(`[Twilio ${state.callSid}] Recording started: ${recording.sid}`);
            })
            .catch((err) => {
              console.error(`[Twilio ${state.callSid}] Failed to start recording:`, err.message);
            });
        }

        // Initialize ElevenLabs TTS client for Twilio (native μ-law @ 8kHz output)
        state.elevenLabsClient = new ElevenLabsClient(
          state.sessionId,
          {
            onAudio: (base64Audio) => {
              // Latency tracking: mark first audio chunk sent to Twilio
              if (state.grokClient) state.grokClient.markFirstAudioSent();

              // Direct passthrough - ElevenLabs sends μ-law @ 8kHz, Twilio expects μ-law @ 8kHz
              sendAudioToTwilio(state, base64Audio);
            },
            onError: (error) => {
              console.error(`[Twilio ${state.callSid}] ElevenLabs error:`, error.message);
            },
            onReady: () => {
              console.log(`[Twilio ${state.callSid}] ElevenLabs TTS ready (ulaw_8000)`);
            },
          },
          {
            outputFormat: 'ulaw_8000', // Native Twilio format - zero conversion!
          }
        );

        // Connect ElevenLabs first
        try {
          await state.elevenLabsClient.connect();
        } catch (error) {
          console.error(`[Twilio ${state.callSid}] Failed to connect to ElevenLabs:`, error.message);
        }

        // Initialize Grok client with Twilio-specific audio configuration
        // Audio input: μ-law (PCMU) format @ 8kHz (for user speech + VAD)
        // Audio output: TEXT ONLY (ElevenLabs handles voice generation)
        state.grokClient = new GrokClient(
          state.sessionId,
          {
            onReady: () => {
              state.isGrokReady = true;
              console.log(`[Twilio ${state.callSid}] Grok ready (text-only output, ElevenLabs TTS)`);
              
              startSilenceTimeout(state.callSid, state);
              
              // Trigger the initial greeting - bot speaks first
              console.log(`[Twilio ${state.callSid}] Triggering initial greeting...`);
              state.grokClient.sendTextMessage('user', '[SYSTEM] The call has just connected. Begin the call now by saying your greeting: "Hello, Stone Home Solutions, what\'s your employee ID?"');
            },
            onTranscript: (role, text) => {
              if (role === 'user' || role === 'assistant') {
                sessionManager.addMessage(state.sessionId, role, text);
              }
            },
            // Stream text deltas to ElevenLabs for TTS generation
            onTextDelta: (textChunk) => {
              if (state.elevenLabsClient) {
                state.elevenLabsClient.sendText(textChunk);
              }
            },
            // Text generation complete - flush ElevenLabs to get remaining audio
            onTextDone: (fullText) => {
              if (state.elevenLabsClient) {
                state.elevenLabsClient.flush();
              }
              // Reset silence timer so the user gets a fresh window to respond AFTER
              // the bot finishes speaking. Without this, the timer runs during the bot's
              // own speech and can fire before the user even has a chance to reply.
              resetSilenceTimeout(state.callSid, state);
            },
            onAudioResponse: (base64Audio) => {
              // Legacy: Only fires if Grok is in audio mode (shouldn't happen with text-only)
            },
            onUserSpeechStarted: () => {
              // INTERRUPTION HANDLING: User started speaking while bot is talking
              // 1. Interrupt ElevenLabs - stop generating audio immediately
              if (state.elevenLabsClient) {
                state.elevenLabsClient.interrupt();
              }
              // 2. Clear Twilio's audio buffer - stop playing buffered audio
              clearTwilioAudio(state);
              // 3. Reset silence timeout - user is speaking (Grok VAD detected speech)
              resetSilenceTimeout(state.callSid, state);
            },
            onUserSpeechStopped: () => {
              // Latency tracking: user finished speaking - timer started in grokClient
            },
            onFunctionCall: async (functionName, args) => {
              if (functionName === 'end_call') {
                console.log(`[Twilio ${state.callSid}] AI called end_call: ${args.reason}`);
                
                // Cancel safety timeout - AI responded successfully
                const safetyTimeout = safetyTimeouts.get(state.callSid);
                if (safetyTimeout) {
                  clearTimeout(safetyTimeout);
                  safetyTimeouts.delete(state.callSid);
                  console.log(`[Twilio ${state.callSid}] Cancelled safety timeout - AI responded successfully`);
                }
                
                // Log collected data from the AI (structured JSON)
                const collectedData = args.collectedData || {};
                console.log('\n==================================================');
                console.log(`[Twilio ${state.callSid}] DATA COLLECTED BY AI (from end_call):`);
                console.log('==================================================');
                console.log(JSON.stringify(collectedData, null, 2));
                console.log('==================================================\n');
                
                await cleanupCall(state.callSid, `ai_${args.reason}`, collectedData);
              }
            },
            onError: (error) => {
              console.error(`[Twilio ${state.callSid}] Grok error:`, error.message);
            },
            onClose: () => {
              console.log(`[Twilio ${state.callSid}] Grok disconnected`);
            },
          },
          {
            // Pass Twilio audio configuration for INPUT (user's voice)
            audioFormat: config.twilioAudio,
          }
        );

        try {
          await state.grokClient.connect();
        } catch (error) {
          console.error(`[Twilio ${state.callSid}] Failed to connect to Grok:`, error.message);
        }

        console.log(`[Twilio ${state.callSid}] Stream started`);
        break;
      }
      case 'media': {
        if (!state.sessionId || !state.grokClient || !state.isGrokReady) {
          return;
        }

        if (data.media?.payload) {
          try {
            // Direct passthrough - NO CONVERSION!
            // Twilio sends μ-law @ 8kHz, Grok expects μ-law @ 8kHz
            // This eliminates conversion overhead and reduces latency
            state.grokClient.sendAudio(data.media.payload);

            // sessionManager.incrementAudioChunks(state.sessionId);
            // sessionManager.updateActivity(state.sessionId);
          } catch (error) {
            console.error(`[Twilio ${state.callSid}] Audio processing error:`, error.message);
          }
        }
        break;
      }
      case 'stop': {
        await cleanupCall(state.callSid, 'stream_stopped');
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', async () => {
    await cleanupCall(state.callSid, 'socket_closed');
  });

  ws.on('error', (error) => {
    console.error(`[Twilio ${state.callSid || 'unknown'}] WebSocket error:`, error.message);
  });
}

async function handlePostSaveRecording(callSid, sessionId, recordingUrl) {
  if (recordingUrl || !callSid) {
    callRecordings.delete(callSid);
    return;
  }

  // Check if the recording URL arrived while endSession was saving to sheets
  const lateUrl = callRecordings.get(callSid);
  if (lateUrl && onRecordingReadyHandler) {
    console.log(`[Twilio ${callSid}] Recording arrived during save - updating sheet`);
    callRecordings.delete(callSid);
    try {
      await onRecordingReadyHandler(sessionId, lateUrl);
    } catch (e) {
      console.error(`[Twilio ${callSid}] Failed to update late recording:`, e.message);
    }
    return;
  }

  // Recording hasn't arrived yet - register for late callback from webhook
  pendingRecordingCallbacks.set(callSid, sessionId);
  setTimeout(() => {
    pendingRecordingCallbacks.delete(callSid);
    callRecordings.delete(callSid);
  }, 5 * 60 * 1000);
}

async function cleanupCall(callSid, reason, collectedData = null) {
  if (!callSid) return;

  const sessionId = callSessions.get(callSid);
  const streamState = Array.from(activeStreams.values()).find((state) => state.callSid === callSid);

  if (!streamState || streamState.ended) return;

  // Get recording URL if available
  const recordingUrl = callRecordings.get(callSid) || streamState?.recordingUrl || null;

  // If we already have collected data (from AI end_call), proceed with full cleanup
  if (collectedData) {
    streamState.ended = true;
    
    // Clear safety timeout if exists
    const safetyTimeout = safetyTimeouts.get(callSid);
    if (safetyTimeout) {
      clearTimeout(safetyTimeout);
      safetyTimeouts.delete(callSid);
    }
    
    clearSilenceTimers(callSid);
    
    if (streamState.elevenLabsClient) {
      try { streamState.elevenLabsClient.close(); } catch (e) { console.error(`[Twilio ${callSid}] Error closing ElevenLabs:`, e.message); }
    }
    if (streamState.grokClient) {
      try { streamState.grokClient.disconnect(); } catch (e) { console.error(`[Twilio ${callSid}] Error disconnecting Grok:`, e.message); }
    }
    if (streamState.ws && streamState.ws.readyState === WebSocket.OPEN) {
      try { streamState.ws.close(); } catch (e) { console.error(`[Twilio ${callSid}] Error closing WebSocket:`, e.message); }
    }
    if (streamState?.streamSid) {
      activeStreams.delete(streamState.streamSid);
    }
    callSessions.delete(callSid);
    if (endSessionHandler && sessionId) {
      await endSessionHandler(sessionId, reason, collectedData, recordingUrl);
    }
    await handlePostSaveRecording(callSid, sessionId, recordingUrl);
    return;
  }

  // No collected data - check if we already requested a data dump (prevent duplicate requests)
  if (streamState.dataDumpRequested) {
    console.log(`[Twilio ${callSid}] Data dump already requested, skipping duplicate (reason: ${reason})`);
    return;
  }

  // Try to request data dump from bot before ending
  if (streamState.grokClient && streamState.grokClient.isConnected) {
    streamState.dataDumpRequested = true;
    streamState.grokClient.dataDumpMode = true; // Skip farewell wait - return data immediately
    clearSilenceTimers(callSid);
    console.log(`[Twilio ${callSid}] Requesting data dump from AI before cleanup (reason: ${reason})...`);
    try {
      streamState.grokClient.sendTextMessage('user', '[SYSTEM] The call has ended. You MUST call the end_call function RIGHT NOW with all data you have collected so far in collectedData. Use null for any fields not collected. Do NOT speak any words - just call end_call immediately.');
    } catch (error) {
      console.error(`[Twilio ${callSid}] Failed to request data dump:`, error.message);
      // Data dump request failed - force cleanup now
      streamState.ended = true;
      clearSilenceTimers(callSid);
      if (streamState.elevenLabsClient) streamState.elevenLabsClient.close();
      if (streamState.grokClient) streamState.grokClient.disconnect();
      if (streamState.ws && streamState.ws.readyState === WebSocket.OPEN) streamState.ws.close();
      if (streamState?.streamSid) activeStreams.delete(streamState.streamSid);
      callSessions.delete(callSid);
      if (endSessionHandler && sessionId) {
        await endSessionHandler(sessionId, reason, null, recordingUrl);
      }
      await handlePostSaveRecording(callSid, sessionId, recordingUrl);
      return;
    }

    // Safety timeout - if AI doesn't call end_call within 5 seconds, force cleanup
    const timeoutId = setTimeout(async () => {
      safetyTimeouts.delete(callSid);
      if (!streamState.ended) {
        console.log(`[Twilio ${callSid}] AI did not respond with end_call - forcing cleanup`);
        streamState.ended = true;
        clearSilenceTimers(callSid);
        if (streamState.elevenLabsClient) streamState.elevenLabsClient.close();
        if (streamState.grokClient) streamState.grokClient.disconnect();
        if (streamState.ws && streamState.ws.readyState === WebSocket.OPEN) streamState.ws.close();
        if (streamState?.streamSid) activeStreams.delete(streamState.streamSid);
        callSessions.delete(callSid);
        if (endSessionHandler && sessionId) {
          await endSessionHandler(sessionId, reason, null, recordingUrl);
        }
        await handlePostSaveRecording(callSid, sessionId, recordingUrl);
      }
    }, 5000);
    safetyTimeouts.set(callSid, timeoutId);
    return;
  }

  // Grok not connected - proceed with normal cleanup
  streamState.ended = true;
  
  // Clear safety timeout if exists
  const safetyTimeout = safetyTimeouts.get(callSid);
  if (safetyTimeout) {
    clearTimeout(safetyTimeout);
    safetyTimeouts.delete(callSid);
  }
  
  clearSilenceTimers(callSid);
  
  if (streamState.elevenLabsClient) streamState.elevenLabsClient.close();
  if (streamState.grokClient) streamState.grokClient.disconnect();
  if (streamState.ws && streamState.ws.readyState === WebSocket.OPEN) streamState.ws.close();
  if (streamState?.streamSid) activeStreams.delete(streamState.streamSid);
  callSessions.delete(callSid);
  if (endSessionHandler && sessionId) {
    await endSessionHandler(sessionId, reason, null, recordingUrl);
  }
  await handlePostSaveRecording(callSid, sessionId, recordingUrl);
}

module.exports = {
  initialize,
  handleVoiceWebhook,
  handleStatusWebhook,
  handleRecordingWebhook,
  handleMediaStreamConnection,
};
