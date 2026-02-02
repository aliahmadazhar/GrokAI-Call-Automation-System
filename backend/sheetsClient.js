const { google } = require('googleapis');
const path = require('path');
const fs = require('fs');
const config = require('./config');

/**
 * Google Sheets client for saving collected data
 */
class SheetsClient {
  constructor() {
    this.sheets = null;
    this.auth = null;
    this.initialized = false;
  }

  /**
   * Initialize the Google Sheets client
   */
  async initialize() {
    if (this.initialized) return;

    try {
     const credentialsPath = path.resolve(config.sheets.credentialsPath);

      // Check if credentials file exists
      if (!fs.existsSync(credentialsPath)) {
        console.warn('[Sheets] Credentials file not found at:', credentialsPath);
        console.warn('[Sheets] Google Sheets integration is disabled.');
        console.warn('[Sheets] To enable, create a service account and download credentials.json');
        return;
      }

      // Load credentials
      const credentials = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));

      // Create auth client
      this.auth = new google.auth.GoogleAuth({
        credentials,
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
      });

      // Get sheets client
      this.sheets = google.sheets({ version: 'v4', auth: this.auth });
      this.initialized = true;

      console.log('[Sheets] Google Sheets client initialized successfully');

      // Verify connection by getting spreadsheet metadata
      if (config.sheets.spreadsheetId) {
        await this.verifyConnection();
      }
    } catch (error) {
      console.error('[Sheets] Failed to initialize:', error.message);
      this.initialized = false;
    }
  }

  /**
   * Verify connection to the spreadsheet
   */
  async verifyConnection() {
    try {
      const response = await this.sheets.spreadsheets.get({
        spreadsheetId: config.sheets.spreadsheetId,
      });
      console.log('[Sheets] Connected to spreadsheet:', response.data.properties.title);
    } catch (error) {
      console.error('[Sheets] Failed to verify connection:', error.message);
      throw error;
    }
  }

  /**
   * Append collected data to the spreadsheet
   * @param {string} sessionId
   * @param {object} data - appointment/contact data from Stone Home Solutions
   * @param {array} conversationHistory - array of conversation messages
   * @returns {boolean}
   */
  async appendData(sessionId, data, conversationHistory = []) {
    if (!this.initialized || !this.sheets) {
      console.warn('[Sheets] Not initialized, skipping data save');
      console.log('[Sheets] Would have saved:', { sessionId, ...data });
      return false;
    }

    if (!config.sheets.spreadsheetId) {
      console.warn('[Sheets] No spreadsheet ID configured');
      return false;
    }

    try {
      const now = new Date();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      const year = now.getFullYear();
      const hours = String(now.getHours()).padStart(2, '0');
      const minutes = String(now.getMinutes()).padStart(2, '0');
      const seconds = String(now.getSeconds()).padStart(2, '0');
      const timestamp = `${month}/${day}/${year}, ${hours}:${minutes}:${seconds}`;
      

      // Format conversation as JSON string for easy copy-paste
      // Convert to simpler format: [{role, text}, {role, text}, ...]
      const formattedConversation = conversationHistory.map(msg => ({
        role: msg.role,
        text: msg.content,
        time: msg.timestamp
      }));
      
      const conversationJson = formattedConversation.length > 0 
        ? JSON.stringify(formattedConversation, null, 2) 
        : '';
      
      // Extract day name from appointmentDate if available
      let appointmentDay = '';
      if (data.appointmentDate) {
        try {
          // appointmentDate is now in MM/DD/YYYY format (e.g., "02/02/2026")
          const dateParts = data.appointmentDate.split('/');
          if (dateParts.length === 3) {
            const month = parseInt(dateParts[0], 10) - 1; // Month is 0-indexed
            const day = parseInt(dateParts[1], 10);
            const year = parseInt(dateParts[2], 10);
            const dateObj = new Date(year, month, day);
            const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            appointmentDay = dayNames[dateObj.getDay()];
          }
        } catch (error) {
          appointmentDay = '';
        }
      }
      
      // Columns: Timestamp, Marketer ID, First Name, Spouse/Co Owner, Last Name, Phone, Secondary Number, Email, Address, City, Zip, Energy Bills, Appointment Day, Scheduled For, Appointment Time, Marketer Notes, Appt ID, Conversations
      const values = [[
        timestamp,                                  // A: Timestamp
        data.marketer_id_number || '',              // B: Marketer ID (0XX Format)
        data.firstName || '',                       // C: Homeowner First Name
        data.coOwnerName || '',                     // D: Spouse/Co Owner Name
        data.lastName || '',                        // E: Homeowner Last Name
        data.phone || '',                           // F: Phone Number
        '',                                         // G: Secondary Number (not collected)
        '',                                         // H: Email (not collected)
        data.streetAddress || '',                   // I: Address
        data.city || '',                            // J: City
        data.zipCode || '',                         // K: Zip Code
        '',                                         // L: Energy Bills (not collected)
        appointmentDay,                             // M: Appointment Day (e.g., "Monday")
        data.appointmentDate || '',                 // N: Scheduled For (full date)
        data.appointmentTime || '',                 // O: Appointment Time
        '',                                         // P: Marketer Notes (not collected)
        '',                                  // Q: Appt ID
        conversationJson,                           // R: Conversations (NEW - conversation history in JSON)
      ]];

      const response = await this.sheets.spreadsheets.values.append({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sheetName}!A:R`, // 18 columns total
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        resource: { values },
      });

      console.log('[Sheets] Data appended successfully:', {
        sessionId,
        firstName: data.firstName,
        lastName: data.lastName,
        phone: data.phone,
        appointmentConfirmed: data.appointmentConfirmed,
        updatedRange: response.data.updates?.updatedRange,
      });

      return true;
    } catch (error) {
      console.error('[Sheets] Failed to append data:', error.message);
      return false;
    }
  }

  /**
   * Set up headers in the spreadsheet (run once)
   */
  async setupHeaders() {
    if (!this.initialized || !this.sheets) {
      console.warn('[Sheets] Not initialized');
      return false;
    }

    try {
      const headers = [[
        'Timestamp',
        'Marketer ID (0XX Format)',
        'Homeowner First Name',
        'Spouse/Co Owner Name',
        'Homeowner Last Name',
        'Phone Number',
        'Secondary Number',
        'Email',
        'Address',
        'City',
        'Zip Code',
        'Energy Bills',
        'Appointment Day',
        'Scheduled For',
        'Appointment Time',
        'Marketer Notes',
        'Appt ID',
        'Conversations'
      ]];

      await this.sheets.spreadsheets.values.update({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sheetName}!A1:R1`,
        valueInputOption: 'RAW',
        resource: { values: headers },
      });

      console.log('[Sheets] Headers set up successfully');
      return true;
    } catch (error) {
      console.error('[Sheets] Failed to setup headers:', error.message);
      return false;
    }
  }

  /**
   * Read all data from the spreadsheet (for debugging)
   */
  async readAll() {
    if (!this.initialized || !this.sheets) {
      console.warn('[Sheets] Not initialized');
      return [];
    }

    try {
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sheetName}!A:R`,
      });

      return response.data.values || [];
    } catch (error) {
      console.error('[Sheets] Failed to read data:', error.message);
      return [];
    }
  }
}

// Export singleton instance
module.exports = new SheetsClient();

