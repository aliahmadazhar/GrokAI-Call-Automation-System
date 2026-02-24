const WebSocket = require('ws');
const config = require('./config');
const timeUtils = require('./timeUtils');

/**
 * Grok AI Real-time Voice Client
 * Handles WebSocket connection to Grok's realtime API
 * 
 * API: Connect directly to wss://api.x.ai/v1/realtime with Bearer token
 * Then send session.update to configure voice settings
 */
class GrokClient {
  constructor(sessionId, callbacks = {}, options = {}) {
    this.sessionId = sessionId;
    this.ws = null;
    this.isConnected = false;
    this.options = options; // Store options for session configuration
    this.pendingDisconnect = null; // Track pending disconnect after farewell message
    this.dataDumpMode = false; // When true, end_call calls back immediately (no farewell wait)
    this.lastResponseText = null; // Full text of the most recent Grok response (for timing)
    // Latency tracking - measures time from user speech end to first AI audio
    this._latency = {
      speechStoppedAt: null,   // When user finished speaking (speech_stopped)
      firstTextDeltaAt: null,  // When first text delta arrived from Grok
      firstAudioSentAt: null,  // When first audio chunk was sent to client (set externally)
      isFirstDelta: false,     // Flag to track first delta per response
    };

    this.callbacks = {
      onTranscript: callbacks.onTranscript || (() => {}),
      onAudioResponse: callbacks.onAudioResponse || (() => {}), // Legacy: only used if Grok audio mode is enabled
      onTextDelta: callbacks.onTextDelta || (() => {}),         // NEW: streaming text chunks for ElevenLabs TTS
      onTextDone: callbacks.onTextDone || (() => {}),           // NEW: text generation complete - flush ElevenLabs
      onError: callbacks.onError || (() => {}),
      onClose: callbacks.onClose || (() => {}),
      onReady: callbacks.onReady || (() => {}),
      onFunctionCall: callbacks.onFunctionCall || (() => {}),
      onUserSpeechStarted: callbacks.onUserSpeechStarted || (() => {}), // For clearing audio on interruption
      onUserSpeechStopped: callbacks.onUserSpeechStopped || (() => {}), // For latency tracking
    };
  }

  /**
   * Connect directly to Grok realtime WebSocket
   */
  async connect() {
    return new Promise((resolve, reject) => {
      try {
        if (!config.xai.apiKey || config.xai.apiKey === 'your_xai_api_key_here') {
          const error = new Error('XAI_API_KEY not configured. Please add your API key to .env file.');
          console.error(`[Grok ${this.sessionId}]`, error.message);
          this.callbacks.onError(error);
          return reject(error);
        }

        const wsUrl = `${config.xai.realtimeUrl}?model=${config.voiceAgent.model}`;
        console.log(`[Grok ${this.sessionId}] Connecting to WebSocket: ${wsUrl}`);

        this.ws = new WebSocket(wsUrl, {
          headers: {
            'Authorization': `Bearer ${config.xai.apiKey}`,
          },
        });

        const connectionTimeout = setTimeout(() => {
          if (!this.isConnected) {
            this.ws.close();
            const error = new Error('Connection timeout');
            this.callbacks.onError(error);
            reject(error);
          }
        }, 15000);

        this.ws.on('open', () => {
          console.log(`[Grok ${this.sessionId}] WebSocket connected`);
          clearTimeout(connectionTimeout);
          this.isConnected = true;
          this.configureSession(this.options);
          resolve(true);
        });

        this.ws.on('message', (data) => {
          this.handleMessage(data);
        });

        this.ws.on('error', (error) => {
          console.error(`[Grok ${this.sessionId}] WebSocket error:`, error.message);
          clearTimeout(connectionTimeout);
          this.callbacks.onError(error);
          reject(error);
        });

        this.ws.on('close', (code, reason) => {
          console.log(`[Grok ${this.sessionId}] WebSocket closed: ${code} - ${reason || 'No reason'}`);
          this.isConnected = false;
          this.callbacks.onClose(code, reason);
        });

      } catch (error) {
        console.error(`[Grok ${this.sessionId}] Connection failed:`, error.message);
        this.callbacks.onError(error);
        reject(error);
      }
    });
  }

