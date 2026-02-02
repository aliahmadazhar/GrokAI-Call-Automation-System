const WebSocket = require('ws');
const config = require('./config');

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
    this.callbacks = {
      onTranscript: callbacks.onTranscript || (() => {}),
      onAudioResponse: callbacks.onAudioResponse || (() => {}),
      onError: callbacks.onError || (() => {}),
      onClose: callbacks.onClose || (() => {}),
      onReady: callbacks.onReady || (() => {}),
      onFunctionCall: callbacks.onFunctionCall || (() => {}),
      onUserSpeechStarted: callbacks.onUserSpeechStarted || (() => {}), // For clearing audio on interruption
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
    
    // Determine audio format based on options or defaults
    // For Twilio: use native μ-law (PCMU) format at 8kHz for zero-conversion passthrough
    // For Web: use PCM at 24kHz for better quality
    const audioConfig = options.audioFormat || config.audio;
    
    console.log(`[Grok ${this.sessionId}] Audio format:`, audioConfig);
    
    this.sendEvent('session.update', {
      session: {
        modalities: ['text', 'audio'],
        instructions: config.voiceAgent.getInstructions(),
        voice: config.voiceAgent.voice,
        // Audio format configuration - supports PCM, PCMU (μ-law), PCMA (A-law)
        audio: {
          input: {
            format: {
              type: audioConfig.inputFormat,
              rate: audioConfig.inputSampleRate,
            },
          },
          output: {
            format: {
              type: audioConfig.outputFormat,
              rate: audioConfig.outputSampleRate,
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
            description: 'End the call when you have successfully collected all required information OR when the user requests to end. Include a farewell message that will be spoken before disconnecting. Return all collected data in structured JSON format.',
            parameters: {
              type: 'object',
              properties: {
                farewell_message: {
                  type: 'string',
                  description: 'The farewell message to speak before ending the call (e.g., "Okay great, have a good day John! We\'ll see you on Thursday."). This will be spoken to the user before the call ends.',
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
          console.log(`[Grok ${this.sessionId}] Conversation created`);
          break;

        case 'conversation.item.created':
        case 'conversation.item.added':
          if (message.item) {
            const itemType = message.item.type;
            const itemRole = message.item.role;
            console.log(`[Grok ${this.sessionId}] Conversation item: ${itemRole || itemType}`);
            
            // Check for function call
            if (itemType === 'function_call' || message.item.call_id) {
              this.handleFunctionCallItem(message.item);
            }
          }
          break;

        // Audio input events
        case 'input_audio_buffer.speech_started':
          console.log(`[Grok ${this.sessionId}] User speech detected`);
          // Notify frontend to clear audio queue (handles interruption)
          this.callbacks.onUserSpeechStarted();
          break;

        case 'input_audio_buffer.speech_stopped':
          console.log(`[Grok ${this.sessionId}] User speech ended`);
          break;

        case 'input_audio_buffer.committed':
          console.log(`[Grok ${this.sessionId}] Audio buffer committed`);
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
          console.log(`[Grok ${this.sessionId}] Response generation started`);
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

        // Assistant transcript (streaming)
        case 'response.audio_transcript.delta':
        case 'response.output_audio_transcript.delta':
          if (message.delta) {
            this.callbacks.onTranscript('assistant_delta', message.delta);
          }
          break;

        // Assistant transcript (complete)
        case 'response.audio_transcript.done':
        case 'response.output_audio_transcript.done':
          if (message.transcript) {
            console.log(`[Grok ${this.sessionId}] Grok said: ${message.transcript}`);
            this.callbacks.onTranscript('assistant', message.transcript);
          }
          break;

        // Audio response (streaming)
        case 'response.audio.delta':
        case 'response.output_audio.delta':
          if (message.delta) {
            // Stream audio immediately for lowest latency
            this.callbacks.onAudioResponse(message.delta);
          }
          break;

        // Audio response (complete)
        case 'response.audio.done':
        case 'response.output_audio.done':
          console.log(`[Grok ${this.sessionId}] Audio response complete`);
          break;

        case 'response.content_part.done':
          break;

        case 'response.output_item.done':
          // Check if function call completed
          if (message.item?.type === 'function_call') {
            console.log(`[Grok ${this.sessionId}] Function call completed: ${message.item.name}`);
            this.handleFunctionCall(
              message.item.name,
              message.item.arguments,
              message.item.call_id
            );
          }
          break;

        case 'response.done':
          console.log(`[Grok ${this.sessionId}] Response complete`);
          
          // Check if there's a pending disconnect (after farewell message)
          if (this.pendingDisconnect) {
            const { callId, reason, data, farewellMessage } = this.pendingDisconnect;
            this.pendingDisconnect = null;
            
            if (farewellMessage) {
              console.log(`[Grok ${this.sessionId}] Farewell message generated, waiting for audio playback...`);
              // Send function result to complete the function call properly
              if (callId) {
                this.sendEvent('conversation.item.create', {
                  item: {
                    type: 'function_call_output',
                    call_id: callId,
                    output: JSON.stringify({ success: true, message: 'Call ended gracefully' }),
                  },
                });
              }
              
              // IMPORTANT: Wait for Twilio to finish playing the audio to the user
              // The farewell audio has been generated and sent to Twilio, but we need
              // to give Twilio time to actually play it before disconnecting the call.
              // Estimate: ~1 second per 10 words + 500ms buffer
              const wordCount = farewellMessage.split(' ').length;
              const estimatedDurationMs = (wordCount * 200) + 1000; // 100ms per word + 1s buffer
              
              console.log(`[Grok ${this.sessionId}] Waiting ${estimatedDurationMs}ms for farewell to play (${wordCount} words)`);
              
              setTimeout(() => {
                console.log(`[Grok ${this.sessionId}] Farewell message played, now disconnecting...`);
                // Now safe to disconnect - farewell has been played to the user
                this.callbacks.onFunctionCall('end_call', {
                  reason: reason,
                  collectedData: data,
                });
              }, estimatedDurationMs);
            } else {
              console.log(`[Grok ${this.sessionId}] Response complete, now disconnecting...`);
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
   * Handle function call from conversation item
   */
  handleFunctionCallItem(item) {
    if (item.name && item.arguments) {
      this.handleFunctionCall(item.name, item.arguments, item.call_id);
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
   * Handle function call from AI
   */
  handleFunctionCall(name, argumentsStr, callId) {
    console.log(`[Grok ${this.sessionId}] Function called: ${name}`);
    
    try {
      const args = typeof argumentsStr === 'string' ? JSON.parse(argumentsStr) : argumentsStr;
      console.log(`[Grok ${this.sessionId}] Function args:`, args);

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
        console.log(`[Grok ${this.sessionId}] AI requested to end call. Reason: ${args.reason}`);
        if (args.farewell_message) {
          console.log(`[Grok ${this.sessionId}] Farewell message: ${args.farewell_message}`);
        }
        
        // Store disconnect info - we'll process it after the AI finishes speaking
        this.pendingDisconnect = { 
          callId: callId,
          reason: args.reason, 
          data: args.collectedData,
          farewellMessage: args.farewell_message
        };
        
        // If there's a farewell message, speak it first before disconnecting
        // Do NOT send function result yet - we'll send it after speaking the farewell
        if (args.farewell_message) {
          // Add farewell message to conversation as assistant message
          this.sendEvent('conversation.item.create', {
            item: {
              type: 'message',
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: args.farewell_message,
                },
              ],
            },
          });
          
          // Trigger response to generate audio for the farewell message
          this.sendEvent('response.create', {
            modalities: ['text', 'audio'],
          });
          
          console.log(`[Grok ${this.sessionId}] Speaking farewell message before disconnect`);
        } else {
          // No farewell message - send function result and disconnect immediately
          if (callId) {
            this.sendEvent('conversation.item.create', {
              item: {
                type: 'function_call_output',
                call_id: callId,
                output: JSON.stringify({ success: true, message: 'Call ending' }),
              },
            });
          }
          // Will disconnect in response.done
        }
        
        // Do NOT call onFunctionCall yet - wait for response.done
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
