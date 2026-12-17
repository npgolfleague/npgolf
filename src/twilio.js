// Text messages (Twilio). Every text goes through sendLeagueText, which checks
// that texting is on for the league it is sent for. sendSMS is not exported, so
// no route can skip that check.
const twilio = require('twilio');
const pool = require('./db');

let client;
const getClient = () => {
  if (!client) {
    const { TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: authToken, TWILIO_API_KEY: apiKey, TWILIO_API_SECRET: apiSecret } = process.env;
    // Use API Key if provided, otherwise fall back to Auth Token
    client = apiKey && apiSecret ? twilio(apiKey, apiSecret, { accountSid }) : twilio(accountSid, authToken);
  }
  return client;
};

class TextingOffError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TextingOffError';
    this.status = 409;
  }
}

const OFF_FOR_SITE = 'Text messages are turned off for the whole site right now.';
const OFF_FOR_LEAGUE = 'Text messages are turned off for this league. Ask the site admin to turn them on.';

// The server-wide switch. It must be on as well as the league's own.
const siteTextingOn = () => process.env.SMS_ENABLED === 'true';

// US numbers are saved in many forms ((813) 555-0100, 8135550100); Twilio uses
// +18135550100. Returns null when it isn't a usable number.
const normalizePhone = (phone) => {
  const raw = String(phone ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
};

// Can this league send texts now? Anything missing counts as off.
const getLeagueTexting = async (leagueId) => {
  const off = (reason, leagueName = null) => ({ on: false, reason, leagueName });
  if (!Number.isInteger(Number(leagueId)) || Number(leagueId) <= 0) return off('A league is required to send a text.');
  const [rows] = await pool.query(
    `SELECT l.name, ls.sms_enabled
     FROM leagues l LEFT JOIN league_settings ls ON ls.league_id = l.id
     WHERE l.id = ? LIMIT 1`,
    [Number(leagueId)]
  );
  const league = rows[0];
  if (!league || Number(league.sms_enabled) !== 1) return off(OFF_FOR_LEAGUE, league?.name);
  if (!siteTextingOn()) return off(OFF_FOR_SITE, league.name);
  return { on: true, reason: null, leagueName: league.name };
};

const sendSMS = (to, body) => getClient().messages.create({ body, from: process.env.TWILIO_PHONE_NUMBER, to });

// Sends one text for a league, starting with the league's name: leagues share
// one number, so the player needs to see who it is from.
// Throws TextingOffError, and sends nothing, when the league's texting is off.
const sendLeagueText = async (leagueId, phone, body) => {
  const texting = await getLeagueTexting(leagueId);
  if (!texting.on) throw new TextingOffError(texting.reason);
  const to = normalizePhone(phone);
  if (!to) throw new Error('The phone number is not valid for texting');
  return sendSMS(to, `${texting.leagueName}: ${body}`);
};

module.exports = { sendLeagueText, getLeagueTexting, siteTextingOn, normalizePhone, TextingOffError };