  /**
   * Configure the session with voice settings and tools (function calling)
   * @param {Object} options - Optional configuration overrides
   */
  configureSession(options = {}) {
    console.log(`[Grok ${this.sessionId}] Configuring session with tools...`);
    
    // Determine audio format for INPUT only (user's microphone audio)
    // Output is text-only: ElevenLabs handles audio generation
    const audioConfig = options.audioFormat || config.audio;
    
    console.log(`[Grok ${this.sessionId}] Audio input format:`, audioConfig);
    console.log(`[Grok ${this.sessionId}] Output mode: TEXT ONLY (ElevenLabs TTS handles audio)`);
    
    this.sendEvent('session.update', {
      session: {
        // TEXT ONLY output - ElevenLabs generates the voice audio
        // Audio input is still accepted for VAD and speech-to-text
        modalities: ['text'],
        instructions: config.voiceAgent.getInstructions(),
        // Audio INPUT configuration - still needed for user's voice
        // Output format not needed since modalities is text-only
        audio: {
          input: {
            format: {
              type: audioConfig.inputFormat,
              rate: audioConfig.inputSampleRate,
            },
          },
        },
        input_audio_transcription: {
          model: 'whisper-1',
        },
        // Voice Activity Detection settings for handling background noise
        turn_detection: {
          type: 'server_vad',
          threshold: config.vad.threshold,
          prefix_padding_ms: config.vad.prefixPaddingMs,
          silence_duration_ms: config.vad.silenceDurationMs,
          create_response: true,
        },
        // Function calling / Tools
        tools: [
          {
            type: 'function',
            name: 'validate_appointment_time',
            description: 'CRITICAL - MANDATORY: You MUST call this function BEFORE confirming ANY appointment time with the client. This validates that: (1) For SAME DAY appointments - the time is at least 60 minutes in the future, (2) The time is within operating hours for that day, (3) The time is not in the past. Do NOT confirm any appointment without calling this function first.',
            parameters: {
              type: 'object',
              properties: {
                appointment_date: {
                  type: 'string',
                  description: 'The full appointment date in format like "today", "tomorrow", "Monday", "next Wednesday", "February 10", etc.',
                },
                day_of_week: {
                  type: 'string',
                  enum: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
                  description: 'The day of the week for the appointment',
                },
                appointment_time: {
                  type: 'string',
                  description: 'The proposed appointment time in format like "5:00 PM", "4:30 PM", "10:00 AM", etc.',
                },
              },
              required: ['appointment_date', 'day_of_week', 'appointment_time'],
            },
          },
          {
            type: 'function',
            name: 'validate_time_window',
            description: 'REQUIRED: Call this function EVERY TIME the client mentions they have plans after the appointment. This validates if there is enough time (60 minutes minimum) between the appointment and their plans. Do NOT calculate this yourself - always use this function.',
            parameters: {
              type: 'object',
              properties: {
                appointment_time: {
                  type: 'string',
                  description: 'The proposed appointment time in format like "5:00 PM" or "4:30 PM"',
                },
                plans_time: {
                  type: 'string',
                  description: 'The time when the client has other plans in format like "6:00 PM" or "5:30 PM"',
                },
              },
              required: ['appointment_time', 'plans_time'],
            },
          },
          {
            type: 'function',
            name: 'end_call',
            description: 'IMPORTANT: FIRST speak your farewell message out loud to the user (e.g., "Okay great, have a good day John! We\'ll see you on Thursday."), THEN call this function. Only call this function AFTER you have already spoken the farewell. This function ends the call and saves all collected data. CRITICAL: You MUST ALWAYS include whatever data you have collected so far in collectedData, even if incomplete. Use null for fields you did not collect. NEVER leave collectedData empty.',
            parameters: {
              type: 'object',
              properties: {
                farewell_message: {
                  type: 'string',
                  description: 'The exact farewell message you just spoke to the user (for logging purposes). This should match what you already said out loud before calling this function.',
                },
                reason: {
                  type: 'string',
                  enum: ['all_info_collected', 'user_requested', 'user_unresponsive', 'user_declined', 'scheduling_failed'],
                  description: 'The reason for ending the call',
                },
                collectedData: {
                  type: 'object',
                  description: 'All data collected during the call',
                  properties: {
                    marketer_id_number: { type: 'string', description: 'Team member ID number in 3-digit format (e.g., 001, 011, 023). IMPORTANT: Always format as 3 digits with leading zeros.' },
                    firstName: { type: 'string', description: 'Homeowner first name' },
                    lastName: { type: 'string', description: 'Homeowner last name' },
                    phone: { type: 'string', description: 'Phone number' },
                    zipCode: { type: 'string', description: 'ZIP code' },
                    city: { type: 'string', description: 'City name' },
                    streetAddress: { type: 'string', description: 'Full street address' },
                    coOwners: { 
                      type: 'array', 
                      description: 'List of co-owners/household members (spouse, partner, family)',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string', description: 'Co-owner name' },
                          relationship: { type: 'string', description: 'Relationship (spouse, partner, family)' },
                        },
                      },
                    },
                    appointmentDate: { type: 'string', description: 'Scheduled date in full format (e.g., "Saturday, January 25, 2026" or "Wednesday, February 5, 2026"). IMPORTANT: Never use relative terms like "today", "tomorrow", or "next Monday" - always provide the complete date with day name, month name, day number, and year.' },
                    appointmentTime: { type: 'string', description: 'Scheduled time (e.g., 6:00 PM)' },
                    appointmentConfirmed: { type: 'boolean', description: 'Whether appointment was successfully scheduled' },
                  },
                },
              },
              required: ['farewell_message', 'reason', 'collectedData'],
            },
          },
        ],
        tool_choice: 'auto', // Let AI decide when to call functions
      },
    });
  }

  /**
   * Handle incoming messages from Grok
   */
  handleMessage(rawData) {
    try {
      const message = JSON.parse(rawData.toString());
      const { type } = message;

      switch (type) {
        // Session events
        case 'session.created':
          console.log(`[Grok ${this.sessionId}] Session created by server`);
          break;

        case 'session.updated':
          console.log(`[Grok ${this.sessionId}] Session configured successfully`);
          this.callbacks.onReady();
          break;

        // Conversation events
        case 'conversation.created':
          // Conversation created (logging removed to reduce clutter)
          break;

        case 'conversation.item.created':
        case 'conversation.item.added':
          // Conversation item tracking (logging removed to reduce clutter)
          break;

        // Audio input events
        case 'input_audio_buffer.speech_started':
          // User speech detected (logging removed to reduce clutter)
          // Notify frontend to clear audio queue (handles interruption)
          this.callbacks.onUserSpeechStarted();
          break;

        case 'input_audio_buffer.speech_stopped':
          // User speech ended - start latency timer
          this._latency.speechStoppedAt = Date.now();
          this._latency.firstTextDeltaAt = null;
          this._latency.firstAudioSentAt = null;
          this._latency.isFirstDelta = true;
          console.log(`[Latency ${this.sessionId}] Speech stopped - latency timer started`);
          this.callbacks.onUserSpeechStopped();
          break;

        case 'input_audio_buffer.committed':
          // Audio buffer committed - also set latency start as fallback
          // (speech_stopped may not always fire with server VAD + create_response)
          if (!this._latency.speechStoppedAt || this._latency.firstAudioSentAt) {
            this._latency.speechStoppedAt = Date.now();
            this._latency.firstTextDeltaAt = null;
            this._latency.firstAudioSentAt = null;
            this._latency.isFirstDelta = true;
            console.log(`[Latency ${this.sessionId}] Audio committed - latency timer started (fallback)`);
          }
          break;

        // User transcription
        case 'conversation.item.input_audio_transcription.completed':
          if (message.transcript) {
            console.log(`[Grok ${this.sessionId}] User said: ${message.transcript}`);
            this.callbacks.onTranscript('user', message.transcript);
          }
          break;

        // Response events
        case 'response.created':
          // Response generation started - last-resort latency fallback
          // If neither speech_stopped nor committed set the timer, set it here
          if (!this._latency.speechStoppedAt || this._latency.firstAudioSentAt) {
            this._latency.speechStoppedAt = Date.now();
            this._latency.firstTextDeltaAt = null;
            this._latency.firstAudioSentAt = null;
            this._latency.isFirstDelta = true;
            console.log(`[Latency ${this.sessionId}] Response created - latency timer started (last-resort fallback)`);
          }
          this.lastResponseText = null; // Reset for each new response
          break;

        case 'response.output_item.added':
          // Check if this is a function call output
          if (message.item?.type === 'function_call') {
            console.log(`[Grok ${this.sessionId}] Function call initiated: ${message.item.name}`);
          }
          break;

        case 'response.content_part.added':
          break;

        // Function call events
        case 'response.function_call_arguments.delta':
          // Function arguments being streamed
          break;

        case 'response.function_call_arguments.done':
          // Function call complete - handle it
          console.log(`[Grok ${this.sessionId}] Function call arguments complete`);
          if (message.name && message.arguments) {
            this.handleFunctionCall(message.name, message.arguments, message.call_id);
          }
          break;

        // Text response (streaming) - TEXT-ONLY MODE (used with ElevenLabs TTS)
        case 'response.text.delta':
          if (message.delta) {
            // Latency tracking: log first text delta arrival
            // Use !firstTextDeltaAt instead of isFirstDelta for robustness
            // (speech_stopped may not always fire depending on VAD mode)
            if (!this._latency.firstTextDeltaAt && this._latency.speechStoppedAt && !this._latency.firstAudioSentAt) {
              this._latency.firstTextDeltaAt = Date.now();
              this._latency.isFirstDelta = false;
              const grokLatency = this._latency.firstTextDeltaAt - this._latency.speechStoppedAt;
              console.log(`[Latency ${this.sessionId}] Grok first text delta: ${grokLatency}ms after speech stopped`);
            }
            this.callbacks.onTextDelta(message.delta);                    // Stream to ElevenLabs for TTS
            this.callbacks.onTranscript('assistant_delta', message.delta); // Display in UI
          }
          break;

        // Text response (complete) - TEXT-ONLY MODE
        case 'response.text.done':
          if (message.text) {
            console.log(`[Grok ${this.sessionId}] Grok said: ${message.text}`);
            this.lastResponseText = message.text;
            this.callbacks.onTranscript('assistant', message.text);  // Display in UI
            this.callbacks.onTextDone(message.text);                 // Signal ElevenLabs to flush
          }
          break;

        // Legacy: Audio transcript events (kept as fallback, won't fire in text-only mode)
        case 'response.audio_transcript.delta':
        case 'response.output_audio_transcript.delta':
          if (message.delta) {
            this.callbacks.onTextDelta(message.delta);
            this.callbacks.onTranscript('assistant_delta', message.delta);
          }
          break;

        case 'response.audio_transcript.done':
        case 'response.output_audio_transcript.done':
          if (message.transcript) {
            console.log(`[Grok ${this.sessionId}] Grok said: ${message.transcript}`);
            this.lastResponseText = message.transcript;
            this.callbacks.onTranscript('assistant', message.transcript);
            this.callbacks.onTextDone(message.transcript);
          }
          break;

        // Legacy: Audio response events (won't fire in text-only mode)
        case 'response.audio.delta':
        case 'response.output_audio.delta':
          if (message.delta) {
            this.callbacks.onAudioResponse(message.delta);
          }
          break;

        case 'response.audio.done':
        case 'response.output_audio.done':
          break;

        case 'response.content_part.done':
          break;

        case 'response.output_item.done':
          // Log function call completion but do NOT handle it here.
          // Function calls are already handled in response.function_call_arguments.done.
          // Handling them in both places causes duplicate execution and repeated responses.
          if (message.item?.type === 'function_call') {
            console.log(`[Grok ${this.sessionId}] Function call completed: ${message.item.name}`);
          }
          break;

        case 'response.done':
          // Response complete (logging removed to reduce clutter)
          
          // Check if there's a pending disconnect (after farewell message)
          if (this.pendingDisconnect) {
            const { reason, data, farewellMessage } = this.pendingDisconnect;
            this.pendingDisconnect = null; // Clear immediately to prevent duplicates
            
            // Use the actual full response text for timing — the farewell_message param is only
            // a short logged summary, but the real audio playing is the full Grok response.
            const textForTiming = this.lastResponseText || farewellMessage;
            
            if (textForTiming) {
              // IMPORTANT: Wait for ElevenLabs to generate audio + Twilio to play it
              // Pipeline: Grok text -> ElevenLabs TTS -> audio -> Twilio playback
              // Average speech rate is ~150 words per minute = 400ms per word
              // Extra buffer for: ElevenLabs generation (~300ms) + network latency + playback
              const wordCount = textForTiming.split(' ').length;
              const estimatedDurationMs = Math.max(3000, (wordCount * 400) + 2500);
              
              console.log(`[Grok ${this.sessionId}] Waiting ${estimatedDurationMs}ms for farewell to play (${wordCount} words)`);
              
              setTimeout(() => {
                console.log(`[Grok ${this.sessionId}] Farewell complete, disconnecting now...`);
                // Now safe to disconnect - farewell has been played to the user
                this.callbacks.onFunctionCall('end_call', {
                  reason: reason,
                  collectedData: data,
                });
              }, estimatedDurationMs);
            } else {
              console.log(`[Grok ${this.sessionId}] No farewell, disconnecting now...`);
              // No farewell message - disconnect immediately
              this.callbacks.onFunctionCall('end_call', {
                reason: reason,
                collectedData: data,
              });
            }
          }
          break;

        // Ping/pong for keep-alive
        case 'ping':
          this.sendEvent('pong', { timestamp: message.timestamp });
          break;

        case 'pong':
          break;

        // Rate limits
        case 'rate_limits.updated':
          break;

        // Error handling
        case 'error':
          console.error(`[Grok ${this.sessionId}] API Error:`, message.error);
          this.callbacks.onError(new Error(message.error?.message || JSON.stringify(message.error) || 'Unknown error'));
          break;

        default:
          if (type && !type.includes('delta')) {
            console.log(`[Grok ${this.sessionId}] Event: ${type}`);
          }
      }
    } catch (error) {
      console.error(`[Grok ${this.sessionId}] Failed to parse message:`, error.message);
    }
  }

  /**
   * Parse time string like "5:00 PM" or "5:30 PM" to minutes since midnight
   */
  parseTimeToMinutes(timeStr) {
    try {
      // Normalize the string
      const normalized = timeStr.trim().toUpperCase();
      
      // Match patterns like "5:00 PM", "5 PM", "5:30PM", "17:00"
      const match = normalized.match(/(\d{1,2}):?(\d{2})?\s*(AM|PM)?/i);
      if (!match) return null;
      
      let hours = parseInt(match[1], 10);
      const minutes = match[2] ? parseInt(match[2], 10) : 0;
      const period = match[3];
      
      // Handle AM/PM
      if (period === 'PM' && hours !== 12) {
        hours += 12;
      } else if (period === 'AM' && hours === 12) {
        hours = 0;
      }
      
      return hours * 60 + minutes;
    } catch (e) {
      return null;
    }
  }

  /**
   * Format hour (24-hour) to 12-hour format with AM/PM
   * @param {number} hour - Hour in 24-hour format (0-23)
   * @returns {string} - Formatted time like "9:00 AM" or "7:00 PM"
   */
  formatHour(hour) {
    const h = hour % 12 || 12;
    const ampm = hour >= 12 ? 'PM' : 'AM';
    return `${h}:00 ${ampm}`;
  }

  /**
   * Format hour and minute to 12-hour format with AM/PM
   * @param {number} hour - Hour in 24-hour format (0-23)
   * @param {number} minute - Minute (0-59)
   * @returns {string} - Formatted time like "9:30 AM" or "7:15 PM"
   */
  formatHourMinute(hour, minute) {
    const h = hour % 12 || 12;
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const m = minute.toString().padStart(2, '0');
    return minute === 0 ? `${h}:00 ${ampm}` : `${h}:${m} ${ampm}`;
  }

  /**
   * Handle function call from AI
   */
  handleFunctionCall(name, argumentsStr, callId) {
    console.log(`[Grok ${this.sessionId}] Function called: ${name}`);
    
    try {
      const args = typeof argumentsStr === 'string' ? JSON.parse(argumentsStr) : argumentsStr;
      console.log(`[Grok ${this.sessionId}] Function args:`, args);

      // Handle validate_appointment_time function
      if (name === 'validate_appointment_time') {
        const appointmentDate = args.appointment_date;
        const dayOfWeek = args.day_of_week;
        const appointmentTime = args.appointment_time;
        
        // Get current time in Chicago timezone using timezone-safe utility
        const cstParts = timeUtils.getDateParts();
        const currentHour = cstParts.hour;
        const currentMinute = cstParts.minute;
        const currentDayOfWeek = cstParts.dayOfWeek; // 0=Sunday, 1=Monday, ..., 6=Saturday
        
        // Operating hours by day (0=Sunday, 1=Monday, ..., 6=Saturday)
        const operatingHours = {
          'Sunday': { start: 9, end: 10 },
          'Monday': { start: 10, end: 19 },
          'Tuesday': { start: 10, end: 19 },
          'Wednesday': { start: 10, end: 19 },
          'Thursday': { start: 10, end: 19 },
          'Friday': { start: 10, end: 19 },
          'Saturday': { start: 9, end: 14 },
        };
        
        const dayHours = operatingHours[dayOfWeek];
        if (!dayHours) {
          if (callId) {
            this.sendFunctionResult(callId, {
              valid: false,
              error: true,
              message: 'Invalid day of week. Please verify the day and try again.'
            });
          }
          return;
        }
        
        const appointmentMinutes = this.parseTimeToMinutes(appointmentTime);
        if (appointmentMinutes === null) {
          if (callId) {
            this.sendFunctionResult(callId, {
              valid: false,
              error: true,
              message: 'Could not parse the appointment time. Please ask the client to clarify.'
            });
          }
          return;
        }
        
        const appointmentHour = Math.floor(appointmentMinutes / 60);
        const appointmentMin = appointmentMinutes % 60;
        
        // Parse appointment date to determine if it's in the past
        const appointmentDateLower = appointmentDate.toLowerCase().trim();
        let isInPast = false;
        let isToday = false;
        
        // Map day names to numbers
        const dayNameToNumber = {
          'sunday': 0, 'monday': 1, 'tuesday': 2, 'wednesday': 3,
          'thursday': 4, 'friday': 5, 'saturday': 6
        };
        
        if (appointmentDateLower === 'today') {
          isToday = true;
          // Check if the time has already passed today
          const currentMinutes = currentHour * 60 + currentMinute;
          if (appointmentMinutes <= currentMinutes) {
            isInPast = true;
          }
        } else if (appointmentDateLower === 'tomorrow') {
          // Tomorrow is never in the past AND never same-day
          isToday = false;
          isInPast = false;
        } else if (appointmentDateLower.includes('next')) {
          // If appointment_date contains "next" (e.g., "next Monday", "next week"), it's NOT today
          isToday = false;
          isInPast = false;
        } else {
          // Try to parse as a specific date first (e.g., "Monday, February 10, 2026" or "February 10")
          const parsedDate = new Date(appointmentDate);
          if (!isNaN(parsedDate.getTime())) {
            // Valid date - compare with today's date
            const todayDate = new Date(chicagoTime.toDateString()); // Normalize to midnight
            const appointmentDay = new Date(parsedDate.toDateString()); // Normalize to midnight
            
            if (appointmentDay.getTime() === todayDate.getTime()) {
              // Appointment is today
              isToday = true;
              const currentMinutes = currentHour * 60 + currentMinute;
              if (appointmentMinutes <= currentMinutes) {
                isInPast = true;
              }
            } else if (appointmentDay < todayDate) {
              // Appointment date is in the past
              isToday = false;
              isInPast = true;
            } else {
              // Appointment is in the future
              isToday = false;
              isInPast = false;
            }
          } else {
            // Not a valid date string - check if it's a day of the week (e.g., "Monday", "Wednesday")
            const targetDayNumber = dayNameToNumber[dayOfWeek.toLowerCase()];
            if (targetDayNumber !== undefined) {
              // CRITICAL FIX: Only treat as "today" if the day matches AND time hasn't passed
              // If day matches but time has passed, it's likely referring to next week
              if (targetDayNumber === currentDayOfWeek) {
                // Same day - check if appointment time has already passed
                const currentMinutes = currentHour * 60 + currentMinute;
                if (appointmentMinutes > currentMinutes) {
                  // Time hasn't passed yet - it IS today
                  isToday = true;
                  isInPast = false;
                } else {
                  // Time has passed - they likely mean next week
                  // Treat as future appointment (not today, not in past)
                  isToday = false;
                  isInPast = false;
                }
              } else if (targetDayNumber < currentDayOfWeek) {
                // Day is earlier in the week - assume next week (not today, not in past)
                isToday = false;
                isInPast = false;
              } else {
                // Day is later this week - not today, not in past
                isToday = false;
                isInPast = false;
              }
            }
          }
        }
        
        // CRITICAL: For same-day appointments, enforce 60-minute buffer
        // This ensures the expert has enough time to arrive
        if (isToday) {
          const currentMinutes = currentHour * 60 + currentMinute;
          const bufferMinutes = 60; // 60-minute buffer for same-day appointments
          const earliestAllowedMinutes = currentMinutes + bufferMinutes;
          
          // Check if appointment time is too soon (less than 60 minutes from now)
          if (appointmentMinutes < earliestAllowedMinutes) {
            console.log(`[Grok ${this.sessionId}] Appointment validation: ${appointmentDate} (${dayOfWeek}) at ${appointmentTime} is TOO SOON (less than 60 minutes from now)`);
            
            if (callId) {
              // Calculate earliest available slot (current time + 60 min buffer, rounded to nearest 30 min)
              const earliestMinutes = currentMinutes + bufferMinutes;
              const roundedMinutes = Math.ceil(earliestMinutes / 30) * 30; // Round up to nearest 30 min
              const earliestHour = Math.floor(roundedMinutes / 60);
              const earliestMin = roundedMinutes % 60;
              
              const todayHours = operatingHours[['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][currentDayOfWeek]];
              const todayEndMinutes = todayHours.end * 60;
              
              let suggestion = '';
              if (roundedMinutes < todayEndMinutes) {
                const earliestTime = this.formatHourMinute(earliestHour, earliestMin);
                suggestion = `The earliest available slot today is ${earliestTime}.`;
              } else {
                suggestion = `We are finished with appointments for today. Please offer tomorrow or the next available day.`;
              }
              
              this.sendFunctionResult(callId, {
                valid: false,
                too_soon: true,
                message: `NOT VALID - This time is too soon (less than 60 minutes from now). ${suggestion} Do NOT confirm this appointment time.`
              });
            }
            return;
          }
        }
        
        // If appointment is in the past, reject immediately
        if (isInPast) {
          console.log(`[Grok ${this.sessionId}] Appointment validation: ${appointmentDate} (${dayOfWeek}) at ${appointmentTime} is IN THE PAST`);
          
          if (callId) {
            // Calculate earliest available slot
            const currentMinutes = currentHour * 60 + currentMinute;
            const earliestMinutes = currentMinutes + 60; // Add 60 min buffer
            const roundedMinutes = Math.ceil(earliestMinutes / 30) * 30; // Round up to nearest 30 min
            const earliestHour = Math.floor(roundedMinutes / 60);
            const earliestMin = roundedMinutes % 60;
            
            const todayHours = operatingHours[['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][currentDayOfWeek]];
            const todayEndMinutes = todayHours.end * 60;
            
            let suggestion = '';
            if (roundedMinutes < todayEndMinutes) {
              const earliestTime = this.formatHourMinute(earliestHour, earliestMin);
              suggestion = `The earliest available slot today is ${earliestTime}.`;
            } else {
              suggestion = `We are finished with appointments for today. Please offer tomorrow or the next available day.`;
            }
            
            this.sendFunctionResult(callId, {
              valid: false,
              in_past: true,
              message: `NOT VALID - This time has already passed. ${suggestion} Do NOT confirm this appointment time.`
            });
          }
          return;
        }
        
        // Check if time is within operating hours
        const isWithinHours = appointmentHour >= dayHours.start && appointmentHour < dayHours.end;
        // Special case: Allow appointments exactly at closing time (e.g., 7:00 PM on weekdays)
        const isExactlyAtClosing = appointmentHour === dayHours.end && appointmentMin === 0;
        const isValid = isWithinHours || isExactlyAtClosing;
        
        // Check if time falls on a valid 30-minute slot (:00 or :30)
        const isOnValidSlot = (appointmentMin === 0 || appointmentMin === 30);
        
        console.log(`[Grok ${this.sessionId}] Appointment validation: ${appointmentDate} (${dayOfWeek}) at ${appointmentTime} (${appointmentHour}:${appointmentMin.toString().padStart(2, '0')}). Operating hours: ${dayHours.start}:00-${dayHours.end}:00. Valid: ${isValid}, On slot: ${isOnValidSlot}, In past: ${isInPast}`);
        
        if (callId) {
          if (isValid && !isOnValidSlot) {
            // Time is within operating hours but not on a 30-minute slot
            // Round down and up to nearest 30-min marks and suggest both
            const roundedDown = Math.floor(appointmentMinutes / 30) * 30;
            const roundedUp = Math.ceil(appointmentMinutes / 30) * 30;
            const downHour = Math.floor(roundedDown / 60);
            const downMin = roundedDown % 60;
            const upHour = Math.floor(roundedUp / 60);
            const upMin = roundedUp % 60;
            
            // Make sure both suggestions are within operating hours
            const startMinutes = dayHours.start * 60;
            const endMinutes = dayHours.end * 60;
            
            const suggestions = [];
            if (roundedDown >= startMinutes) {
              suggestions.push(this.formatHourMinute(downHour, downMin));
            }
            if (roundedUp <= endMinutes && roundedUp !== roundedDown) {
              suggestions.push(this.formatHourMinute(upHour, upMin));
            }
            
            const suggestionText = suggestions.length > 1
              ? `Please offer ${suggestions[0]} or ${suggestions[1]} instead.`
              : suggestions.length === 1
                ? `Please offer ${suggestions[0]} instead.`
                : `Please offer a time on the hour or half hour.`;
            
            this.sendFunctionResult(callId, {
              valid: false,
              message: `NOT VALID - ${appointmentTime} is not on a 30-minute appointment slot. We only schedule appointments on the hour (:00) or half hour (:30). ${suggestionText} Do NOT confirm this appointment time.`
            });
          } else if (isValid) {
            this.sendFunctionResult(callId, {
              valid: true,
              message: `VALID - ${appointmentTime} on ${dayOfWeek} is within operating hours (${this.formatHour(dayHours.start)} - ${this.formatHour(dayHours.end)}) and on a valid 30-minute slot. You may proceed with confirming this appointment.`
            });
          } else {
            // Suggest nearest valid time
            let suggestion = '';
            if (appointmentHour < dayHours.start) {
              suggestion = `The earliest available time on ${dayOfWeek} is ${this.formatHour(dayHours.start)}.`;
            } else {
              suggestion = `Our operating hours on ${dayOfWeek} end at ${this.formatHour(dayHours.end)}. Please offer an earlier time or a different day.`;
            }
            
            this.sendFunctionResult(callId, {
              valid: false,
              message: `NOT VALID - ${appointmentTime} on ${dayOfWeek} is OUTSIDE our operating hours (${this.formatHour(dayHours.start)} - ${this.formatHour(dayHours.end)}). ${suggestion} Do NOT confirm this appointment time.`
            });
          }
        }
        return;
      }

      // Handle validate_time_window function
      if (name === 'validate_time_window') {
        const appointmentMinutes = this.parseTimeToMinutes(args.appointment_time);
        const plansMinutes = this.parseTimeToMinutes(args.plans_time);
        
        console.log(`[Grok ${this.sessionId}] Time validation: appointment=${args.appointment_time} (${appointmentMinutes}min), plans=${args.plans_time} (${plansMinutes}min)`);
        
        if (appointmentMinutes === null || plansMinutes === null) {
          // Could not parse times
          if (callId) {
            this.sendFunctionResult(callId, {
              valid: false,
              error: true,
              message: 'Could not parse the times. Please ask the client to clarify.'
            });
          }
          return;
        }
        
        const availableMinutes = plansMinutes - appointmentMinutes;
        const isValid = availableMinutes >= 60;
        
        console.log(`[Grok ${this.sessionId}] Time window: ${availableMinutes} minutes available. Valid: ${isValid}`);
        
        if (callId) {
          if (isValid) {
            this.sendFunctionResult(callId, {
              valid: true,
              available_minutes: availableMinutes,
              message: `VALID - There are ${availableMinutes} minutes between the appointment and their plans. This is enough time (60 minutes minimum required). Proceed with confirming this appointment time.`
            });
          } else {
            this.sendFunctionResult(callId, {
              valid: false,
              available_minutes: availableMinutes,
              message: `NOT VALID - Only ${availableMinutes} minutes between the appointment and their plans. Need at least 60 minutes. Please offer a different time slot.`
            });
          }
        }
        return;
      }

      // Handle end_call function
      if (name === 'end_call') {
        // Prevent duplicate calls - if already pending, ignore
        if (this.pendingDisconnect) {
          console.log(`[Grok ${this.sessionId}] Ignoring duplicate end_call - already pending disconnect`);
          return;
        }
        
        console.log(`[Grok ${this.sessionId}] AI requested to end call. Reason: ${args.reason}`);
        if (args.farewell_message) {
          console.log(`[Grok ${this.sessionId}] Farewell message will be: ${args.farewell_message}`);
        }
        
        // Data dump mode: server requested end_call for data collection only.
        // Call back immediately so the server can save data before safety timeout fires.
        // No need to wait for farewell - the call is already ending.
        if (this.dataDumpMode) {
          console.log(`[Grok ${this.sessionId}] Data dump mode - returning collected data immediately`);
          this.callbacks.onFunctionCall('end_call', {
            reason: args.reason,
            collectedData: args.collectedData,
          });
          return;
        }
        
        // Normal flow: AI decided to end the call naturally.
        // Wait for the farewell message to finish playing before disconnecting.
        this.pendingDisconnect = { 
          callId: callId,
          reason: args.reason, 
          data: args.collectedData,
          farewellMessage: args.farewell_message
        };
        
        // Send function result to complete the function call
        if (callId) {
          this.sendEvent('conversation.item.create', {
            item: {
              type: 'function_call_output',
              call_id: callId,
              output: JSON.stringify({ 
                success: true, 
                message: 'Call ending after farewell' 
              }),
            },
          });
        }
        
        // DO NOT trigger a new response.create - that causes loops!
        // The farewell is being spoken in the CURRENT response
        // We'll disconnect after response.done + delay for audio playback
        console.log(`[Grok ${this.sessionId}] Waiting for current response to complete...`);
      }
    } catch (error) {
      console.error(`[Grok ${this.sessionId}] Failed to parse function arguments:`, error.message);
    }
  }

  /**
   * Send function result back to Grok
   */
  sendFunctionResult(callId, result) {
    this.sendEvent('conversation.item.create', {
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(result),
      },
    });
    // Trigger response after function result
    this.sendEvent('response.create');
  }

  /**
   * Send an event to Grok
   */
  sendEvent(type, data = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    const event = { type, ...data };
    this.ws.send(JSON.stringify(event));
    return true;
  }

  /**
   * Record that the first audio chunk has been sent to the user.
   * Called externally by server.js / twilioHandler.js from the ElevenLabs onAudio callback.
   * Logs the full end-to-end latency breakdown.
   */
  markFirstAudioSent() {
    if (this._latency.firstAudioSentAt || !this._latency.speechStoppedAt) {
      return; // Already recorded or no speech_stopped timestamp
    }
    this._latency.firstAudioSentAt = Date.now();

    const totalLatency = this._latency.firstAudioSentAt - this._latency.speechStoppedAt;
    const grokLatency = this._latency.firstTextDeltaAt
      ? this._latency.firstTextDeltaAt - this._latency.speechStoppedAt
      : null;
    const ttsLatency = this._latency.firstTextDeltaAt
      ? this._latency.firstAudioSentAt - this._latency.firstTextDeltaAt
      : null;

    console.log(`[Latency ${this.sessionId}] =========================================`);
    console.log(`[Latency ${this.sessionId}] VOICE RESPONSE LATENCY BREAKDOWN:`);
    console.log(`[Latency ${this.sessionId}]   User speech stopped -> First Grok text:  ${grokLatency !== null ? grokLatency + 'ms' : 'N/A'}`);
    console.log(`[Latency ${this.sessionId}]   First Grok text -> First ElevenLabs audio: ${ttsLatency !== null ? ttsLatency + 'ms' : 'N/A'}`);
    console.log(`[Latency ${this.sessionId}]   TOTAL (speech stopped -> audio to user):  ${totalLatency}ms`);
    console.log(`[Latency ${this.sessionId}] =========================================`);
  }

  /**
   * Send a text message to Grok (used for system prompts like requesting data dump)
   * @param {string} role - Message role ('user' or 'system')
   * @param {string} text - The text message to send
   */
  sendTextMessage(role, text) {
    this.sendEvent('conversation.item.create', {
      item: {
        type: 'message',
        role: role,
        content: [{ type: 'input_text', text: text }],
      },
    });
    this.sendEvent('response.create');
  }

  /**
   * Send audio chunk to Grok
   */
  sendAudio(base64Audio) {
    return this.sendEvent('input_audio_buffer.append', {
      audio: base64Audio,
    });
  }

  /**
   * Commit the audio buffer
   */
  commitAudio() {
    return this.sendEvent('input_audio_buffer.commit');
  }

  /**
   * Clear the audio buffer
   */
  clearAudio() {
    return this.sendEvent('input_audio_buffer.clear');
  }

  /**
   * Request a response from Grok
   */
  requestResponse() {
    return this.sendEvent('response.create');
  }

  /**
   * Cancel current response
   */
  cancelResponse() {
    return this.sendEvent('response.cancel');
  }

  /**
   * Close the connection
   */
  disconnect() {
    if (this.ws) {
      console.log(`[Grok ${this.sessionId}] Disconnecting...`);
      this.isConnected = false;
      this.ws.close();
      this.ws = null;
    }
  }
}

module.exports = GrokClient;
