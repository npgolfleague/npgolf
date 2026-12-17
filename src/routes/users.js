const express = require('express');
const pool = require('../db');
const { quotasFromHistory } = require('../utils/leagueQuota');
const { passwordProblem, hashPassword } = require('../utils/passwords');
const { sendLeagueText, getLeagueTexting, normalizePhone, TextingOffError } = require('../twilio');
const { getLeagueId } = require('../utils/league');
const { rebuildLeaguePayouts } = require('../payouts');
const { getCurrentSeason } = require('../seasons');
const { requireAdmin, requireAuth, requireSuperAdmin, isSuperAdminRole, isAdminCapableRole } = require('../middleware/admin');
const { hideContacts } = require('../utils/privacy');
const { escapeHtml, htmlPageHeaders } = require('../utils/html');
const { requireSignedLink } = require('../utils/signedLinks');
const { requireTwilioSignature } = require('../middleware/twilio');
const router = express.Router();

const ALLOWED_PLAYER_ROLES = new Set(['player', 'league_admin', 'admin', 'super_admin']);

function normalizeRequestedRole(role) {
  if (role === undefined || role === null || role === '') return 'player';
  return String(role);
}

function canActorAssignRole(actorRole, requestedRole) {
  if (!ALLOWED_PLAYER_ROLES.has(requestedRole)) return false;
  if (requestedRole === 'super_admin') {
    return actorRole === 'super_admin';
  }
  if (actorRole === 'league_admin' && requestedRole === 'admin') {
    return false;
  }
  return true;
}


