const WebSocket = require('ws');
const config = require('./config');

/**
 * ElevenLabs Streaming TTS Client
 * 
 * Manages a SINGLE persistent WebSocket connection to ElevenLabs' text-to-speech
 * streaming API per session. Reuses the connection across multiple Grok responses
 * to minimize credit usage and latency.
 * 
 * Supports two output formats:
 *   - 'ulaw_8000' for Twilio (native mu-law passthrough, zero conversion)
 *   - 'pcm_24000' for web UI browsers
 * 
 * KEY DESIGN DECISIONS (based on ElevenLabs official docs):
 *   - One WebSocket per session (NOT per response)
 *   - Text deltas are buffered and sent in chunks for better audio quality
 *   - `flush: true` is used at end of each Grok response to force-generate remaining text
 *   - Interruptions use `flush: true` + discard flag (NOT EOS which kills the connection)
 *   - EOS (empty string "") is ONLY sent when permanently closing the session
 *   - Keep-alive spaces (" ") are sent to prevent the 180s inactivity timeout
 */
class ElevenLabsClient {
  /**
   * @param {string} sessionId - Session identifier for logging
   * @param {Object} callbacks
   * @param {Function} callbacks.onAudio - Called with base64 audio chunk
   * @param {Function} callbacks.onError - Called with Error object
   * @param {Function} callbacks.onReady - Called when WebSocket is connected and ready
   * @param {Object} options
   * @param {string} options.outputFormat - 'ulaw_8000' for Twilio or 'pcm_24000' for web
   */
  constructor(sessionId, callbacks = {}, options = {}) {
    this.sessionId = sessionId;
    this.ws = null;
    this.isConnected = false;
    this.isInitialized = false;  // Whether we've sent the BOS (voice settings) message
    this.interrupted = false;    // Whether current generation was interrupted (discard audio)
    this.outputFormat = options.outputFormat || 'ulaw_8000';
    this.closed = false;         // Permanently closed (session ended)
    this.keepAliveInterval = null;

    // Text buffering - TWO-PHASE strategy for latency vs quality
    //
    // PHASE 1 (first chunk of response): AGGRESSIVE - send ASAP
    //   Get the first few words to ElevenLabs as fast as possible so the user
    //   hears something quickly. Even a short phrase like "Okay great," is enough.
    //   Target: send within ~100ms / 25 chars, whichever comes first.
    //
    // PHASE 2 (subsequent chunks): NATURAL BOUNDARIES
    //   After the first chunk is sent, buffer until commas/periods for better prosody.
    //   ElevenLabs is already generating audio from phase 1, so we have time.
    //
    this.textBuffer = '';
    this.flushTimer = null;
    this.isFirstChunk = true;          // Reset per response (cleared on interrupt/flush)
    this.firstChunkMinChars = 25;      // Phase 1: send after ~5-6 words (increased for better prosody)
    this.firstChunkMaxWaitMs = 150;    // Phase 1: base wait time (multiplied by 2.5 for short questions = 250ms)
    this.bufferFlushIntervalMs = 200;  // Phase 2: safety timer for natural boundaries
    this.bufferMinChars = 100;         // Phase 2: force-send if no boundary found
    // Regex to detect natural speech boundaries for chunking
    // Matches: sentence endings (.!?), clause boundaries (,;:—), or after closing quotes
    this.sentenceBoundaryRegex = /[.!?]+["'\u201D\u2019)]*\s|[,;:\u2014]\s|(?<=[.!?]["'\u201D\u2019)]*)\s/;

    this.callbacks = {
      onAudio: callbacks.onAudio || (() => {}),
      onError: callbacks.onError || (() => {}),
      onReady: callbacks.onReady || (() => {}),
    };
  }

  /**
   * Connect to ElevenLabs WebSocket streaming API
   */
  async connect() {
    if (this.closed) return;
    if (this.isConnected) return; // Already connected

    const elConfig = config.elevenLabs;
    if (!elConfig || !elConfig.apiKey) {
      const error = new Error('ELEVENLABS_API_KEY not configured. Please add your API key to .env file.');
      console.error(`[ElevenLabs ${this.sessionId}]`, error.message);
      this.callbacks.onError(error);
      return;
    }

    const voiceId = elConfig.voiceId;
    const modelId = elConfig.model;

    // Build WebSocket URL
    // auto_mode=true: Lets ElevenLabs decide optimal chunk boundaries for audio generation.
    // Pacing consistency is handled by voice settings (high stability=0.75) and our
    // sentence-level buffering, NOT by chunk_length_schedule restrictions.
    const wsUrl = `wss://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream-input`
      + `?model_id=${modelId}`
      + `&output_format=${this.outputFormat}`
      + `&auto_mode=true`
      + `&inactivity_timeout=180`; // 3 minutes (max) before auto-close

    console.log(`[ElevenLabs ${this.sessionId}] Connecting to WebSocket (format: ${this.outputFormat})...`);

    return new Promise((resolve, reject) => {
      try {
        this.ws = new WebSocket(wsUrl, {
          headers: {
            'xi-api-key': elConfig.apiKey,
          },
        });

        const connectionTimeout = setTimeout(() => {
          if (!this.isConnected) {
            console.error(`[ElevenLabs ${this.sessionId}] Connection timeout`);
            if (this.ws) this.ws.close();
            const error = new Error('ElevenLabs connection timeout');
            this.callbacks.onError(error);
            reject(error);
          }
        }, 10000);

        this.ws.on('open', () => {
          clearTimeout(connectionTimeout);
          this.isConnected = true;
          this.interrupted = false;
          console.log(`[ElevenLabs ${this.sessionId}] WebSocket connected`);

          // Send BOS (beginning of stream) with voice settings immediately
          this._sendBOS();

          // Start keep-alive interval to prevent inactivity timeout
          // Docs say: "send a single space character to keep the connection open"
          this._startKeepAlive();

          this.callbacks.onReady();
          resolve(true);
        });

        this.ws.on('message', (rawData) => {
          this._handleMessage(rawData);
        });

        this.ws.on('error', (error) => {
          clearTimeout(connectionTimeout);
          console.error(`[ElevenLabs ${this.sessionId}] WebSocket error:`, error.message);
          this.callbacks.onError(error);
          if (!this.isConnected) {
            reject(error);
          }
        });

        this.ws.on('close', (code, reason) => {
          const wasConnected = this.isConnected;
          this.isConnected = false;
          this.isInitialized = false;
          this._stopKeepAlive();
          this._clearFlushTimer();
          console.log(`[ElevenLabs ${this.sessionId}] WebSocket closed: ${code} - ${reason || 'No reason'}`);

          // Auto-reconnect if unexpectedly disconnected and session is still active
          if (wasConnected && !this.closed) {
            console.log(`[ElevenLabs ${this.sessionId}] Connection lost, auto-reconnecting...`);
            setTimeout(() => {
              if (!this.closed && !this.isConnected) {
                this.connect().catch((err) => {
                  console.error(`[ElevenLabs ${this.sessionId}] Reconnection failed:`, err.message);
                });
              }
            }, 500);
          }
        });

      } catch (error) {
        console.error(`[ElevenLabs ${this.sessionId}] Connection failed:`, error.message);
        this.callbacks.onError(error);
        reject(error);
      }
    });
  }

  /**
   * Send BOS (Beginning Of Stream) message with voice settings.
   * Must be the first message after connection. Sets up the generation context.
   * The connection stays in this context until we send EOS (empty string "").
   */
  _sendBOS() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const elConfig = config.elevenLabs;
    const bosMessage = {
      text: ' ', // Space to initialize (required per docs)
      voice_settings: {
        stability: elConfig.voiceSettings.stability,
        similarity_boost: elConfig.voiceSettings.similarityBoost,
        style: elConfig.voiceSettings.style,                    // Always 0 for consistency
        use_speaker_boost: elConfig.voiceSettings.useSpeakerBoost, // Improves clarity
        speed: elConfig.voiceSettings.speed,
      },
      // With auto_mode=true, ElevenLabs handles chunk timing internally.
      // No chunk_length_schedule needed - auto_mode overrides it anyway.
    };

    this.ws.send(JSON.stringify(bosMessage));
    this.isInitialized = true;
    console.log(`[ElevenLabs ${this.sessionId}] BOS sent (stability=${elConfig.voiceSettings.stability}, style=${elConfig.voiceSettings.style}, speaker_boost=${elConfig.voiceSettings.useSpeakerBoost}, speed=${elConfig.voiceSettings.speed})`);
  }

