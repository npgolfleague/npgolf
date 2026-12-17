# Twilio SMS Integration

This document explains how to set up and use the Twilio SMS integration for sending tournament invitations.

## Turning texting on

Texts are sent only when both are on:
- `SMS_ENABLED=true` on the server (the whole site)
- the league's own switch, `league_settings.sms_enabled`, off by default

Only a user with the `super_admin` role can change a league's switch: Billing Entities → Manage Leagues → Texts (`PUT /api/leagues/:id/texting`). League admins see it on Settings but can't change it.

Every text goes through `sendLeagueText` in `src/twilio.js`, which checks both switches and starts the message with the league's name. Use it for any new text.

Players agree to texts when they register or on their Text Messages page. Admins can turn a player's texts off, not on.

## Setup

### 1. Install Twilio Package

The Twilio package has been installed:
```bash
npm install twilio
```

### 2. Configure Environment Variables

Add your Twilio credentials to your `.env` file (copy from `.env.example` if needed):

```env
# Twilio SMS credentials
TWILIO_ACCOUNT_SID=your_twilio_account_sid
TWILIO_AUTH_TOKEN=your_twilio_auth_token
TWILIO_PHONE_NUMBER=+1234567890

# Base URL for SMS links (update to your production URL)
APP_BASE_URL=http://localhost:3000
```

### 3. Get Twilio Credentials

1. Sign up for a Twilio account at [https://www.twilio.com/try-twilio](https://www.twilio.com/try-twilio)
2. Get your **Account SID** and **Auth Token** from the Twilio Console Dashboard
3. Purchase a phone number or use the trial number
4. Add these credentials to your `.env` file

## Features

### SMS Tournament Invitations

The system can send SMS invitations to all active players who have:
- `sms_allowed = 1` in their player profile
- A valid phone number

### How It Works

1. **Admin sends invitation**: From the Tournament Players page, click "📱 Send SMS Invites"
2. **Players receive SMS**: Each player gets a personalized SMS with their name and a unique join link
3. **One-tap join**: Players click the link to automatically join the tournament
4. **Confirmation**: System prevents duplicate joins

### SMS Message Format

```
[League Name]: Hi [Player Name], are you playing in the next tournament? Tap to join: [unique_link]
```

## API Endpoints

### POST `/api/tournaments/:id/invite-sms`

Send SMS invites to all eligible players for a tournament.

**Response:**
```json
{
  "sent": 5,
  "failed": [
    {
      "id": 123,
      "phone": "+1234567890",
      "error": "Invalid phone number"
    }
  ]
}
```

### GET `/api/tournaments/{id}/rsvp?playerId={id}&sig={signature}`

Sign a player up from a link in a text. The signature is made by the server; the response is a web page.

## Frontend Integration

### Tournament Players Page

The Tournament Players page now includes:
- **Send SMS Invites button**: Green button to trigger SMS sending
- **Loading state**: Shows "Sending..." while processing
- **Success message**: Displays count of sent/failed messages
- **Error details**: Shows which messages failed and why

## Testing

### Test Mode (Twilio Trial)

If using a Twilio trial account:
- You can only send SMS to verified phone numbers
- Add test phone numbers in Twilio Console → Phone Numbers → Verified Caller IDs
- Messages will include a trial notice

### Production Testing

1. Ensure at least one player has:
   - `active = 1`
   - `sms_allowed = 1`
   - Valid phone number with country code (e.g., `+12025551234`)

2. Create a tournament

3. Go to Tournament Players page

4. Click "📱 Send SMS Invites"

5. Check the response for success/failure counts

## Player SMS Settings

Players opt in or out on their Text Messages page. US numbers work in any common format; other countries need a leading `+`. Changing a player's number turns their texts off until they agree again.

## Error Handling

The system handles various error scenarios:
- Invalid phone numbers
- Twilio API failures
- No eligible players
- Tournament not found
- Network issues

All errors are logged and returned in the API response for troubleshooting.

## Cost Considerations

- Twilio charges per SMS sent
- Check current pricing at [https://www.twilio.com/sms/pricing](https://www.twilio.com/sms/pricing)
- Monitor usage in Twilio Console
- Consider implementing rate limiting for production use

## Security

- Twilio credentials are stored in environment variables
- Never commit `.env` file to version control
- Use strong authentication for admin endpoints
- Validate phone numbers before sending
- Consider adding CAPTCHA for join links if needed

## Troubleshooting

### SMS Not Sending

1. **Check environment variables**: Ensure TWILIO_* variables are set correctly
2. **Verify phone numbers**: Must include country code
3. **Check Twilio balance**: Ensure account has sufficient credits
4. **Review Twilio logs**: Check Console for delivery status
5. **Verify player settings**: Ensure sms_allowed = 1 and phone is set

### Players Not Receiving SMS

1. **Check the phone number**: US numbers need 10 digits; others need a leading `+` and country code
2. **Verify carrier support**: Some carriers block automated SMS
3. **Check spam filters**: Messages may be filtered
4. **Review Twilio status**: Check for service interruptions

### Invalid Phone Numbers

- US numbers: 10 digits in any common format, such as 202-555-1234
- Other countries: start with + and the country code

## STOP webhook

`POST /api/players/sms-webhook` is off unless `TWILIO_AUTH_TOKEN` is set. It accepts only requests signed by Twilio, and the URL configured in Twilio must start with `APP_BASE_URL`.
