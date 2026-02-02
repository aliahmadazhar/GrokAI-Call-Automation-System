const { google } = require('googleapis');
const path = require('path');
const fs = require('fs');
const config = require('./config');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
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
      console.log("Sheet Name:", config.sheets.sheetName)
    } catch (error) {
      console.error('[Sheets] Failed to verify connection:', error.message);
      throw error;
    }
  }

  /**
   * Append collected data to the spreadsheet
   * @param {string} sessionId
   * @param {object} data - appointment/contact data from Stone Home Solutions
   * @returns {boolean}
   */
  async appendData(sessionId, data) {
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
      const timestamp = new Date().toISOString();
      // Columns: Timestamp, SessionID, FirstName, LastName, Phone, ZipCode, City, StreetAddress, CoOwner, AppointmentDate, AppointmentTime, Confirmed
      const values = [[
        timestamp,
        sessionId,
        data.firstName || '',
        data.lastName || '',
        data.phone || '',
        data.zipCode || '',
        data.city || '',
        data.streetAddress || '',
        data.coOwnerName || '',
        data.appointmentDate || '',
        data.appointmentTime || '',
        data.appointmentConfirmed ? 'Yes' : 'No',
      ]];

      const response = await this.sheets.spreadsheets.values.append({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sheetName}!A:L`,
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
      const headers = [['Timestamp', 'Session ID', 'Name', 'Email', 'Phone']];

      await this.sheets.spreadsheets.values.update({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sheetName}!A1:E1`,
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
        range: `${config.sheets.sheetName}!A:E`,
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

