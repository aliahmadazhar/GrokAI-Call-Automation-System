const { v4: uuidv4 } = require('uuid');
const redisClient = require('./redisClient');

/**
 * Session manager for voice conversations
 * Supports both Redis (production) and in-memory (fallback) storage
 */
class SessionManager {
  constructor() {
    this.sessions = new Map(); // In-memory fallback
    this.useRedis = false;
  }

  /**
   * Initialize session manager
   * Attempts to use Redis, falls back to in-memory
   */
  async initialize() {
    try {
      const connected = await redisClient.initialize();
      if (connected && redisClient.isReady()) {
        this.useRedis = true;
        console.log('[SessionManager] Using Redis for session storage');
      } else {
        console.log('[SessionManager] Using in-memory storage (Redis unavailable)');
      }
    } catch (error) {
      console.warn('[SessionManager] Failed to initialize Redis, using in-memory storage');
      this.useRedis = false;
    }
  }

  /**
   * Create a new session
   * @returns {string} Session ID
   */
  async createSession() {
    const sessionId = uuidv4();
    const session = {
      id: sessionId,
      createdAt: Date.now(),
      status: 'active',
      conversationHistory: [],
      collectedData: {
        employeeId: null,
        firstName: null,
        lastName: null,
        phone: null,
        zipCode: null,
        city: null,
        streetAddress: null,
        coOwnerName: null,
        coOwners: [],
        appointmentDate: null,
        appointmentTime: null,
        appointmentConfirmed: false,
      },
      metadata: {
        // audioChunksReceived: 0, // NOT USED - commented out to reduce storage
        // lastActivityAt: new Date().toISOString(), // NOT USED - commented out to reduce storage
      },
    };

    if (this.useRedis && redisClient.isReady()) {
      try {
        await redisClient.setSession(sessionId, session);
      } catch (error) {
        console.error('[SessionManager] Redis error, using in-memory fallback:', error.message);
        this.sessions.set(sessionId, session);
      }
    } else {
      this.sessions.set(sessionId, session);
    }

    console.log(`[Session] Created new session: ${sessionId}`);
    return sessionId;
  }

  /**
   * Get session by ID
   * @param {string} sessionId
   * @returns {object|null}
   */
  async getSession(sessionId) {
    if (this.useRedis && redisClient.isReady()) {
      try {
        return await redisClient.getSession(sessionId);
      } catch (error) {
        console.error('[SessionManager] Redis error, using in-memory fallback:', error.message);
        return this.sessions.get(sessionId) || null;
      }
    } else {
      return this.sessions.get(sessionId) || null;
    }
  }

  /**
   * Update session activity timestamp
   * USES ATOMIC TRANSACTION to prevent race conditions
   * @param {string} sessionId
   * NOT USED - Commented out to reduce storage and processing overhead
   */
  // async updateActivity(sessionId) {
  //   if (this.useRedis && redisClient.isReady()) {
  //     try {
  //       // Use atomic transaction to prevent race conditions
  //       await redisClient.updateSessionAtomic(sessionId, (currentSession) => {
  //         currentSession.metadata.lastActivityAt = new Date().toISOString();
  //         return currentSession;
  //       });
  //     } catch (error) {
  //       console.error('[SessionManager] Redis atomic update failed:', error.message);
  //       // Fallback to in-memory
  //       const session = this.sessions.get(sessionId);
  //       if (session) {
  //         session.metadata.lastActivityAt = new Date().toISOString();
  //       }
  //     }
  //   } else {
  //     const session = this.sessions.get(sessionId);
  //     if (session) {
  //       session.metadata.lastActivityAt = new Date().toISOString();
  //     }
  //   }
  // }

  /**
   * Add message to conversation history
   * USES ATOMIC TRANSACTION to prevent race conditions with concurrent messages
   * @param {string} sessionId
   * @param {string} role - 'user' or 'assistant'
   * @param {string} content - Message content
   */
  async addMessage(sessionId, role, content) {
    const message = {
      role,
      content,
      timestamp: new Date().toISOString(),
    };

    if (this.useRedis && redisClient.isReady()) {
      try {
        // Use atomic transaction to prevent race conditions
        await redisClient.updateSessionAtomic(sessionId, (currentSession) => {
          if (!currentSession.conversationHistory) {
            currentSession.conversationHistory = [];
          }
          currentSession.conversationHistory.push(message);
          // currentSession.metadata.lastActivityAt = new Date().toISOString(); // NOT USED - commented out
          return currentSession;
        });
        // Conversation logging removed - already logged in grokClient
      } catch (error) {
        console.error('[SessionManager] Redis atomic update failed:', error.message);
        // Fallback to in-memory
        const session = this.sessions.get(sessionId);
        if (session) {
          session.conversationHistory.push(message);
          // session.metadata.lastActivityAt = new Date().toISOString(); // NOT USED - commented out
        }
      }
    } else {
      const session = this.sessions.get(sessionId);
      if (session) {
        session.conversationHistory.push(message);
        // session.metadata.lastActivityAt = new Date().toISOString(); // NOT USED - commented out
        // Conversation logging removed - already logged in grokClient
      }
    }
  }

