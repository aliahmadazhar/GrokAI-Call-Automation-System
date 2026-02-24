const fetch = require('node-fetch');
const config = require('./config');

/**
 * AI-powered data extraction using Grok
 * Analyzes full conversation transcript to extract appointment/contact information
 */

/**
 * Returns empty result object for error cases
 */
function getEmptyResult() {
  return {
    marketer_id_number: null,
    firstName: null,
    lastName: null,
    phone: null,
    zipCode: null,
    city: null,
    streetAddress: null,
    coOwnerName: null,
    appointmentDate: null,
    appointmentTime: null,
    appointmentConfirmed: false,
  };
}

/**
 * Extract contact information from conversation using AI
 * @param {array} conversationHistory - Array of {role, content} messages
 * @returns {object} - Extracted data {name, email, phone}
 */
async function extractFromConversation(conversationHistory) {
  if (!config.xai.apiKey || conversationHistory.length === 0) {
    console.log('[AIExtractor] No API key or empty conversation');
    return getEmptyResult();
  }

  try {
    // Build conversation text
    const conversationText = conversationHistory
      .map((msg) => `${msg.role.toUpperCase()}: ${msg.content}`)
      .join('\n');

    console.log('\n==================================================');
    console.log('[AIExtractor] CONVERSATION TRANSCRIPT:');
    console.log('==================================================');
    console.log(conversationText);
    console.log('==================================================\n');
    
    console.log('[AIExtractor] Sending to Grok Chat API for extraction...');

    const response = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.xai.apiKey}`,
      },
      body: JSON.stringify({
        model: 'grok-2-mini', // Cheaper model - sufficient for JSON extraction
        messages: [
          {
            role: 'system',
            content: `You are a data extraction assistant for Stone Home Solutions appointment scheduling. Analyze the conversation transcript and extract the following information that the homeowner provided:

- marketer_id_number: The team member/marketer ID number in 3-digit format (e.g., "001", "011", "023"). IMPORTANT: Always format with leading zeros to make it exactly 3 digits. Remove any non-digit characters first.
- firstName: The homeowner's first name
- lastName: The homeowner's last name
- phone: The homeowner's phone number
- zipCode: The ZIP code
- city: The city name
- streetAddress: The full street address
- coOwnerName: Name of spouse/partner/co-owner if mentioned (null if single decision-maker)
- appointmentDate: The scheduled appointment date in full format (e.g., "Wednesday, January 22, 2026"). NEVER use "today", "tomorrow", or relative dates - always provide the complete date.
- appointmentTime: The scheduled appointment time (e.g., "5:00 PM")
- appointmentConfirmed: true if appointment was successfully scheduled, false otherwise

Return ONLY a valid JSON object with these fields. If a field was not provided or is unclear, use null.
IMPORTANT: Do NOT wrap values in backticks, single quotes, or any extra punctuation. Return plain string values only.

Example output:
{"marketer_id_number": "001", "firstName": "John", "lastName": "Smith", "phone": "555-123-4567", "zipCode": "75001", "city": "Dallas", "streetAddress": "123 Main St", "coOwnerName": "Mary", "appointmentDate": "Wednesday, January 22, 2026", "appointmentTime": "5:00 PM", "appointmentConfirmed": true}

If appointment was not scheduled:
{"marketer_id_number": "011", "firstName": "John", "lastName": "Smith", "phone": null, "zipCode": null, "city": null, "streetAddress": null, "coOwnerName": null, "appointmentDate": null, "appointmentTime": null, "appointmentConfirmed": false}`,
          },
          {
            role: 'user',
            content: `Extract the contact information from this conversation:\n\n${conversationText}`,
          },
        ],
        temperature: 0.1,
        max_tokens: 200,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[AIExtractor] API error:', errorText);
      return getEmptyResult();
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;

    console.log('[AIExtractor] Raw API response content:', content);

    if (!content) {
      console.log('[AIExtractor] No content in response');
      return getEmptyResult();
    }

    // Parse JSON from response
    try {
      // Extract JSON from the response (handle markdown code blocks)
      let jsonStr = content;
      if (content.includes('```')) {
        const match = content.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (match) {
          jsonStr = match[1].trim();
        }
      }

      const extracted = JSON.parse(jsonStr);
      
      console.log('\n==================================================');
      console.log('[AIExtractor] EXTRACTED DATA FROM API:');
      console.log('==================================================');
      console.log(JSON.stringify(extracted, null, 2));
      console.log('==================================================\n');

      // Format marketer_id_number to 3-digit format with leading zeros
      let marketerIdNumber = null;
      if (extracted.marketer_id_number) {
        const idStr = extracted.marketer_id_number.toString().replace(/\D/g, ''); // Remove non-digits
        marketerIdNumber = idStr.padStart(3, '0');
      }

      return {
        marketer_id_number: marketerIdNumber,
        firstName: extracted.firstName || null,
        lastName: extracted.lastName || null,
        phone: extracted.phone || null,
        zipCode: extracted.zipCode || null,
        city: extracted.city || null,
        streetAddress: extracted.streetAddress || null,
        coOwnerName: extracted.coOwnerName || null,
        appointmentDate: extracted.appointmentDate || null,
        appointmentTime: extracted.appointmentTime || null,
        appointmentConfirmed: extracted.appointmentConfirmed || false,
      };
    } catch (parseError) {
      console.error('[AIExtractor] Failed to parse JSON:', content);
      return getEmptyResult();
    }
  } catch (error) {
    console.error('[AIExtractor] Error:', error.message);
    return getEmptyResult();
  }
}

module.exports = {
  extractFromConversation,
};