  /**
   * Start keep-alive interval.
   * Per docs: "The WebSocket connection will automatically close after inactivity_timeout
   * seconds of inactivity. To keep the connection open, send a single space character."
   */
  _startKeepAlive() {
    this._stopKeepAlive();
    // Send a space every 60 seconds to keep connection alive (timeout is 180s)
    this.keepAliveInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isInitialized) {
        try {
          this.ws.send(JSON.stringify({ text: ' ' }));
        } catch (error) {
          // Ignore keep-alive errors
        }
      }
    }, 60000);
  }

  _stopKeepAlive() {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
  }

  /**
   * Handle incoming messages from ElevenLabs
   */
  _handleMessage(rawData) {
    try {
      const message = JSON.parse(rawData.toString());

      // Audio chunk received - only forward if not interrupted
      if (message.audio && !this.interrupted) {
        this.callbacks.onAudio(message.audio);
      }

      // isFinal means the entire WebSocket context is done (after EOS)
      // This should only happen when we're closing the session
      if (message.isFinal) {
        console.log(`[ElevenLabs ${this.sessionId}] Received isFinal`);
      }

      // Error from ElevenLabs
      if (message.error) {
        console.error(`[ElevenLabs ${this.sessionId}] API Error:`, message.error);
        this.callbacks.onError(new Error(typeof message.error === 'string' ? message.error : JSON.stringify(message.error)));
      }
    } catch (error) {
      console.error(`[ElevenLabs ${this.sessionId}] Failed to parse message:`, error.message);
    }
  }

  /**
   * Clear the text buffer flush timer
   */
  _clearFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /**
   * Send whatever is in the text buffer to ElevenLabs
   */
  _sendBuffer() {
    this._clearFlushTimer();

    if (!this.textBuffer || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isInitialized) {
      return;
    }

    const text = this.textBuffer;
    this.textBuffer = '';

    try {
      // Normalize text for consistent pacing (same as _sendRaw)
      const normalizedText = this._normalizeText(text);
      if (!normalizedText) return;
      this.ws.send(JSON.stringify({ text: normalizedText }));
    } catch (error) {
      console.error(`[ElevenLabs ${this.sessionId}] Failed to send buffered text:`, error.message);
    }
  }

  /**
   * Send a text chunk to ElevenLabs for TTS generation.
   * 
   * TWO-PHASE LATENCY STRATEGY:
   *   Phase 1 (first chunk): Send ASAP after ~20 chars or 60ms to minimize
   *     time-to-first-audio. User hears something fast.
   *   Phase 2 (subsequent): Buffer to natural boundaries (commas, periods)
   *     for better prosody. ElevenLabs is already speaking, so we have time.
   * 
   * @param {string} text - Text delta from Grok (usually 1-5 characters)
   */
  sendText(text) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isInitialized) {
      return false;
    }

    // If we were interrupted, clear the flag - new text means new response
    if (this.interrupted) {
      this.interrupted = false;
      this.isFirstChunk = true; // New response, reset first-chunk flag
    }

    // Add to buffer
    this.textBuffer += text;

    // ===== PHASE 1: First chunk - get audio started ASAP =====
    if (this.isFirstChunk) {
      // Check if we have a complete sentence (ends with ? ! . and followed by space or end of buffer)
      const completeSentenceMatch = this.textBuffer.match(/[.!?]["'\u201D\u2019)]*(?:\s|$)/);
      
      if (completeSentenceMatch) {
        // We have a complete sentence - send it as one unit for better prosody
        const sentenceEndIndex = completeSentenceMatch.index + completeSentenceMatch[0].length;
        const toSend = this.textBuffer.substring(0, sentenceEndIndex);
        this.textBuffer = this.textBuffer.substring(sentenceEndIndex);
        this._clearFlushTimer();
        this.isFirstChunk = false;
        this._sendRaw(toSend);
        return true;
      }
      
      // Check for comma boundary (for longer responses that start with a greeting)
      const commaMatch = this.textBuffer.match(/[,;:\u2014]\s/);
      if (commaMatch && this.textBuffer.length >= 40) {
        // Only split on comma if we have enough text (prevents "And what's the street, " splits)
        const boundaryIndex = commaMatch.index + commaMatch[0].length;
        const toSend = this.textBuffer.substring(0, boundaryIndex);
        this.textBuffer = this.textBuffer.substring(boundaryIndex);
        this._clearFlushTimer();
        this.isFirstChunk = false;
        this._sendRaw(toSend);
        return true;
      }

      // Force-send after enough chars (for very long sentences without punctuation)
      if (this.textBuffer.length >= 80) {
        this._clearFlushTimer();
        this.isFirstChunk = false;
        this._sendBuffer();
        return true;
      }

      // Wait timer - wait longer for short sentences to arrive completely
      // This prevents splits like "And what's the street" | "address?"
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          if (this.textBuffer) {
            this.isFirstChunk = false;
            this._sendBuffer();
          }
        }, this.firstChunkMaxWaitMs * 2.5); // 250ms wait - enough time for short questions to arrive
      }
      return true;
    }

    // ===== PHASE 2: Subsequent chunks - prefer full sentences for consistent pacing =====
    // Priority 1: Complete sentence boundaries (best for consistent prosody)
    const completeSentenceMatch = this.textBuffer.match(/[.!?]["'\u201D\u2019)]*\s/);
    if (completeSentenceMatch) {
      const sentenceEndIndex = completeSentenceMatch.index + completeSentenceMatch[0].length;
      const toSend = this.textBuffer.substring(0, sentenceEndIndex);
      this.textBuffer = this.textBuffer.substring(sentenceEndIndex);
      this._clearFlushTimer();
      this._sendRaw(toSend);
      return true;
    }
    
    // Priority 2: Clause boundaries (commas, etc.) but ONLY if chunk is large enough
    // Sending tiny comma-split chunks like "My name is Jessica, " (20 chars)
    // causes ElevenLabs to rush through them → inconsistent pacing
    const boundaryMatch = this.textBuffer.match(/[,;:\u2014]\s/);
    if (boundaryMatch) {
      const boundaryIndex = boundaryMatch.index + boundaryMatch[0].length;
      if (boundaryIndex >= 40) {
        // Only split on comma if the chunk is substantial enough for good prosody
        const toSend = this.textBuffer.substring(0, boundaryIndex);
        this.textBuffer = this.textBuffer.substring(boundaryIndex);
        this._clearFlushTimer();
        this._sendRaw(toSend);
        return true;
      }
      // Chunk too short - wait for more text or a sentence boundary
    }

    // Safety: force-send if buffer gets large without hitting a boundary
    if (this.textBuffer.length >= this.bufferMinChars) {
      this._sendBuffer();
      return true;
    }

    // Safety timer - wait for more text to arrive
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this._sendBuffer();
      }, this.bufferFlushIntervalMs);
    }

    return true;
  }

  /**
   * Normalize text for consistent TTS output
   * This helps prevent pacing/volume inconsistencies
   */
  _normalizeText(text) {
    if (!text) return text;
    
    // Normalize whitespace - multiple spaces become single space
    text = text.replace(/\s+/g, ' ');
    
    // Strip ":00" from on-the-hour times BEFORE AM/PM conversion
    // "9:00 AM" → "9 AM", "10:00 PM" → "10 PM" (sounds natural in speech)
    // But keep "9:30 AM" as-is (ElevenLabs reads "nine thirty" correctly)
    text = text.replace(/\b(\d{1,2}):00\s*(AM|PM|am|pm|Am|Pm|a\.m\.|p\.m\.|A\.M\.|P\.M\.)\b/g, '$1 $2');
    
    // Fix AM/PM pronunciation for TTS - ElevenLabs reads "AM"/"PM" as words
    // Converting to "A.M."/"P.M." signals they are abbreviations to be spelled out
    text = text.replace(/\b(\d{1,2}(?::\d{2})?)\s*AM\b/g, '$1 A.M.');
    text = text.replace(/\b(\d{1,2}(?::\d{2})?)\s*PM\b/g, '$1 P.M.');
    // Also catch lowercase/mixed case variants
    text = text.replace(/\b(\d{1,2}(?::\d{2})?)\s*am\b/g, '$1 A.M.');
    text = text.replace(/\b(\d{1,2}(?::\d{2})?)\s*pm\b/g, '$1 P.M.');
    text = text.replace(/\b(\d{1,2}(?::\d{2})?)\s*Am\b/g, '$1 A.M.');
    text = text.replace(/\b(\d{1,2}(?::\d{2})?)\s*Pm\b/g, '$1 P.M.');
    
    // Ensure proper spacing after punctuation (but not after periods in A.M./P.M.)
    text = text.replace(/([!?,;:])([A-Za-z])/g, '$1 $2');
    
    // Remove leading/trailing whitespace
    text = text.trim();
    
    return text;
  }

  /**
   * Send raw text directly to ElevenLabs (no buffer manipulation)
   */
  _sendRaw(text) {
    if (!text || !text.trim() || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      // Normalize text for consistent pacing
      const normalizedText = this._normalizeText(text);
      if (!normalizedText) return;
      
      this.ws.send(JSON.stringify({ text: normalizedText }));
    } catch (error) {
      console.error(`[ElevenLabs ${this.sessionId}] Failed to send text:`, error.message);
    }
  }

  /**
   * Flush/finalize the current Grok response.
   * Call this when Grok finishes generating text (response.text.done).
   * 
   * Uses `flush: true` per ElevenLabs best practices:
   * "When developing a real-time conversational agent application, 
   *  we advise using flush: true along with the text at the end of 
   *  conversation turn to ensure timely audio generation."
   * 
   * This does NOT close the WebSocket - just forces generation of buffered text.
   */
  flush() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isInitialized) {
      return false;
    }

    // Reset first-chunk flag for next response
    this.isFirstChunk = true;

    try {
      // First, send any remaining buffered text
      this._clearFlushTimer();
      const remainingText = this.textBuffer;
      this.textBuffer = '';

      if (remainingText) {
        // Send remaining text WITH flush: true
        this.ws.send(JSON.stringify({
          text: remainingText,
          flush: true,
        }));
      } else {
        // No remaining text - just send flush to force-generate any ElevenLabs internal buffer
        this.ws.send(JSON.stringify({
          text: ' ',
          flush: true,
        }));
      }

      return true;
    } catch (error) {
      console.error(`[ElevenLabs ${this.sessionId}] Failed to flush:`, error.message);
      return false;
    }
  }

  /**
   * Interrupt current generation (user started speaking).
   * Does NOT close the WebSocket or send EOS.
   * Uses flush: true to force-generate any buffered text, then discards the audio.
   * The WebSocket stays open and ready for the next response.
   */
  interrupt() {
    if (this.closed || !this.isConnected) return;

    // Mark as interrupted - audio from current generation will be discarded
    this.interrupted = true;
    this.isFirstChunk = true; // Reset for next response

    // Clear any pending text buffer - we don't want to send interrupted text
    this._clearFlushTimer();
    this.textBuffer = '';

    // Send flush: true to clear ElevenLabs' internal buffer
    // The audio from this flush will be discarded due to the interrupted flag
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isInitialized) {
      try {
        this.ws.send(JSON.stringify({
          text: ' ',
          flush: true,
        }));
      } catch (error) {
        console.error(`[ElevenLabs ${this.sessionId}] Error flushing during interrupt:`, error.message);
      }
    }

    console.log(`[ElevenLabs ${this.sessionId}] Interrupted - discarding audio until next response`);
  }

  /**
   * Permanently close the connection (session ending).
   * Sends EOS (empty string) to properly close the generation context,
   * then closes the WebSocket.
   */
  close() {
    this.closed = true;
    this._stopKeepAlive();
    this._clearFlushTimer();
    this.textBuffer = '';

    if (this.ws) {
      console.log(`[ElevenLabs ${this.sessionId}] Closing permanently...`);
      try {
        // Send EOS (empty string) to properly close the generation context
        // Per docs: "Send an empty string to close the WebSocket connection"
        if (this.ws.readyState === WebSocket.OPEN && this.isInitialized) {
          this.ws.send(JSON.stringify({ text: '' }));
        }
        this.ws.close();
      } catch (error) {
        // Ignore close errors
      }
      this.ws = null;
    }

    this.isConnected = false;
    this.isInitialized = false;
  }
}

module.exports = ElevenLabsClient;