// GET /api/users - list players
router.get('/', requireAuth, async (req, res) => {
  try {
    const leagueId = getLeagueId(req);
    // Keep this league's payouts current (paid flags and winners can change
    // after completion), then read this league's totals.
    await rebuildLeaguePayouts(pool, leagueId);
    // Totals are for the current season only, so a new season starts at 0.
    const season = await getCurrentSeason(pool, leagueId);
    let query = `SELECT p.id, p.name, p.email, p.phone, p.sex, lp.quota_18, lp.quota_9,
                 COALESCE(lpt.fedex_points, 0) AS fedex_points,
                 COALESCE(lpt.tournaments_played, 0) AS tournaments_played,
                 COALESCE(lpt.prize_money, 0) AS prize_money,
                 p.role, p.active, p.sms_allowed, p.email_allowed, p.created_at
                 FROM players p
                 INNER JOIN league_players lp ON p.id = lp.player_id
                 LEFT JOIN league_player_season_totals lpt
                   ON lpt.league_id = lp.league_id AND lpt.player_id = p.id AND lpt.season_id = ?
                 WHERE lp.league_id = ?`;
    let params = [season.id, leagueId];

    query += ' ORDER BY fedex_points DESC, p.name ASC';
    
    const [rows] = await pool.query(query, params);
    res.json(await hideContacts(req, rows));
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/users - create player { name, email, password?, phone?, sex?, active?, quota_18?, quota_9? }
// If `password` is provided it will be hashed before storing. Password is nullable
// to preserve backwards compatibility.
router.post('/', requireAdmin, async (req, res) => {
  const {
    name,
    email,
    password,
    phone,
    sex,
    active,
    quota_18,
    quota_9,
    role,
    email_allowed
  } = req.body;
  if (!name || !email) return res.status(400).json({ error: 'name and email are required' });

  try {
    let hashed = null;
    if (password) {
      const problem = passwordProblem(password, { name, email });
      if (problem) return res.status(400).json({ error: problem });
      hashed = await hashPassword(password);
    }

    const activeValue = active !== undefined ? active : 1;
    const requestedRole = normalizeRequestedRole(role);

    if (!canActorAssignRole(req.user.role, requestedRole)) {
      return res.status(403).json({ error: 'You are not allowed to assign that role' });
    }
    
    // Get billing_entity_id from league context
    if (!req.league || !req.league.billing_entity_id) {
      return res.status(400).json({ error: 'billing_entity_id is required (must access via league context)' });
    }
    
    // Check if a player with this email already exists in this league
    const [existingInLeague] = await pool.query(
      `SELECT p.id, p.name, p.email 
       FROM players p
       INNER JOIN league_players lp ON p.id = lp.player_id
       WHERE lp.league_id = ? AND p.email = ?
       LIMIT 1`,
      [req.league.id, email]
    );
    
    if (existingInLeague.length > 0) {
      return res.status(409).json({ 
        error: `A player with email ${email} already exists in this league`,
        player: existingInLeague[0]
      });
    }
    
    const [result] = await pool.execute(
      `INSERT INTO players (
        billing_entity_id, name, email, phone, sex, active,
        role, sms_allowed, email_allowed, password
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.league.billing_entity_id,
        name,
        email,
        phone || null,
        sex || null,
        activeValue,
        requestedRole,
        0, // only the player can agree to texts
        email_allowed !== undefined ? email_allowed : 1,
        hashed
      ]
    );
    const insertedId = result.insertId;
    
    // Add the player to the league
    if (req.league && req.league.id) {
      try {
        // Quota is stored per league on the membership row.
        await pool.query(
          'INSERT IGNORE INTO league_players (league_id, player_id, quota_18, quota_9) VALUES (?, ?, ?, ?)',
          [req.league.id, insertedId, quota_18 || null, quota_9 || null]
        );
        console.log(`Player ${insertedId} added to league ${req.league.id} (${req.league.name})`);
      } catch (leagueErr) {
        console.error('Failed to add player to league:', leagueErr);
        // Don't fail player creation if league association fails
      }
    }
    
    const [rows] = await pool.query(
      `SELECT p.id, p.name, p.email, p.phone, p.sex, p.active, lp.quota_18, lp.quota_9, p.sms_allowed, p.email_allowed, p.created_at
       FROM players p
       LEFT JOIN league_players lp ON lp.player_id = p.id AND lp.league_id = ?
       WHERE p.id = ?`,
      [req.league.id, insertedId]
    );
    
    // No text goes to a new player: they haven't agreed to any yet.

    // Log successful creation for easier debugging (id and email only)
    try {
      console.log(`Player created id=${insertedId} email=${email}`);
    } catch (logErr) {
      // ensure logging errors don't interfere with response
      console.error('Logging error', logErr);
    }
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/users/refresh-quotas - Recalculate quota_9 and quota_18 from the latest 7 rounds (admin only)
router.post('/refresh-quotas', requireAdmin, async (req, res) => {
  try {
    // Quota is per league: refresh only the current league's quotas.
    const leagueId = getLeagueId(req);
    const [quotaRows] = await pool.query('SELECT * FROM quota WHERE league_id = ?', [leagueId]);

    let updated18 = 0;
    let updated9 = 0;
    let playersTouched = 0;

    for (const quotaRow of quotaRows) {
      const quotas = quotasFromHistory(quotaRow);
      if (quotas.quota_9 === null) {
        continue;
      }

      await pool.execute(
        'UPDATE league_players SET quota_9 = ?, quota_18 = ? WHERE player_id = ? AND league_id = ?',
        [quotas.quota_9, quotas.quota_18, quotaRow.player_id, leagueId]
      );
      updated18++;
      updated9++;

      playersTouched++;
    }

    const prizePlayersTouched = await rebuildLeaguePayouts(pool, leagueId);

    res.json({
      message: 'Quota values refreshed successfully',
      playersTouched,
      updated18,
      updated9,
      prizePlayersTouched
    });
  } catch (err) {
    console.error('Error refreshing quota values:', err);
    res.status(500).json({ error: 'Failed to refresh quota values' });
  }
});

// PUT /api/users/:id - update player
router.put('/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  // FedEx points, tournaments played and prize money are calculated per league
  // from results (league_player_totals), so they are not editable here.
  const { name, email, phone, sex, quota_18, quota_9, active, role, default_tee_name } = req.body;
  
  try {
    const leagueId = getLeagueId(req);
    const [targetRows] = await pool.query(
      `SELECT p.id, p.role, p.email, p.phone, p.active, p.sms_allowed
       FROM players p
       INNER JOIN league_players lp ON lp.player_id = p.id
       WHERE p.id = ? AND lp.league_id = ?
       LIMIT 1`,
      [id, leagueId]
    );

    if (targetRows.length === 0) {
      return res.status(404).json({ error: 'Player not found in this league' });
    }

    const target = targetRows[0];

    if (isSuperAdminRole(target.role) && !isSuperAdminRole(req.user.role)) {
      return res.status(403).json({ error: 'League admins cannot edit admin players' });
    }

    // Changing an account's email lets whoever controls it reset the password,
    // so a league admin can't change another admin's.
    if (email !== undefined && !isSuperAdminRole(req.user.role)
      && isAdminCapableRole(target.role) && Number(target.id) !== Number(req.user.id)
      && email !== target.email) {
      return res.status(403).json({ error: "League admins cannot change another admin's email" });
    }

    if (role !== undefined) {
      const requestedRole = String(role);
      if (!canActorAssignRole(req.user.role, requestedRole)) {
        return res.status(403).json({ error: 'You are not allowed to assign that role' });
      }
    }

    // Email, role and active belong to the account, so they count in every
    // league the player is in. One league's admin can't change them for the others.
    const accountChange = (email !== undefined && email !== target.email)
      || (role !== undefined && String(role) !== target.role)
      || (active !== undefined && Number(active) !== Number(target.active));
    if (accountChange && !isSuperAdminRole(req.user.role) && Number(target.id) !== Number(req.user.id)) {
      const [otherLeagues] = await pool.query(
        'SELECT 1 FROM league_players WHERE player_id = ? AND league_id <> ? LIMIT 1',
        [id, leagueId]
      );
      if (otherLeagues.length > 0) {
        return res.status(403).json({ error: 'This player is also in another league. Ask the site admin to change their email, role or active status.' });
      }
    }

    // Build dynamic update query based on provided fields
    const updates = [];
    const values = [];
    
    if (name !== undefined) { updates.push('name = ?'); values.push(name); }
    if (email !== undefined) { updates.push('email = ?'); values.push(email); }
    if (phone !== undefined) { updates.push('phone = ?'); values.push(phone); }
    if (sex !== undefined) { updates.push('sex = ?'); values.push(sex); }
    if (active !== undefined) { updates.push('active = ?'); values.push(active); }
    if (role !== undefined) { updates.push('role = ?'); values.push(role); }
    // Only the player can agree to texts (PUT /me/texting), and only for the
    // number they agreed with. An admin can turn texts off.
    const sameNumber = (a, b) => (normalizePhone(a) ?? (a || '')) === (normalizePhone(b) ?? (b || ''));
    const newNumber = phone !== undefined && !sameNumber(phone, target.phone);
    const turnedOff = req.body.sms_allowed !== undefined && !Number(req.body.sms_allowed);
    if (newNumber || turnedOff) updates.push('sms_allowed = 0');
    else if (Number(req.body.sms_allowed) && !Number(target.sms_allowed)) {
      return res.status(403).json({ error: 'Only the player can agree to text messages, from their own Text Messages page' });
    }
    if (req.body.email_allowed !== undefined) { updates.push('email_allowed = ?'); values.push(req.body.email_allowed); }
    if (default_tee_name !== undefined) { updates.push('default_tee_name = ?'); values.push(default_tee_name || null); }
    
    // Quota belongs to this league's membership row, not the player.
    const quotaUpdates = [];
    const quotaValues = [];
    if (quota_18 !== undefined) { quotaUpdates.push('quota_18 = ?'); quotaValues.push(quota_18); }
    if (quota_9 !== undefined) { quotaUpdates.push('quota_9 = ?'); quotaValues.push(quota_9); }

    if (updates.length === 0 && quotaUpdates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    
    if (updates.length > 0) {
      values.push(id);
      await pool.execute(`UPDATE players SET ${updates.join(', ')} WHERE id = ?`, values);
    }
    if (quotaUpdates.length > 0) {
      quotaValues.push(id, leagueId);
      await pool.execute(
        `UPDATE league_players SET ${quotaUpdates.join(', ')} WHERE player_id = ? AND league_id = ?`,
        quotaValues
      );
    }
    const season = await getCurrentSeason(pool, leagueId);
    const [rows] = await pool.query(
      `SELECT p.id, p.name, p.email, p.phone, p.sex, lp.quota_18, lp.quota_9,
              COALESCE(lpt.fedex_points, 0) AS fedex_points,
              COALESCE(lpt.tournaments_played, 0) AS tournaments_played,
              COALESCE(lpt.prize_money, 0) AS prize_money,
              p.role, p.active, p.sms_allowed, p.email_allowed, p.default_tee_name, p.created_at
       FROM players p
       LEFT JOIN league_players lp ON lp.player_id = p.id AND lp.league_id = ?
       LEFT JOIN league_player_season_totals lpt
         ON lpt.league_id = lp.league_id AND lpt.player_id = p.id AND lpt.season_id = ?
       WHERE p.id = ?`,
      [leagueId, season.id, id]
    );
    
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }
    
    res.json(rows[0]);
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/players/me/texting - the signed-in player's own choice about texts
router.get('/me/texting', requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT phone, sms_allowed FROM players WHERE id = ? LIMIT 1', [req.user.id]);
    const texting = await getLeagueTexting(getLeagueId(req));
    return res.json({ phone: rows[0]?.phone || null, sms_allowed: Number(rows[0]?.sms_allowed) === 1, league_texting_on: texting.on });
  } catch (err) {
    console.error('DB error', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

// PUT /api/players/me/texting { sms_allowed: boolean } - agree to texts, or stop them
router.put('/me/texting', requireAuth, async (req, res) => {
  const { sms_allowed } = req.body || {};
  if (typeof sms_allowed !== 'boolean') return res.status(400).json({ error: 'sms_allowed must be true or false' });
  try {
    if (sms_allowed) {
      const [rows] = await pool.query('SELECT phone FROM players WHERE id = ? LIMIT 1', [req.user.id]);
      if (!normalizePhone(rows[0]?.phone)) {
        return res.status(400).json({ error: 'There is no valid mobile number on your account. Ask your league admin to add it.' });
      }
    }
    await pool.execute('UPDATE players SET sms_allowed = ? WHERE id = ?', [sms_allowed ? 1 : 0, req.user.id]);
    return res.json({ sms_allowed });
  } catch (err) {
    console.error('DB error', err);
    return res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/users/:id/sms-opt-in - Opt in to SMS notifications
router.get('/:id/sms-opt-in', htmlPageHeaders, requireSignedLink((req) => ['sms-opt-in', req.params.id]), async (req, res) => {
  const { id } = req.params;
  
  try {
    // Get player info
    const [playerRows] = await pool.query('SELECT id, name, phone, sms_allowed FROM players WHERE id = ?', [id]);
    if (playerRows.length === 0) {
      return res.status(404).send('<h1>Player not found</h1>');
    }
    
    const player = playerRows[0];
    
    // Check if already opted in
    if (player.sms_allowed) {
      return res.send(`
        <html>
          <head><title>Already Opted In</title></head>
          <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px;">
            <h1>✓ Already Opted In</h1>
            <p>Hi <strong>${escapeHtml(player.name)}</strong>,</p>
            <p>You're already receiving text messages.</p>
            <p style="margin-top: 30px; color: #666;">Reply 'STOP' to any message to opt out.</p>
          </body>
        </html>
      `);
    }
    
    // Update sms_allowed flag
    await pool.execute('UPDATE players SET sms_allowed = 1 WHERE id = ?', [id]);
    console.log(`Player ${player.name} (${id}) opted in to SMS notifications`);
    
    // Send confirmation
    res.send(`
      <html>
        <head><title>SMS Opt-In Confirmed</title></head>
        <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px;">
          <h1>✓ SMS Notifications Enabled!</h1>
          <p>Thanks <strong>${escapeHtml(player.name)}</strong>!</p>
          <p>You'll now receive tournament notifications and updates via text message.</p>
          <p style="margin-top: 30px; color: #666;">
            You can opt out at any time by replying 'STOP' to any message.
          </p>
        </body>
      </html>
    `);
  } catch (err) {
    console.error('Error processing SMS opt-in:', err);
    res.status(500).send('<h1>Error processing your request. Please contact the administrator.</h1>');
  }
});

// GET /api/users/:id/email-opt-in - Opt in to email notifications
router.get('/:id/email-opt-in', htmlPageHeaders, requireSignedLink((req) => ['email-opt-in', req.params.id]), async (req, res) => {
  const { id } = req.params;
  
  try {
    // Get player info
    const [playerRows] = await pool.query('SELECT id, name, email, email_allowed FROM players WHERE id = ?', [id]);
    if (playerRows.length === 0) {
      return res.status(404).send('<h1>Player not found</h1>');
    }
    
    const player = playerRows[0];
    
    // Check if already opted in
    if (player.email_allowed) {
      return res.send(`
        <html>
          <head>
            <title>Already Opted In</title>
            <meta name="viewport" content="width=device-width, initial-scale=1">
          </head>
          <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px; background-color: #f0f8f0;">
            <div style="max-width: 500px; margin: 0 auto; background: white; padding: 40px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
              <h1 style="color: #4CAF50;">✓ Already Opted In</h1>
              <p>Hi <strong>${escapeHtml(player.name)}</strong>,</p>
              <p>You're already receiving email notifications.</p>
              <p style="margin-top: 30px; color: #666;">Contact admin to opt out of emails.</p>
            </div>
          </body>
        </html>
      `);
    }
    
    // Update email_allowed flag
    await pool.execute('UPDATE players SET email_allowed = 1 WHERE id = ?', [id]);
    console.log(`Player ${player.name} (${id}) opted in to email notifications`);
    
    // Send confirmation
    res.send(`
      <html>
        <head>
          <title>Email Opt-In Confirmed</title>
          <meta name="viewport" content="width=device-width, initial-scale=1">
        </head>
        <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px; background-color: #f0f8f0;">
          <div style="max-width: 500px; margin: 0 auto; background: white; padding: 40px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
            <h1 style="color: #4CAF50;">✓ Email Notifications Enabled!</h1>
            <p>Thanks <strong>${escapeHtml(player.name)}</strong>!</p>
            <p>You'll now receive tournament notifications and updates via email.</p>
            <p style="margin-top: 30px; color: #666;">
              Contact the administrator if you wish to opt out of emails.
            </p>
          </div>
        </body>
      </html>
    `);
  } catch (err) {
    console.error('Error processing email opt-in:', err);
    res.status(500).send('<h1>Error processing your request. Please contact the administrator.</h1>');
  }
});

// GET /api/users/:id/leagues - the leagues a player belongs to (site admins)
router.get('/:id/leagues', requireSuperAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT l.id, l.name FROM league_players lp
       JOIN leagues l ON l.id = lp.league_id
       WHERE lp.player_id = ? ORDER BY l.name`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('Error fetching player leagues:', err);
    res.status(500).json({ error: "Failed to load the player's leagues" });
  }
});

// Takes a player out of one league and the rounds there they haven't played yet.
// Their account and the rounds they have played stay.
async function removeFromLeague(connection, playerId, leagueId) {
  await connection.execute(
    `DELETE tp FROM tournament_players tp
     JOIN tournament t ON t.id = tp.tournament_id
     WHERE tp.player_id = ? AND t.league_id = ?
       AND NOT EXISTS (SELECT 1 FROM scores s WHERE s.tournament_id = t.id AND s.player_id = tp.player_id)
       AND NOT EXISTS (SELECT 1 FROM tournament_paradise_points pp WHERE pp.tournament_id = t.id)`,
    [playerId, leagueId]
  );
  await connection.execute('DELETE FROM league_players WHERE player_id = ? AND league_id = ?', [playerId, leagueId]);
}

// DELETE /api/users/:id
// A league admin can only take the player out of this league. A site admin says
// which: { league_ids: [1, 3] } takes them out of those leagues, and
// { permanent: true } deletes the player and all related data in every league.
router.delete('/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const connection = await pool.getConnection();
  
  try {
    const leagueId = getLeagueId(req);
    const [targetRows] = await connection.query(
      `SELECT p.id, p.role
       FROM players p
       INNER JOIN league_players lp ON lp.player_id = p.id
       WHERE p.id = ? AND lp.league_id = ?
       LIMIT 1`,
      [id, leagueId]
    );

    if (targetRows.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Player not found in this league' });
    }

    const target = targetRows[0];
    if (isSuperAdminRole(target.role) && !isSuperAdminRole(req.user.role)) {
      connection.release();
      return res.status(403).json({ error: 'League admins cannot delete admin players' });
    }

    let leagueIds = [leagueId];
    const permanent = isSuperAdminRole(req.user.role) && req.body?.permanent === true;
    if (isSuperAdminRole(req.user.role) && !permanent) {
      const asked = Array.isArray(req.body?.league_ids) ? req.body.league_ids : [];
      leagueIds = [...new Set(asked.map(Number))];
      if (leagueIds.length === 0) {
        connection.release();
        return res.status(400).json({ error: 'Choose which leagues to remove the player from. If you see no choices, refresh the page.' });
      }
      const [memberships] = await connection.query('SELECT league_id FROM league_players WHERE player_id = ?', [id]);
      const current = new Set(memberships.map((row) => Number(row.league_id)));
      if (!leagueIds.every((league) => current.has(league))) {
        connection.release();
        return res.status(400).json({ error: 'The player is not in one of those leagues. Refresh the page and try again.' });
      }
    }

    await connection.beginTransaction();

    if (!permanent) {
      for (const league of leagueIds) await removeFromLeague(connection, id, league);
      await connection.commit();
      connection.release();
      console.log(`Player ${id} removed from league ${leagueIds.join(', ')}`);
      return res.json({ message: leagueIds.length === 1 ? 'Player removed from the league' : `Player removed from ${leagueIds.length} leagues` });
    }
    
    // Delete from all related tables in the correct order
    // Delete scores first (references player_id, tournament_id, hole_id)
    await connection.execute('DELETE FROM scores WHERE player_id = ?', [id]);
    
    // Delete tournament registrations
    await connection.execute('DELETE FROM tournament_players WHERE player_id = ?', [id]);
    
    // Delete quota records
    await connection.execute('DELETE FROM quota WHERE player_id = ?', [id]);
    
    // Delete skins_quota records
    await connection.execute('DELETE FROM skins_quota WHERE player_id = ?', [id]);
    
    // Finally delete the player
    const [result] = await connection.execute('DELETE FROM players WHERE id = ?', [id]);
    
    if (result.affectedRows === 0) {
      await connection.rollback();
      connection.release();
      return res.status(404).json({ error: 'Player not found' });
    }

    await connection.commit();
    connection.release();
    
    console.log(`Player ${id} and all related data permanently deleted`);
    res.json({ message: 'Player and all related data deleted successfully' });
  } catch (err) {
    await connection.rollback();
    connection.release();
    console.error('Error deleting player:', err);
    res.status(500).json({ error: 'Failed to delete player' });
  }
});

// POST /api/users/:id/send-sms - Send SMS to a single player (admin only)
router.post('/:id/send-sms', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { message } = req.body;
  
  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }
  // Without a league in the address we can't tell which league this text is for.
  if (!req.league?.id) {
    return res.status(400).json({ error: "Open the league's own page to text a player" });
  }
  
  try {
    const texting = await getLeagueTexting(req.league.id);
    if (!texting.on) return res.status(409).json({ error: texting.reason });

    // Get player info
    const [players] = await pool.query(
      `SELECT p.name, p.phone, p.sms_allowed FROM players p
       JOIN league_players lp ON lp.player_id = p.id AND lp.league_id = ?
       WHERE p.id = ?`,
      [req.league.id, id]
    );
    
    if (players.length === 0) {
      return res.status(404).json({ error: 'Player not found' });
    }
    
    const player = players[0];
    
    if (!player.phone) {
      return res.status(400).json({ error: 'Player has no phone number' });
    }
    
    if (!player.sms_allowed) {
      return res.status(400).json({ error: 'Player has not opted in to SMS' });
    }
    
    // Send SMS
    await sendLeagueText(req.league.id, player.phone, message);
    console.log(`SMS sent to player ${id}`);
    
    res.json({ message: 'SMS sent successfully' });
  } catch (err) {
    if (err instanceof TextingOffError) return res.status(err.status).json({ error: err.message });
    console.error('Error sending SMS:', err);
    res.status(500).json({ error: 'Failed to send SMS' });
  }
});

// POST /api/users/sms-webhook - Handle Twilio SMS status updates (opt-outs)
router.post('/sms-webhook', requireTwilioSignature, async (req, res) => {
  const { From, Body, MessageStatus } = req.body;
  
  try {
    // Log the webhook for debugging
    console.log('Twilio SMS webhook received:', { MessageStatus });
    
    // Check if the player opted out
    const optOutKeywords = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'REVOKE'];
    const from = normalizePhone(From);
    if (from && typeof Body === 'string' && optOutKeywords.includes(Body.toUpperCase().trim())) {
      // Twilio sends +18135550100, but players' numbers are saved in many forms.
      // Leagues share one number, so STOP applies to every account with it.
      const [players] = await pool.query('SELECT id, phone FROM players WHERE sms_allowed = 1 AND phone IS NOT NULL');
      const ids = players.filter((p) => normalizePhone(p.phone) === from).map((p) => p.id);
      if (ids.length > 0) {
        await pool.execute(`UPDATE players SET sms_allowed = 0 WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
        console.log(`Opted out of SMS by text: player ${ids.join(', ')}`);
      }
    }
    
    // Respond to Twilio with 200 OK
    res.status(200).send('OK');
  } catch (err) {
    console.error('Error processing SMS webhook:', err);
    res.status(500).send('Error');
  }
});

// GET /api/users/:id/quota-history - Get player's quota history (last 7 rounds)
// GET /api/users/:id/quota - Get player's full quota row
router.get('/:id/quota', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const leagueId = getLeagueId(req);
    const [rows] = await pool.query(
      `SELECT * FROM quota WHERE player_id = ? AND league_id = ? LIMIT 1`,
      [id, leagueId]
    );

    if (rows.length === 0) {
      return res.json({ player_id: Number(id), league_id: leagueId });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error('Error fetching quota row:', err);
    res.status(500).json({ error: 'Failed to fetch quota row' });
  }
});

// PUT /api/users/:id/quota - Update player's quota row
router.put('/:id/quota', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const allowedFields = [
    'date_1', 'points_1', 'quota_diff_1', 'holes_1',
    'date_2', 'points_2', 'quota_diff_2', 'holes_2',
    'date_3', 'points_3', 'quota_diff_3', 'holes_3',
    'date_4', 'points_4', 'quota_diff_4', 'holes_4',
    'date_5', 'points_5', 'quota_diff_5', 'holes_5',
    'date_6', 'points_6', 'quota_diff_6', 'holes_6',
    'date_7', 'points_7', 'quota_diff_7', 'holes_7'
  ];

  const updates = [];
  const values = [];
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(req.body, field)) {
      updates.push(`${field} = ?`);
      values.push(req.body[field]);
    }
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'No fields to update' });
  }

  try {
    // Quota history is per league.
    const leagueId = getLeagueId(req);
    const [existing] = await pool.query('SELECT id FROM quota WHERE player_id = ? AND league_id = ? LIMIT 1', [id, leagueId]);
    if (existing.length === 0) {
      const columns = ['player_id', 'league_id', ...updates.map(u => u.split(' = ')[0])];
      const placeholders = columns.map(() => '?').join(', ');
      const insertValues = [Number(id), leagueId, ...values];
      await pool.execute(
        `INSERT INTO quota (${columns.join(', ')}) VALUES (${placeholders})`,
        insertValues
      );
    } else {
      values.push(id, leagueId);
      await pool.execute(
        `UPDATE quota SET ${updates.join(', ')} WHERE player_id = ? AND league_id = ?`,
        values
      );
    }

    const [rows] = await pool.query('SELECT * FROM quota WHERE player_id = ? AND league_id = ? LIMIT 1', [id, leagueId]);
    res.json(rows[0] || { player_id: Number(id), league_id: leagueId });
  } catch (err) {
    console.error('Error updating quota row:', err);
    res.status(500).json({ error: 'Failed to update quota row' });
  }
});

// GET /api/users/:id/quota-history - Get player's quota history (last 7 rounds)
router.get('/:id/quota-history', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const [rows] = await pool.query(
      `SELECT date_1, points_1, date_2, points_2, date_3, points_3, 
              date_4, points_4, date_5, points_5, date_6, points_6, 
              date_7, points_7
       FROM quota WHERE player_id = ? AND league_id = ? LIMIT 1`,
      [id, getLeagueId(req)]
    );
    
    if (rows.length === 0) {
      return res.json([]);
    }
    
    const data = rows[0];
    const history = [];
    for (let i = 1; i <= 7; i++) {
      if (data[`date_${i}`] && data[`points_${i}`] !== null) {
        history.push({
          date: data[`date_${i}`],
          points: data[`points_${i}`]
        });
      }
    }
    
    res.json(history);
  } catch (err) {
    console.error('Error fetching quota history:', err);
    res.status(500).json({ error: 'Failed to fetch quota history' });
  }
});

module.exports = router;
