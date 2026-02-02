const { createClient } = require('redis');
const config = require('./config');

/**
 * Redis Client for storing session data and context IDs
 * Supports multiple concurrent users calling the bot
 */
class RedisClient {
  constructor() {
    this.client = null;
    this.isConnected = false;
  }

  /**
   * Initialize Redis connection
   */
  async initialize() {
    try {
      console.log('[Redis] Connecting to Redis...');
      
      this.client = createClient({
        url: config.redis.url,
        socket: {
          reconnectStrategy: (retries) => {
            if (retries > 10) {
              console.error('[Redis] Too many reconnection attempts, giving up');
              return new Error('Too many retries');
            }
            return Math.min(retries * 100, 3000);
          },
        },
      });

      // Error handler
      this.client.on('error', (err) => {
        console.error('[Redis] Error:', err.message);
        this.isConnected = false;
      });

      // Connection events
      this.client.on('connect', () => {
        console.log('[Redis] Connecting...');
      });

      this.client.on('ready', () => {
        console.log('[Redis] Connected and ready');
        this.isConnected = true;
      });

      this.client.on('reconnecting', () => {
        console.log('[Redis] Reconnecting...');
      });

      this.client.on('end', () => {
        console.log('[Redis] Connection closed');
        this.isConnected = false;
      });

      // Connect to Redis
      await this.client.connect();
      console.log('[Redis] Successfully connected');
      
      return true;
    } catch (error) {
      console.error('[Redis] Failed to connect:', error.message);
      console.warn('[Redis] Falling back to in-memory storage');
      return false;
    }
  }

  /**
   * Store session data
   * @param {string} sessionId - Session ID
   * @param {object} data - Session data
   * @param {number} ttl - Time to live in seconds (default: 24 hours)
   */
  async setSession(sessionId, data, ttl = 86400) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const key = `session:${sessionId}`;
      await this.client.setEx(key, ttl, JSON.stringify(data));
      return true;
    } catch (error) {
      console.error('[Redis] Failed to set session:', error.message);
      throw error;
    }
  }

  /**
   * Get session data
   * @param {string} sessionId - Session ID
   * @returns {object|null} Session data or null if not found
   */
  async getSession(sessionId) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const key = `session:${sessionId}`;
      const data = await this.client.get(key);
      return data ? JSON.parse(data) : null;
    } catch (error) {
      console.error('[Redis] Failed to get session:', error.message);
      throw error;
    }
  }

  /**
   * Update session data (merge with existing)
   * @param {string} sessionId - Session ID
   * @param {object} updates - Data to merge
   */
  async updateSession(sessionId, updates) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const existingData = await this.getSession(sessionId);
      if (!existingData) {
        throw new Error('Session not found');
      }

      const updatedData = { ...existingData, ...updates };
      await this.setSession(sessionId, updatedData);
      return updatedData;
    } catch (error) {
      console.error('[Redis] Failed to update session:', error.message);
      throw error;
    }
  }

  /**
   * ATOMIC UPDATE: Update session with optimistic locking to prevent race conditions
   * Uses WATCH/MULTI/EXEC pattern for transaction safety
   * @param {string} sessionId - Session ID
   * @param {function} updateFn - Function that takes current data and returns updated data
   * @param {number} maxRetries - Maximum number of retry attempts (default: 3)
   * @returns {object} Updated session data
   */
  async updateSessionAtomic(sessionId, updateFn, maxRetries = 3) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    const key = `session:${sessionId}`;
    let retries = 0;

    while (retries < maxRetries) {
      try {
        // Start watching the key for changes
        await this.client.watch(key);

        // Get current value
        const currentData = await this.client.get(key);
        if (!currentData) {
          await this.client.unwatch();
          throw new Error('Session not found');
        }

        const parsedData = JSON.parse(currentData);
        
        // Apply the update function
        const updatedData = updateFn(parsedData);

        // Execute transaction
        const multi = this.client.multi();
        multi.setEx(key, 86400, JSON.stringify(updatedData));
        
        const result = await multi.exec();

        // If result is null, transaction failed (key was modified)
        if (result === null) {
          retries++;
          console.log(`[Redis] Transaction conflict for ${sessionId}, retry ${retries}/${maxRetries}`);
          
          if (retries >= maxRetries) {
            throw new Error('Transaction failed after max retries (race condition)');
          }
          
          // Small delay before retry
          await new Promise(resolve => setTimeout(resolve, 10 * retries));
          continue;
        }

        // Success!
        return updatedData;
      } catch (error) {
        await this.client.unwatch();
        console.error('[Redis] Atomic update failed:', error.message);
        throw error;
      }
    }

    throw new Error('Max retries exceeded for atomic update');
  }

  /**
   * Delete session
   * @param {string} sessionId - Session ID
   */
  async deleteSession(sessionId) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const key = `session:${sessionId}`;
      await this.client.del(key);
      return true;
    } catch (error) {
      console.error('[Redis] Failed to delete session:', error.message);
      throw error;
    }
  }

  /**
   * Map call SID to session ID (for Twilio)
   * @param {string} callSid - Twilio call SID
   * @param {string} sessionId - Session ID
   * @param {number} ttl - Time to live in seconds (default: 24 hours)
   */
  async mapCallToSession(callSid, sessionId, ttl = 86400) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const key = `call:${callSid}`;
      await this.client.setEx(key, ttl, sessionId);
      return true;
    } catch (error) {
      console.error('[Redis] Failed to map call to session:', error.message);
      throw error;
    }
  }

  /**
   * Get session ID from call SID
   * @param {string} callSid - Twilio call SID
   * @returns {string|null} Session ID or null if not found
   */
  async getSessionFromCall(callSid) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const key = `call:${callSid}`;
      return await this.client.get(key);
    } catch (error) {
      console.error('[Redis] Failed to get session from call:', error.message);
      throw error;
    }
  }

  /**
   * Get all active sessions (for debugging)
   * @returns {array} Array of session IDs
   */
  async getAllSessions() {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const keys = await this.client.keys('session:*');
      return keys.map(key => key.replace('session:', ''));
    } catch (error) {
      console.error('[Redis] Failed to get all sessions:', error.message);
      throw error;
    }
  }

  /**
   * Add message to conversation history
   * @param {string} sessionId - Session ID
   * @param {object} message - Message object {role, content, timestamp}
   */
  async addMessage(sessionId, message) {
    if (!this.isConnected || !this.client) {
      throw new Error('Redis not connected');
    }

    try {
      const session = await this.getSession(sessionId);
      if (!session) {
        throw new Error('Session not found');
      }

      if (!session.conversationHistory) {
        session.conversationHistory = [];
      }

      session.conversationHistory.push(message);
      // session.metadata.lastActivityAt = new Date().toISOString(); // NOT USED - commented out
      
      await this.setSession(sessionId, session);
      return true;
    } catch (error) {
      console.error('[Redis] Failed to add message:', error.message);
      throw error;
    }
  }

  /**
   * Check if Redis is connected
   * @returns {boolean}
   */
  isReady() {
    return this.isConnected && this.client && this.client.isOpen;
  }

  /**
   * Close Redis connection
   */
  async close() {
    if (this.client) {
      await this.client.quit();
      this.isConnected = false;
      console.log('[Redis] Connection closed');
    }
  }

  /**
   * Ping Redis to check connection
   */
  async ping() {
    if (!this.isConnected || !this.client) {
      return false;
    }

    try {
      const response = await this.client.ping();
      return response === 'PONG';
    } catch (error) {
      console.error('[Redis] Ping failed:', error.message);
      return false;
    }
  }
}

// Export singleton instance
module.exports = new RedisClient();