  /**
   * Update collected data
   * USES ATOMIC TRANSACTION to prevent race conditions with concurrent updates
   * @param {string} sessionId
   * @param {object} data - Data to merge
   */
  async updateCollectedData(sessionId, data) {
    if (this.useRedis && redisClient.isReady()) {
      try {
        // Use atomic transaction to prevent race conditions
        const updatedSession = await redisClient.updateSessionAtomic(sessionId, (currentSession) => {
          Object.assign(currentSession.collectedData, data);
          return currentSession;
        });
        // Data update logging - only log summary instead of full object
        const keys = Object.keys(data).filter(k => data[k] !== null).join(', ');
        if (keys) console.log(`[Session ${sessionId}] Updated: ${keys}`);
      } catch (error) {
        console.error('[SessionManager] Redis atomic update failed:', error.message);
        // Fallback to in-memory
        const session = this.sessions.get(sessionId);
        if (session) {
          Object.assign(session.collectedData, data);
        }
      }
    } else {
      const session = this.sessions.get(sessionId);
      if (session) {
        Object.assign(session.collectedData, data);
        // Data update logging - only log summary instead of full object
        const keys = Object.keys(data).filter(k => data[k] !== null).join(', ');
        if (keys) console.log(`[Session ${sessionId}] Updated: ${keys}`);
      }
    }
  }

  /**
   * Update session with additional data
   * @param {string} sessionId
   * @param {object} updates - Data to merge into session
   */
  async updateSession(sessionId, updates) {
    if (this.useRedis && redisClient.isReady()) {
      try {
        await redisClient.updateSession(sessionId, updates);
      } catch (error) {
        console.error('[SessionManager] Redis error:', error.message);
        const session = this.sessions.get(sessionId);
        if (session) {
          Object.assign(session, updates);
        }
      }
    } else {
      const session = this.sessions.get(sessionId);
      if (session) {
        Object.assign(session, updates);
      }
    }
  }

  /**
   * Get collected data for session
   * @param {string} sessionId
   * @returns {object|null}
   */
  async getCollectedData(sessionId) {
    const session = await this.getSession(sessionId);
    return session ? session.collectedData : null;
  }

  /**
   * Get full conversation history
   * @param {string} sessionId
   * @returns {array}
   */
  async getConversationHistory(sessionId) {
    const session = await this.getSession(sessionId);
    return session ? session.conversationHistory : [];
  }

  /**
   * Increment audio chunks counter
   * USES ATOMIC TRANSACTION to prevent race conditions with concurrent audio chunks
   * @param {string} sessionId
   * NOT USED - Commented out to reduce storage and processing overhead
   */
  // async incrementAudioChunks(sessionId) {
  //   if (this.useRedis && redisClient.isReady()) {
  //     try {
  //       // Use atomic transaction to prevent race conditions
  //       await redisClient.updateSessionAtomic(sessionId, (currentSession) => {
  //         currentSession.metadata.audioChunksReceived++;
  //         return currentSession;
  //       });
  //     } catch (error) {
  //       console.error('[SessionManager] Redis atomic update failed:', error.message);
  //       // Fallback to in-memory
  //       const session = this.sessions.get(sessionId);
  //       if (session) {
  //         session.metadata.audioChunksReceived++;
  //       }
  //     }
  //   } else {
  //     const session = this.sessions.get(sessionId);
  //     if (session) {
  //       session.metadata.audioChunksReceived++;
  //     }
  //   }
  // }

  /**
   * Mark session as completed
   * USES ATOMIC TRANSACTION to prevent race conditions
   * @param {string} sessionId
   */
  async completeSession(sessionId) {
    if (this.useRedis && redisClient.isReady()) {
      try {
        // Use atomic transaction to prevent race conditions
        await redisClient.updateSessionAtomic(sessionId, (currentSession) => {
          currentSession.status = 'completed';
          currentSession.completedAt = new Date().toISOString();
          return currentSession;
        });
        console.log(`[Session ${sessionId}] Marked as completed`);
      } catch (error) {
        console.error('[SessionManager] Redis atomic update failed:', error.message);
        // Fallback to in-memory
        const session = this.sessions.get(sessionId);
        if (session) {
          session.status = 'completed';
          session.completedAt = new Date().toISOString();
        }
      }
    } else {
      const session = this.sessions.get(sessionId);
      if (session) {
        session.status = 'completed';
        session.completedAt = new Date().toISOString();
        console.log(`[Session ${sessionId}] Marked as completed`);
      }
    }
  }

  /**
   * Delete session (cleanup)
   * @param {string} sessionId
   */
  async deleteSession(sessionId) {
    if (this.useRedis && redisClient.isReady()) {
      try {
        await redisClient.deleteSession(sessionId);
        console.log(`[Session] Deleted session: ${sessionId}`);
        return true;
      } catch (error) {
        console.error('[SessionManager] Redis error:', error.message);
        return false;
      }
    } else {
      const deleted = this.sessions.delete(sessionId);
      if (deleted) {
        console.log(`[Session] Deleted session: ${sessionId}`);
      }
      return deleted;
    }
  }

  /**
   * Get all active sessions (for debugging)
   * @returns {array}
   */
  async getAllSessions() {
    if (this.useRedis && redisClient.isReady()) {
      try {
        const sessionIds = await redisClient.getAllSessions();
        const sessions = [];
        for (const sessionId of sessionIds) {
          const session = await redisClient.getSession(sessionId);
          if (session) sessions.push(session);
        }
        return sessions;
      } catch (error) {
        console.error('[SessionManager] Redis error:', error.message);
        return [];
      }
    } else {
      return Array.from(this.sessions.values());
    }
  }

  /**
   * Check if all required data is collected
   * @param {string} sessionId
   * @returns {boolean}
   */
  async isDataComplete(sessionId) {
    const session = await this.getSession(sessionId);
    if (!session) return false;

    const { firstName, phone, appointmentConfirmed } = session.collectedData;
    return !!(firstName && phone && appointmentConfirmed);
  }
}

// Export singleton instance
module.exports = new SessionManager();






