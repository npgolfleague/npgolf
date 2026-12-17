const express = require('express');
const pool = require('../db');
const { quotaForHoles } = require('../utils/leagueQuota');
const { getLeagueId } = require('../utils/league');
const { requireAdmin, requireAuth } = require('../middleware/admin');
const { hideContacts } = require('../utils/privacy');
const { requireOpenSeason } = require('../middleware/season');
const { outsidePlayerProblem } = require('../utils/leaguePlayers');
const router = express.Router();

// GET /api/tournaments/:tournamentId/players - Get all players in a tournament
router.get('/:tournamentId/players', requireAuth, async (req, res) => {
  const { tournamentId } = req.params;
  const leagueId = getLeagueId(req);
  
  try {
    const [tournaments] = await pool.query('SELECT id FROM tournament WHERE id = ? AND league_id = ? LIMIT 1', [tournamentId, leagueId]);
    if (tournaments.length === 0) {
      return res.status(404).json({ error: 'Tournament not found in this league' });
    }

    const [rows] = await pool.query(`
      SELECT p.id, p.name, p.email, p.phone, p.sex, lp.quota_18, lp.quota_9, p.role,
             tp.registration_date, tp.paid, tp.skins_ctp_paid, tp.attending_status, tp.response_date,
             tp.foursome AS foursome, tp.pair AS pair,
             tp.tee_id, ct.tee_name, ct.tee_color
      FROM players p
      JOIN tournament_players tp ON p.id = tp.player_id
      LEFT JOIN league_players lp ON lp.player_id = p.id AND lp.league_id = ?
      LEFT JOIN course_tee ct ON ct.id = tp.tee_id
      WHERE tp.tournament_id = ?
      ORDER BY p.name ASC
    `, [leagueId, tournamentId]);
    
    res.json(await hideContacts(req, rows));
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tournaments/:tournamentId/players - Add a player to a tournament
// Body: { playerId }
router.post('/:tournamentId/players', requireAdmin, requireOpenSeason, async (req, res) => {
  const { tournamentId } = req.params;
  const { playerId, teeId } = req.body;
  const leagueId = getLeagueId(req);
  
  if (!playerId) {
    return res.status(400).json({ error: 'playerId is required' });
  }
  
  try {
    // Check if tournament exists in current league
    const [tournaments] = await pool.query('SELECT id, number_of_holes, course_id FROM tournament WHERE id = ? AND league_id = ?', [tournamentId, leagueId]);
    if (tournaments.length === 0) {
      return res.status(404).json({ error: 'Tournament not found in this league' });
    }
    
    // Check if player exists in current league
    const [players] = await pool.query(
      `SELECT p.id, lp.quota_18, lp.quota_9, p.sex, p.default_tee_name
       FROM players p
       INNER JOIN league_players lp ON lp.player_id = p.id
       WHERE p.id = ? AND lp.league_id = ?
       LIMIT 1`,
      [playerId, leagueId]
    );
    if (players.length === 0) {
      return res.status(404).json({ error: 'Player not found in this league' });
    }
    
    // Snapshot the player's current quota based on tournament hole count
    const tournament = tournaments[0];
    const player = players[0];
    const holeCount = Number(tournament.number_of_holes);
    const tournamentQuota = quotaForHoles(player, holeCount);

    // Resolve tee_id: use explicitly passed teeId, then player's default_tee_name,
    // then fall back to first tee matching player sex at this course.
    let resolvedTeeId = teeId ? Number(teeId) : null;
    if (!resolvedTeeId) {
      if (player.default_tee_name) {
        const [teeByName] = await pool.query(
          `SELECT id FROM course_tee WHERE course_id = ? AND tee_name = ? LIMIT 1`,
          [tournament.course_id, player.default_tee_name]
        );
        if (teeByName.length > 0) resolvedTeeId = teeByName[0].id;
      }
      if (!resolvedTeeId) {
        // Fall back to first tee whose gender matches the player (prefer exact match, then 'A')
        const genderPref = player.sex === 'F' ? 'F' : 'M';
        const [teeByGender] = await pool.query(
          `SELECT id FROM course_tee
           WHERE course_id = ?
           ORDER BY (gender = ?) DESC, (gender = 'A') DESC
           LIMIT 1`,
          [tournament.course_id, genderPref]
        );
        if (teeByGender.length > 0) resolvedTeeId = teeByGender[0].id;
      }
    }

    // If the player already has a tournament row (for example previously RSVP'd "no"),
    // reactivate them instead of failing on duplicate key.
    const [existingRows] = await pool.query(
      `SELECT id
       FROM tournament_players
       WHERE tournament_id = ? AND player_id = ?
       LIMIT 1`,
      [tournamentId, playerId]
    );

    if (existingRows.length > 0) {
      await pool.query(
        `UPDATE tournament_players
         SET attending_status = 'yes',
             response_date = NOW(),
             tournament_quota = COALESCE(tournament_quota, ?),
             tee_id = COALESCE(?, tee_id)
         WHERE tournament_id = ? AND player_id = ?`,
        [tournamentQuota, resolvedTeeId, tournamentId, playerId]
      );

      return res.json({ message: 'Player re-added to tournament successfully' });
    }

    // Add player to tournament as actively playing (yes)
    // so admin-added players appear in confirmed lists immediately
    await pool.query(
      `INSERT INTO tournament_players (tournament_id, player_id, attending_status, response_date, tournament_quota, tee_id)
       VALUES (?, ?, 'yes', NOW(), ?, ?)`,
      [tournamentId, playerId, tournamentQuota, resolvedTeeId]
    );

    res.status(201).json({ message: 'Player added to tournament successfully' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Player already registered for this tournament' });
    }
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /api/tournaments/:tournamentId/players/:playerId - Remove a player from a tournament
router.delete('/:tournamentId/players/:playerId', requireAdmin, requireOpenSeason, async (req, res) => {
  const { tournamentId, playerId } = req.params;
  const leagueId = getLeagueId(req);
  
  try {
    const [tournaments] = await pool.query('SELECT id FROM tournament WHERE id = ? AND league_id = ? LIMIT 1', [tournamentId, leagueId]);
    if (tournaments.length === 0) {
      return res.status(404).json({ error: 'Tournament not found in this league' });
    }

    const [result] = await pool.query(
      'DELETE FROM tournament_players WHERE tournament_id = ? AND player_id = ?',
      [tournamentId, playerId]
    );
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Player not found in this tournament' });
    }
    
    res.json({ message: 'Player removed from tournament successfully' });
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// PUT /api/tournaments/:tournamentId/players/:playerId/tee - Update the tee for a player in a tournament
// body: { teeId: int }
router.put('/:tournamentId/players/:playerId/tee', requireAdmin, requireOpenSeason, async (req, res) => {
  const { tournamentId, playerId } = req.params;
  const { teeId } = req.body;
  const leagueId = getLeagueId(req);

  try {
    const [tournaments] = await pool.query('SELECT id FROM tournament WHERE id = ? AND league_id = ? LIMIT 1', [tournamentId, leagueId]);
    if (tournaments.length === 0) {
      return res.status(404).json({ error: 'Tournament not found in this league' });
    }

    // Validate teeId if provided (null is allowed to clear the tee)
    if (teeId !== null && teeId !== undefined) {
      const [teeRows] = await pool.query('SELECT id FROM course_tee WHERE id = ?', [teeId]);
      if (teeRows.length === 0) return res.status(404).json({ error: 'Tee not found' });
    }

    const [result] = await pool.execute(
      'UPDATE tournament_players SET tee_id = ? WHERE tournament_id = ? AND player_id = ?',
      [teeId || null, tournamentId, playerId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Player not found in this tournament' });
    }

    res.json({ message: 'Tee updated', teeId: teeId || null });
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tournaments/:tournamentId/foursome-group - Assign a foursome identifier to one or more tournament players
// Body: { group: string, playerIds: [int], pairs?: { playerId: pairNumber } }
// Admin screen only; players arrange foursomes through .../foursomes/:foursome/roster.
router.post('/:tournamentId/foursome-group', requireAdmin, requireOpenSeason, async (req, res) => {
  const { tournamentId } = req.params;
  const { group, playerIds } = req.body;

  if (!group) {
    return res.status(400).json({ error: 'group is required' });
  }

  if (!Array.isArray(playerIds) || playerIds.length === 0) {
    return res.status(400).json({ error: 'playerIds must be a non-empty array' });
  }

  try {
    // Ensure tournament exists and get hole count
    const [tournaments] = await pool.query('SELECT id, number_of_holes, league_id FROM tournament WHERE id = ?', [tournamentId])
    if (tournaments.length === 0) {
      return res.status(404).json({ error: 'Tournament not found' })
    }
    const tournament = tournaments[0]

    const problem = await outsidePlayerProblem(req.user, tournamentId, tournament.league_id, playerIds)
    if (problem) return res.status(403).json({ error: problem })

    // Determine which player rows already exist in tournament_players
    const placeholders = playerIds.map(() => '?').join(',')
    const params = [tournamentId, ...playerIds]
    const [existing] = await pool.query(
      `SELECT player_id FROM tournament_players WHERE tournament_id = ? AND player_id IN (${placeholders})`,
      params
    )

    const existingIds = existing.map(r => r.player_id)
    const missingIds = playerIds.filter(id => !existingIds.includes(id))

    // Start transaction to insert any missing tournament_players rows then update group
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()

      if (missingIds.length > 0) {
        // Players added to a tournament become members of its league (a player
        // can play in several leagues); each league keeps its own quota.
        await conn.query(
          `INSERT IGNORE INTO league_players (league_id, player_id)
           SELECT ?, id FROM players WHERE id IN (${missingIds.map(() => '?').join(',')})`,
          [tournament.league_id, ...missingIds]
        )

        // Fetch this league's player quotas to seed tournament_quota
        const [players] = await conn.query(
          `SELECT p.id, lp.quota_18, lp.quota_9
           FROM players p
           LEFT JOIN league_players lp ON lp.player_id = p.id AND lp.league_id = ?
           WHERE p.id IN (${missingIds.map(() => '?').join(',')})`,
          [tournament.league_id, ...missingIds]
        )

        const holeCount = Number(tournament.number_of_holes)
        const insertValues = []
        const insertParams = []

        // Build multi-row insert values
        for (const p of players) {
          const tq = quotaForHoles(p, holeCount)
          insertValues.push('(?, ?, ?, NOW(), ?)')
          insertParams.push(tournamentId, p.id, 'yes', tq)
        }

        if (insertValues.length > 0) {
          const insertQuery = `INSERT INTO tournament_players (tournament_id, player_id, attending_status, response_date, tournament_quota) VALUES ${insertValues.join(',')} ON DUPLICATE KEY UPDATE player_id = player_id`
          await conn.query(insertQuery, insertParams)
        }
      }

      // Optionally update pair assignments if provided (body: pairs: { playerId: pairNumber, ... } or [{playerId, pair}])
      const pairsInput = req.body.pairs
      if (pairsInput) {
        const pairsMap = {}
        if (Array.isArray(pairsInput)) {
          pairsInput.forEach(it => { if (it && it.playerId) pairsMap[it.playerId] = Number(it.pair) || null })
        } else if (typeof pairsInput === 'object') {
          Object.keys(pairsInput).forEach(k => { pairsMap[Number(k)] = pairsInput[k] == null ? null : Number(pairsInput[k]) })
        }

        const toUpdate = Object.keys(pairsMap).map(id => Number(id)).filter(id => !Number.isNaN(id))
        for (const pid of toUpdate) {
          await conn.query('UPDATE tournament_players SET pair = ? WHERE tournament_id = ? AND player_id = ?', [pairsMap[pid], tournamentId, pid])
        }
      }

      // Now update the foursome identifier for all provided players
      const allIds = playerIds
      const updateParams = [group, tournamentId, ...allIds]
      const [result] = await conn.query(
        `UPDATE tournament_players SET foursome = ? WHERE tournament_id = ? AND player_id IN (${allIds.map(() => '?').join(',')})`,
        updateParams
      )

      await conn.commit()
      res.json({ message: 'Foursome assigned', affectedRows: result.affectedRows })
    } catch (err) {
      await conn.rollback()
      throw err
    } finally {
      conn.release()
    }
  } catch (err) {
    console.error('DB error assigning foursome', err)
    res.status(500).json({ error: 'Database error' })
  }
})

// PUT /api/tournaments/:tournamentId/players/:playerId/paid - Update paid status
router.put('/:tournamentId/players/:playerId/paid', requireAdmin, requireOpenSeason, async (req, res) => {
  const { tournamentId, playerId } = req.params;
  const { paid } = req.body;
  
  if (paid === undefined) {
    return res.status(400).json({ error: 'paid status is required' });
  }
  
  try {
    const [result] = await pool.query(
      'UPDATE tournament_players SET paid = ? WHERE tournament_id = ? AND player_id = ?',
      [paid ? 1 : 0, tournamentId, playerId]
    );
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Player not found in this tournament' });
    }
    
    res.json({ message: 'Paid status updated successfully' });
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// PUT /api/tournaments/:tournamentId/players/:playerId/skins-ctp-paid - Update skins/CTP paid status
router.put('/:tournamentId/players/:playerId/skins-ctp-paid', requireAdmin, requireOpenSeason, async (req, res) => {
  const { tournamentId, playerId } = req.params;
  const { skins_ctp_paid } = req.body;
  
  if (skins_ctp_paid === undefined) {
    return res.status(400).json({ error: 'skins_ctp_paid status is required' });
  }
  
  try {
    const [result] = await pool.query(
      'UPDATE tournament_players SET skins_ctp_paid = ? WHERE tournament_id = ? AND player_id = ?',
      [skins_ctp_paid ? 1 : 0, tournamentId, playerId]
    );
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Player not found in this tournament' });
    }
    
    res.json({ message: 'Skins/CTP paid status updated successfully' });
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tournaments/:tournamentId/available-players - Get players that can be added to the tournament
router.get('/:tournamentId/available-players', requireAdmin, async (req, res) => {
  const { tournamentId } = req.params;
  const leagueId = getLeagueId(req);
  
  try {
    const [tournaments] = await pool.query('SELECT id FROM tournament WHERE id = ? AND league_id = ? LIMIT 1', [tournamentId, leagueId]);
    if (tournaments.length === 0) {
      return res.status(404).json({ error: 'Tournament not found in this league' });
    }

    const [rows] = await pool.query(`
      SELECT p.id, p.name, p.email, p.phone, p.sex, lp.quota_18, lp.quota_9, p.role, p.default_tee_name
      FROM players p
      INNER JOIN league_players lp ON lp.player_id = p.id
      LEFT JOIN tournament_players tp
        ON tp.player_id = p.id
       AND tp.tournament_id = ?
      WHERE p.active = 1
        AND lp.league_id = ?
        AND (tp.player_id IS NULL OR tp.attending_status = 'no')
      ORDER BY p.name ASC
    `, [tournamentId, leagueId]);
    
    res.json(rows);
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
