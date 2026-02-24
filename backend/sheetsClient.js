const { google } = require('googleapis');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const timeUtils = require('./timeUtils');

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
      // Use CST (America/Chicago) timezone for timestamp, regardless of server timezone
      const timestamp = timeUtils.getTimestamp();
      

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
      // appointmentDate is in "Weekday, Month Day, Year" format (e.g., "Wednesday, February 11, 2026")
      let appointmentDay = '';
      if (data.appointmentDate) {
        const commaIndex = data.appointmentDate.indexOf(',');
        if (commaIndex > 0) {
          appointmentDay = data.appointmentDate.substring(0, commaIndex);
        }
      }
      
      // Convert "Weekday, Month Day, Year" (e.g. "Wednesday, February 11, 2026") to m/d/y
      // Parse manually to avoid timezone issues with new Date()
      let shortDate = '';
      if (data.appointmentDate) {
        const match = data.appointmentDate.match(/(\w+)\s+(\d{1,2}),?\s*(\d{4})/);
        if (match) {
          const months = { january:1, february:2, march:3, april:4, may:5, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
          const monthNum = months[match[1].toLowerCase()];
          if (monthNum) {
            shortDate = `${monthNum}/${parseInt(match[2])}/${match[3]}`;
          }
        }
      }

      // Strip ALL leading/trailing quote-like characters from a value
      // AI models sometimes wrap values with ' or \u2018 or \u2019 or ` or ´
      const quoteChars = /['\u2018\u2019\u201A`\u00B4\u02BC\u02BB]/;
      const strip = (val) => {
        if (typeof val !== "string") return val;
        const cleaned = val
          .replace(new RegExp(`^${quoteChars.source}+`), '')
          .replace(new RegExp(`${quoteChars.source}+$`), '')
          .trim();
        if (cleaned !== val) {
          console.log(`[Sheets] Stripped quotes from value: "${val.substring(0, 30)}" -> "${cleaned.substring(0, 30)}"`);
        }
        return cleaned;
      };
      // Check if any required fields are missing — if so, save to Sheet2 instead
      const requiredFields = {
        marketer_id_number: data.marketer_id_number,
        firstName: data.firstName,
        lastName: data.lastName,
        phone: data.phone,
        streetAddress: data.streetAddress,
        zipCode: data.zipCode,
        appointmentDay,
        appointmentDate: shortDate,
        appointmentTime: data.appointmentTime,
      };
      const missingFields = Object.entries(requiredFields)
        .filter(([, val]) => !val || !val.trim())
        .map(([key]) => key);
      const hasAllRequired = missingFields.length === 0;

      // Even if all fields are present, the appointment must be confirmed to count as complete.
      // Handles cases where data was collected but scheduling was refused/failed
      // (e.g., spouse won't be present, user declined, marketer mentioned a time that was never confirmed).
      const isConfirmed = data.appointmentConfirmed === true;

      if (!hasAllRequired) {
        console.log(`[Sheets] Missing required fields: ${missingFields.join(', ')} — saving to incomplete sheet`);
      } else if (!isConfirmed) {
        console.log(`[Sheets] All fields present but appointmentConfirmed is false — saving to incomplete sheet`);
      }

      const targetSheet = (hasAllRequired && isConfirmed) ? config.sheets.sheetName : config.sheets.incompleteSheetName;

      // Columns: Timestamp, Marketer ID, First Name, Spouse/Co Owner, Last Name, Phone, Secondary Number, Email, Address, City, Zip, Energy Bills, Appointment Day, Scheduled For, Appointment Time, Marketer Notes, Appt ID, Conversations, Recording URL
      const values = [[
        strip(timestamp),                           // A: Timestamp
        '`' + String(data.marketer_id_number || ''), // B: Marketer ID (0XX Format)
        strip(data.firstName || ''),                // C: Homeowner First Name
        strip(data.coOwnerName || ''),              // D: Spouse/Co Owner Name
        strip(data.lastName || ''),                 // E: Homeowner Last Name
        strip(data.phone || ''),                    // F: Phone Number
        '',                                         // G: Secondary Number (not collected)
        '',                                         // H: Email (not collected)
        strip(data.streetAddress || ''),            // I: Address
        strip(data.city || ''),                     // J: City
        strip(data.zipCode || ''),                  // K: Zip Code
        '',                                         // L: Energy Bills (not collected)
        strip(appointmentDay),                      // M: Appointment Day (e.g., "Monday")
        strip(shortDate),                            // N: Scheduled For (m/d/y)
        strip(data.appointmentTime || ''),          // O: Appointment Time
        '',                                         // P: Marketer Notes (not collected)
        strip(conversationJson),  
        (data.recordingUrl || ''),                           // Q: Conversations (conversation history in JSON)
        '',                                         // R: Appt ID (not collected)
                 // S: Recording Link
      ]];
      console.log('values saving to sheet', values);
      const response = await this.sheets.spreadsheets.values.append({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${targetSheet}!A:S`,
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        resource: { values },
      });

      let savedRowNumber = null;
      const updatedRange = response.data?.updates?.updatedRange;
      if (updatedRange) {
        const match = updatedRange.match(/!A(\d+)/);
        if (match) savedRowNumber = parseInt(match[1]);
      }

      return { success: true, rowNumber: savedRowNumber, sheetName: targetSheet };
    } catch (error) {
      console.error('[Sheets] Failed to append data:', error.message);
      return false;
    }
  }
  async updateRecordingUrl(sheetName, rowNumber, recordingUrl) {
    if (!this.initialized || !this.sheets || !rowNumber) {
      console.warn('[Sheets] Cannot update recording URL - not initialized or missing row number');
      return false;
    }

    try {
      const range = `${sheetName}!S${rowNumber}`;
      await this.sheets.spreadsheets.values.update({
        spreadsheetId: config.sheets.spreadsheetId,
        range,
        valueInputOption: 'USER_ENTERED',
        resource: { values: [[recordingUrl]] },
      });
      console.log(`[Sheets] Updated recording URL in ${range}`);
      return true;
    } catch (error) {
      console.error('[Sheets] Failed to update recording URL:', error.message);
      return false;
    }
  }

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
        'Conversations',
        
        'Appt ID',
        'Recording Link'
     
      ]];

      await this.sheets.spreadsheets.values.update({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sheetName}!A1:S1`,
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
 
  async readAll() {
    if (!this.initialized || !this.sheets) {
      console.warn('[Sheets] Not initialized');
      return [];
    }

    try {
      const response = await this.sheets.spreadsheets.values.get({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sheetName}!A:S`,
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

