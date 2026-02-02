const WebSocket = require('ws');
const twilio = require('twilio');

const config = require('./config');
const GrokClient = require('./grokClient');
const sessionManager = require('./sessionManager');

const activeStreams = new Map(); // streamSid -> state
const callSessions = new Map(); // callSid -> sessionId

let endSessionHandler = null;

function initialize({ endSession } = {}) {
  endSessionHandler = endSession || null;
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

/**
 * Send audio to Twilio - Direct passthrough (NO CONVERSION!)
 * Since we configured Grok to use native μ-law @ 8kHz format,
 * we can send the audio directly to Twilio without any conversion.
 * This dramatically reduces latency and improves audio quality.
 */
function sendAudioToTwilio(state, mulawBase64) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN || !state.streamSid) {
    return;
  }

  try {
    // Direct passthrough - no conversion needed!
    // Grok sends μ-law @ 8kHz, Twilio expects μ-law @ 8kHz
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
    isGrokReady: false,
    ended: false,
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

        // Initialize Grok client with Twilio-specific audio configuration
        // Use native μ-law (PCMU) format @ 8kHz for zero-conversion passthrough
        state.grokClient = new GrokClient(
          state.sessionId,
          {
            onReady: () => {
              state.isGrokReady = true;
              console.log(`[Twilio ${state.callSid}] Grok ready with native μ-law audio`);
            },
            onTranscript: (role, text) => {
              if (role === 'user' || role === 'assistant') {
                sessionManager.addMessage(state.sessionId, role, text);
              }
            },
            onAudioResponse: (base64Audio) => {
              // Direct passthrough - Grok sends μ-law, Twilio expects μ-law
              sendAudioToTwilio(state, base64Audio);
            },
            onUserSpeechStarted: () => {
              // Twilio doesn't support interruption on the stream level
              // The server-side VAD handles this automatically
            },
            onFunctionCall: async (functionName, args) => {
              if (functionName === 'end_call') {
                await cleanupCall(state.callSid, `ai_${args.reason}`, args.collectedData);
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
            // Pass Twilio audio configuration to use native μ-law format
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

async function cleanupCall(callSid, reason, collectedData = null) {
  if (!callSid) return;

  const sessionId = callSessions.get(callSid);
  const streamState = Array.from(activeStreams.values()).find((state) => state.callSid === callSid);

  if (streamState && !streamState.ended) {
    streamState.ended = true;
    if (streamState.grokClient) {
      streamState.grokClient.disconnect();
    }
    if (streamState.ws && streamState.ws.readyState === WebSocket.OPEN) {
      streamState.ws.close();
    }
  }

  if (streamState?.streamSid) {
    activeStreams.delete(streamState.streamSid);
  }
  callSessions.delete(callSid);

  if (endSessionHandler && sessionId) {
    await endSessionHandler(sessionId, reason, collectedData);
  }
}

module.exports = {
  initialize,
  handleVoiceWebhook,
  handleStatusWebhook,
  handleMediaStreamConnection,
};
