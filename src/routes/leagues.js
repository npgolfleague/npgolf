const express = require('express');
const pool = require('../db');
const { QUOTA_METHODS } = require('../utils/leagueQuota');
const { pointsTablesError, resolvePointsTables } = require('../utils/pointsTables');
const { requireAdmin, requireAuth, requireSuperAdmin } = require('../middleware/admin');
const { hideContacts, hideFields, LEAGUE_CONTACTS, SETTINGS_CONTACTS } = require('../utils/privacy');
const { siteTextingOn } = require('../twilio');
const seasons = require('../seasons');
const router = express.Router();

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeSemicolonEmails(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const emails = raw
    .split(';')
    .map(v => v.trim())
    .filter(Boolean);

  if (emails.length === 0) return null;

  const invalid = emails.find(email => !EMAIL_REGEX.test(email));
  if (invalid) {
    return { error: `Invalid email address: ${invalid}` };
  }

  return { normalized: emails.join('; ') };
}

// Texting status shown with the settings. It is changed only through
// PUT /:id/texting, never by saving settings.
function textingStatus(row) {
  const leagueOn = Number(row?.sms_enabled) === 1;
  return { sms_enabled: leagueOn ? 1 : 0, sms_site_enabled: siteTextingOn(), texting_on: leagueOn && siteTextingOn() };
}

function normalizeOptionalText(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  return raw ? raw : null;
}

function normalizeSingleEmail(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  if (!EMAIL_REGEX.test(raw)) {
    return { error: `Invalid email address: ${raw}` };
  }

  return { normalized: raw };
}

// The slug is also the league's web address (alias), so it must be unique
// across all billing entities.
const ADDRESS_TAKEN = 'That address is already used by another league';

async function addressTaken(slug, billingEntityId, exceptId = 0) {
  const [rows] = await pool.query(
    'SELECT id FROM leagues WHERE (alias = ? OR (billing_entity_id = ? AND slug = ?)) AND id != ? LIMIT 1',
    [slug, billingEntityId, slug, exceptId]
  );
  return rows.length > 0;
}

function ensureLeagueScope(req, res, id) {
  if (!req.league?.id) return true;

  const requestedId = Number(id);
  if (!Number.isInteger(requestedId) || requestedId !== Number(req.league.id)) {
    res.status(403).json({ error: 'Cross-league access is not allowed' });
    return false;
  }

  return true;
}

async function getCurrentLeagueSeasonRow(leagueId) {
  const [rows] = await pool.query(
    `SELECT ls.*
     FROM league_seasons ls
     JOIN leagues l ON l.id = ls.league_id
     WHERE ls.league_id = ?
       AND ls.season_year = COALESCE(l.season_year, YEAR(CURDATE()))
     LIMIT 1`,
    [leagueId]
  );

  return rows[0] || null;
}

async function getLeagueSeasonYear(leagueId) {
  const [rows] = await pool.query('SELECT season_year FROM leagues WHERE id = ? LIMIT 1', [leagueId]);
  return Number(rows[0]?.season_year) || new Date().getFullYear();
}

async function upsertLeagueSeasonPots(leagueId, championshipPot, losersBracketPot) {
  const seasonYear = await getLeagueSeasonYear(leagueId);
  await pool.query(
    `INSERT INTO league_seasons (league_id, season_year, championship_pot, losers_bracket_pot)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       championship_pot = VALUES(championship_pot),
       losers_bracket_pot = VALUES(losers_bracket_pot)`,
    [leagueId, seasonYear, championshipPot ?? 0, losersBracketPot ?? 0]
  );
}

// Get current league from alias context (or sensible default when no alias is present)
router.get('/current', async (req, res) => {
  try {
    if (req.league?.id) {
      const [rows] = await pool.query(
        `SELECT l.*, be.name as billing_entity_name, be.billing_email
         FROM leagues l
         LEFT JOIN billing_entities be ON l.billing_entity_id = be.id
         WHERE l.id = ?
         LIMIT 1`,
        [req.league.id]
      );

      if (rows.length > 0) {
        return res.json(await hideFields(req, rows[0], LEAGUE_CONTACTS));
      }
    }

    const [rows] = await pool.query(
      `SELECT l.*, be.name as billing_entity_name, be.billing_email
       FROM leagues l
       LEFT JOIN billing_entities be ON l.billing_entity_id = be.id
       WHERE l.active = 1
       ORDER BY l.id ASC
       LIMIT 1`
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'No active leagues found' });
    }

    return res.json(await hideFields(req, rows[0], LEAGUE_CONTACTS));
  } catch (err) {
    console.error('DB error', err);
    return res.status(500).json({ error: 'Failed to fetch current league' });
  }
});

// Get league by ID
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ensureLeagueScope(req, res, id)) return;
    
    const [rows] = await pool.query(
      `SELECT l.*, be.name as billing_entity_name, be.billing_email
       FROM leagues l
       LEFT JOIN billing_entities be ON l.billing_entity_id = be.id
       WHERE l.id = ?`,
      [id]
    );
    
    if (rows.length === 0) {
      return res.status(404).json({ error: 'League not found' });
    }
    
    res.json(await hideFields(req, rows[0], LEAGUE_CONTACTS));
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Failed to fetch league' });
  }
});

// Get all leagues
router.get('/', async (req, res) => {
  try {
    if (req.league?.id) {
      const [scopedRows] = await pool.query(
        `SELECT l.*, be.name as billing_entity_name, be.billing_email
         FROM leagues l
         LEFT JOIN billing_entities be ON l.billing_entity_id = be.id
         WHERE l.id = ?
         ORDER BY l.active DESC, l.season_year DESC, l.name`,
        [req.league.id]
      );

      return res.json(await hideFields(req, scopedRows, LEAGUE_CONTACTS));
    }

    const [rows] = await pool.query(
      `SELECT l.*, be.name as billing_entity_name, be.billing_email
       FROM leagues l
       LEFT JOIN billing_entities be ON l.billing_entity_id = be.id
       ORDER BY l.active DESC, l.season_year DESC, l.name`
    );
    
    res.json(await hideFields(req, rows, LEAGUE_CONTACTS));
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Failed to fetch leagues' });
  }
});

// Get league settings
router.get('/:id/settings', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ensureLeagueScope(req, res, id)) return;
    
    const [rows] = await pool.query(
      'SELECT * FROM league_settings WHERE league_id = ? LIMIT 1',
      [id]
    );
    const seasonRow = await getCurrentLeagueSeasonRow(id);
    
    if (rows.length === 0) {
      // Return defaults — settings row will be created on first save
      return res.json({
        league_id: Number(id),
        cup_name: 'Paradise Cup',
        tournament_fee_18_holes: 20.00,
        tournament_fee_9_holes: 10.00,
        skins_ctp_fee_18_holes: 10.00,
        skins_ctp_fee_9_holes: 5.00,
        golf_course_email: null,
        outgoing_email_from: null,
        quota_points_albatross: 8,
        quota_points_eagle: 6,
        quota_points_birdie: 4,
        quota_points_par: 2,
        quota_points_bogey: 1,
        quota_points_double_bogey: 0,
        quota_points_worse: 0,
        live_scoring: 1,
        require_card_attest: 0,
        quota_method: 'last_7',
        points_tables: resolvePointsTables(null),
        playoff_format: 'none',
        championship_pot: Number(seasonRow?.championship_pot) || 0,
        losers_bracket_pot: Number(seasonRow?.losers_bracket_pot) || 0,
        season_id: seasonRow?.id || null,
        season_year: Number(seasonRow?.season_year) || await getLeagueSeasonYear(id),
        ...textingStatus(null)
      });
    }
    
    res.json(await hideFields(req, {
      ...rows[0],
      ...textingStatus(rows[0]),
      points_tables: resolvePointsTables(rows[0]?.points_tables),
      championship_pot: Number(seasonRow?.championship_pot) || 0,
      losers_bracket_pot: Number(seasonRow?.losers_bracket_pot) || 0,
      season_id: seasonRow?.id || null,
      season_year: Number(seasonRow?.season_year) || null
    }, SETTINGS_CONTACTS));
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Failed to fetch league settings' });
  }
});

// PUT /api/leagues/:id/settings - Update league settings (admin only)
router.put('/:id/settings', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  const {
    tournament_fee_18_holes, tournament_fee_9_holes,
    skins_ctp_fee_18_holes, skins_ctp_fee_9_holes,
    golf_course_email,
    outgoing_email_from,
    playoff_format,
    championship_pot,
    losers_bracket_pot,
    quota_points_albatross, quota_points_eagle, quota_points_birdie,
    quota_points_par, quota_points_bogey, quota_points_double_bogey, quota_points_worse,
    live_scoring,
    require_card_attest,
    quota_method,
    points_tables
  } = req.body;

  const normalizedEmailResult = normalizeSemicolonEmails(golf_course_email);
  if (normalizedEmailResult && normalizedEmailResult.error) {
    return res.status(400).json({ error: normalizedEmailResult.error });
  }
  const normalizedGolfCourseEmail = normalizedEmailResult?.normalized ?? null;

  const normalizedOutgoingFromResult = normalizeSingleEmail(outgoing_email_from);
  if (normalizedOutgoingFromResult && normalizedOutgoingFromResult.error) {
    return res.status(400).json({ error: normalizedOutgoingFromResult.error });
  }
  const normalizedOutgoingEmailFrom = normalizedOutgoingFromResult?.normalized ?? null;

  const normalizedPlayoffFormat = playoff_format === undefined
    ? undefined
    : String(playoff_format).toLowerCase();
  if (normalizedPlayoffFormat !== undefined && !['none', 'fedex_cup'].includes(normalizedPlayoffFormat)) {
    return res.status(400).json({ error: 'Invalid playoff format' });
  }
  if (quota_method !== undefined && !QUOTA_METHODS[quota_method]) {
    return res.status(400).json({ error: 'Invalid quota method' });
  }
  if (quota_method !== undefined && !QUOTA_METHODS[quota_method].available) {
    return res.status(400).json({ error: `"${QUOTA_METHODS[quota_method].label}" is not available yet` });
  }

  if (points_tables !== undefined) {
    const tablesError = pointsTablesError(points_tables);
    if (tablesError) return res.status(400).json({ error: tablesError });
  }

  try {
    // Verify league exists
    const [leagueRows] = await pool.query('SELECT id FROM leagues WHERE id = ? LIMIT 1', [id]);
    if (leagueRows.length === 0) {
      return res.status(404).json({ error: 'League not found' });
    }

    // Only the settings sent are changed; anything left out keeps its value.
    const changes = {
      tournament_fee_18_holes, tournament_fee_9_holes, skins_ctp_fee_18_holes, skins_ctp_fee_9_holes,
      quota_points_albatross, quota_points_eagle, quota_points_birdie, quota_points_par,
      quota_points_bogey, quota_points_double_bogey, quota_points_worse,
      playoff_format: normalizedPlayoffFormat,
      quota_method,
      golf_course_email: golf_course_email === undefined ? undefined : normalizedGolfCourseEmail,
      outgoing_email_from: outgoing_email_from === undefined ? undefined : normalizedOutgoingEmailFrom,
      live_scoring: live_scoring == null ? undefined : (live_scoring ? 1 : 0),
      require_card_attest: require_card_attest === undefined ? undefined : (require_card_attest ? 1 : 0)
    };
    for (const name of Object.keys(changes).filter((k) => /^(quota_points_|.*_fee_)/.test(k))) {
      if (changes[name] === null || changes[name] === '') delete changes[name];
      else if (changes[name] !== undefined) {
        const value = Number(changes[name]);
        const whole = name.startsWith('quota_points_');
        if (!Number.isFinite(value) || value < 0 || (whole && (!Number.isInteger(value) || value > 50))) {
          return res.status(400).json({ error: `Invalid value for ${name}` });
        }
        changes[name] = value;
      }
    }
    if (points_tables !== undefined) {
      // Tables left out keep their values.
      const [current] = await pool.query('SELECT points_tables FROM league_settings WHERE league_id = ? LIMIT 1', [id]);
      changes.points_tables = JSON.stringify({ ...resolvePointsTables(current[0]?.points_tables), ...points_tables });
    }
    const names = Object.keys(changes).filter((k) => changes[k] !== undefined);
    await pool.query('INSERT IGNORE INTO league_settings (league_id) VALUES (?)', [id]);
    if (names.length > 0) {
      await pool.query(
        `UPDATE league_settings SET ${names.map((k) => `${k} = ?`).join(', ')} WHERE league_id = ?`,
        [...names.map((k) => changes[k]), id]
      );
    }

    if (championship_pot !== undefined || losers_bracket_pot !== undefined) {
      const currentSeasonRow = await getCurrentLeagueSeasonRow(id);
      await upsertLeagueSeasonPots(
        id,
        championship_pot !== undefined ? Number(championship_pot) || 0 : Number(currentSeasonRow?.championship_pot) || 0,
        losers_bracket_pot !== undefined ? Number(losers_bracket_pot) || 0 : Number(currentSeasonRow?.losers_bracket_pot) || 0
      );
    }

    const [rows] = await pool.query('SELECT * FROM league_settings WHERE league_id = ? LIMIT 1', [id]);
    const seasonRow = await getCurrentLeagueSeasonRow(id);
    res.json({
      ...rows[0],
      ...textingStatus(rows[0]),
      points_tables: resolvePointsTables(rows[0]?.points_tables),
      championship_pot: Number(seasonRow?.championship_pot) || 0,
      losers_bracket_pot: Number(seasonRow?.losers_bracket_pot) || 0,
      season_id: seasonRow?.id || null,
      season_year: Number(seasonRow?.season_year) || null
    });
  } catch (err) {
    console.error('Error updating league settings:', err);
    res.status(500).json({ error: 'Failed to update league settings' });
  }
});

// PUT /api/leagues/:id/texting { enabled: boolean } - turn a league's text
// messages on or off. Only the super_admin role: league admins, and the older
// "admin" role, can see the setting but not change it.
router.put('/:id/texting', requireSuperAdmin, async (req, res) => {
  if (req.user?.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only a super admin can turn text messages on or off' });
  }
  const id = Number(req.params.id);
  const { enabled } = req.body || {};
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid league id' });
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
  try {
    const [leagueRows] = await pool.query('SELECT id FROM leagues WHERE id = ? LIMIT 1', [id]);
    if (leagueRows.length === 0) return res.status(404).json({ error: 'League not found' });
    await pool.query('INSERT IGNORE INTO league_settings (league_id) VALUES (?)', [id]);
    await pool.query('UPDATE league_settings SET sms_enabled = ? WHERE league_id = ?', [enabled ? 1 : 0, id]);
    console.log(`Texting turned ${enabled ? 'on' : 'off'} for league ${id} by player ${req.user.id}`);
    return res.json({ league_id: id, ...textingStatus({ sms_enabled: enabled ? 1 : 0 }) });
  } catch (err) {
    console.error('Error changing league texting:', err);
    return res.status(500).json({ error: 'Failed to change text messages for the league' });
  }
});

router.get('/:id/playoff-overview', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ensureLeagueScope(req, res, id)) return;

    const [settingsRows] = await pool.query(
      'SELECT playoff_format FROM league_settings WHERE league_id = ? LIMIT 1',
      [id]
    );
    const seasonRow = await getCurrentLeagueSeasonRow(id);

    if (!seasonRow) {
      return res.json({
        league_id: Number(id),
        playoff_format: settingsRows[0]?.playoff_format || 'none',
        season_id: null,
        season_year: await getLeagueSeasonYear(id),
        championship_pot: 0,
        losers_bracket_pot: 0,
        champion_player_id: null,
        champion_tiebreak_player_id: null,
        losers_winner_player_id: null,
        standings: [],
        playoff_tournaments: []
      });
    }

    const [standingsRows] = await pool.query(
      `SELECT
         sps.player_id,
         p.name,
         sps.regular_points,
         sps.playoff_points,
         sps.losers_bracket_points,
         (COALESCE(sps.regular_points, 0) + COALESCE(sps.playoff_points, 0) + COALESCE(sps.losers_bracket_points, 0)) AS total_points
       FROM season_player_stats sps
       JOIN players p ON p.id = sps.player_id
       WHERE sps.season_id = ?
       ORDER BY total_points DESC, sps.regular_points DESC, p.name ASC`,
      [seasonRow.id]
    );

    const [playoffTournamentRows] = await pool.query(
      `SELECT
         t.id,
         t.date,
         t.playoff_stage,
         t.completed,
         c.name AS course_name,
         CASE
           WHEN EXISTS (
             SELECT 1
             FROM tournament_playoff_points tpp
             WHERE tpp.tournament_id = t.id
           ) THEN 1 ELSE 0
         END AS has_playoff_points
       FROM tournament t
       LEFT JOIN course c ON c.id = t.course_id
       WHERE t.league_id = ?
         AND t.season_id = ?
         AND t.playoff_stage <> 'regular'
       ORDER BY t.date ASC, t.id ASC`,
      [id, seasonRow.id]
    );

    res.json({
      league_id: Number(id),
      playoff_format: settingsRows[0]?.playoff_format || 'none',
      season_id: Number(seasonRow.id),
      season_year: Number(seasonRow.season_year) || await getLeagueSeasonYear(id),
      championship_pot: Number(seasonRow.championship_pot) || 0,
      losers_bracket_pot: Number(seasonRow.losers_bracket_pot) || 0,
      champion_player_id: seasonRow.champion_player_id,
      champion_tiebreak_player_id: seasonRow.champion_tiebreak_player_id,
      losers_winner_player_id: seasonRow.losers_winner_player_id,
      standings: standingsRows.map((row, index) => ({
        rank: index + 1,
        player_id: row.player_id,
        name: row.name,
        regular_points: Number(row.regular_points) || 0,
        playoff_points: Number(row.playoff_points) || 0,
        losers_bracket_points: Number(row.losers_bracket_points) || 0,
        total_points: Number(row.total_points) || 0
      })),
      playoff_tournaments: playoffTournamentRows.map((row) => ({
        id: row.id,
        date: row.date,
        playoff_stage: row.playoff_stage,
        completed: Number(row.completed) === 1,
        course_name: row.course_name,
        has_playoff_points: Number(row.has_playoff_points) === 1
      }))
    });
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Failed to fetch playoff overview' });
  }
});

// ---------------------------------------------------------------------------
// Seasons: history, archive and rollover (logic in src/seasons.js)
// ---------------------------------------------------------------------------

function sendSeasonsError(res, err, label) {
  if (err instanceof seasons.SeasonError) {
    return res.status(err.status).json({ error: err.message, ...(err.details || {}) });
  }
  console.error(`${label}:`, err);
  return res.status(500).json({ error: label });
}

function parseSeasonId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// GET /api/leagues/:id/seasons - every season, newest first
router.get('/:id/seasons', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  try {
    res.json(await seasons.listSeasons(pool, Number(id)));
  } catch (err) {
    sendSeasonsError(res, err, 'Failed to fetch seasons');
  }
});

// GET /api/leagues/:id/seasons/rollover-preview - checks before Start New Season
router.get('/:id/seasons/rollover-preview', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  try {
    res.json(await seasons.getRolloverPreview(pool, Number(id)));
  } catch (err) {
    sendSeasonsError(res, err, 'Failed to check the season');
  }
});

// POST /api/leagues/:id/seasons/rollover - close the current season and start the next
// Body: { new_season_year?, quota_mode: 'keep'|'set', quota_18?, quota_9?, carry_pots?, move_unplayed? }
router.post('/:id/seasons/rollover', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  try {
    const result = await seasons.rolloverSeason(pool, Number(id), req.body || {}, req.user?.id);
    console.log(`Season rollover: league=${id} ${result.closed_season_year} -> ${result.new_season_year} by player ${req.user?.id}`);
    res.json(result);
  } catch (err) {
    sendSeasonsError(res, err, 'Failed to start the new season');
  }
});

// GET /api/leagues/:id/seasons/:seasonId - standings (frozen when closed) and tournaments
router.get('/:id/seasons/:seasonId', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  const seasonId = parseSeasonId(req.params.seasonId);
  if (!seasonId) return res.status(400).json({ error: 'Invalid season id' });
  try {
    res.json(await seasons.getSeasonDetail(pool, Number(id), seasonId));
  } catch (err) {
    sendSeasonsError(res, err, 'Failed to fetch season');
  }
});

// GET /api/leagues/:id/seasons/:seasonId/standings.csv - download standings
router.get('/:id/seasons/:seasonId/standings.csv', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  const seasonId = parseSeasonId(req.params.seasonId);
  if (!seasonId) return res.status(400).json({ error: 'Invalid season id' });
  try {
    const detail = await seasons.getSeasonDetail(pool, Number(id), seasonId);
    const cols = [
      ['final_rank', 'Rank'], ['player_name', 'Player'], ['fedex_points', 'FedEx Points'],
      ['regular_points', 'Regular Points'], ['playoff_points', 'Playoff Points'],
      ['tournaments_played', 'Played'], ['prize_quota', 'Quota $'], ['prize_skins', 'Skins $'],
      ['prize_ctp', 'CTP $'], ['prize_side_games', 'Side Games $'], ['prize_playoffs', 'Playoff $'], ['prize_money', 'Total $'],
      ['end_quota_18', 'Quota 18'], ['end_quota_9', 'Quota 9']
    ];
    const esc = (v) => {
      const str = v == null ? '' : String(v);
      return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };
    const lines = [cols.map(([, h]) => h).join(',')];
    detail.standings.forEach((row) => lines.push(cols.map(([k]) => esc(row[k])).join(',')));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="season-${detail.season.season_year}-standings.csv"`);
    res.send(lines.join('\n'));
  } catch (err) {
    sendSeasonsError(res, err, 'Failed to export season');
  }
});

// POST /api/leagues/:id/seasons/:seasonId/reopen - allow corrections to a closed season
router.post('/:id/seasons/:seasonId/reopen', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  const seasonId = parseSeasonId(req.params.seasonId);
  if (!seasonId) return res.status(400).json({ error: 'Invalid season id' });
  try {
    res.json(await seasons.reopenSeason(pool, Number(id), seasonId));
  } catch (err) {
    sendSeasonsError(res, err, 'Failed to reopen season');
  }
});

// POST /api/leagues/:id/seasons/:seasonId/close - close a reopened past season again
router.post('/:id/seasons/:seasonId/close', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  const seasonId = parseSeasonId(req.params.seasonId);
  if (!seasonId) return res.status(400).json({ error: 'Invalid season id' });
  try {
    res.json(await seasons.recloseSeason(pool, Number(id), seasonId, req.user?.id));
  } catch (err) {
    sendSeasonsError(res, err, 'Failed to close season');
  }
});

// Get league players
router.get('/:id/players', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ensureLeagueScope(req, res, id)) return;
    
    const [rows] = await pool.query(
      // Never p.*: players holds password and session-token hashes.
      `SELECT p.id, p.name, p.email, p.phone, p.sex, p.role, p.active, lp.quota_18, lp.quota_9, lp.joined_at
       FROM league_players lp
       JOIN players p ON lp.player_id = p.id
       WHERE lp.league_id = ?
       ORDER BY p.name`,
      [id]
    );
    
    res.json(await hideContacts(req, rows));
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Failed to fetch league players' });
  }
});

// Get league tournaments (events)
router.get('/:id/tournaments', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ensureLeagueScope(req, res, id)) return;
    
    const [rows] = await pool.query(
      `SELECT t.*, c.name as course_name
       FROM tournament t
       LEFT JOIN course c ON t.course_id = c.id
       WHERE t.league_id = ?
       ORDER BY t.date DESC`,
      [id]
    );
    
    res.json(rows);
  } catch (err) {
    console.error('DB error', err);
    res.status(500).json({ error: 'Failed to fetch league tournaments' });
  }
});

// POST /api/leagues - Create new league (admin only)
router.post('/', requireSuperAdmin, async (req, res) => {
  const {
    billing_entity_id,
    name,
    slug,
    cup_name,
    description,
    season_year,
    start_date,
    end_date,
    active = 1
  } = req.body;

  if (!billing_entity_id || !name || !slug) {
    return res.status(400).json({ error: 'billing_entity_id, name, and slug are required' });
  }

  try {
    // Check if billing entity exists
    const [entities] = await pool.query(
      'SELECT id FROM billing_entities WHERE id = ? LIMIT 1',
      [billing_entity_id]
    );

    if (entities.length === 0) {
      return res.status(404).json({ error: 'Billing entity not found' });
    }

    if (await addressTaken(slug, billing_entity_id)) {
      return res.status(400).json({ error: ADDRESS_TAKEN });
    }

    const [result] = await pool.query(
      `INSERT INTO leagues (billing_entity_id, name, slug, alias, cup_name, description, season_year, start_date, end_date, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [billing_entity_id, name, slug, slug, normalizeOptionalText(cup_name) || 'Paradise Cup', description, season_year, start_date || null, end_date || null, active]
    );

    const leagueId = result.insertId;

    // Create default league settings
    await pool.query(
      `INSERT INTO league_settings (league_id) VALUES (?)`,
      [leagueId]
    );

    // Get the created league
    const [leagues] = await pool.query(
      `SELECT l.*, be.name as billing_entity_name
       FROM leagues l
       LEFT JOIN billing_entities be ON l.billing_entity_id = be.id
       WHERE l.id = ? LIMIT 1`,
      [leagueId]
    );

    res.status(201).json({ league: leagues[0] });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: ADDRESS_TAKEN });
    console.error('Error creating league:', err);
    res.status(500).json({ error: 'Failed to create league' });
  }
});

// PUT /api/leagues/:id - Update league (admin only)
router.put('/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;
  const {
    name,
    slug,
    cup_name,
    description,
    season_year,
    start_date,
    end_date,
    active
  } = req.body;

  try {
    // Check if league exists
    const [existing] = await pool.query(
      'SELECT billing_entity_id FROM leagues WHERE id = ? LIMIT 1',
      [id]
    );

    if (existing.length === 0) {
      return res.status(404).json({ error: 'League not found' });
    }

    if (slug && await addressTaken(slug, existing[0].billing_entity_id, id)) {
      return res.status(400).json({ error: ADDRESS_TAKEN });
    }

    // Build update query dynamically
    const updates = [];
    const values = [];

    if (name !== undefined) { updates.push('name = ?'); values.push(name); }
    if (slug !== undefined) { 
      updates.push('slug = ?'); 
      values.push(slug);
      // Also update alias to match slug
      updates.push('alias = ?'); 
      values.push(slug);
    }
    if (cup_name !== undefined) { updates.push('cup_name = ?'); values.push(normalizeOptionalText(cup_name) || 'Paradise Cup'); }
    if (description !== undefined) { updates.push('description = ?'); values.push(description); }
    if (season_year !== undefined) { updates.push('season_year = ?'); values.push(season_year); }
    if (start_date !== undefined) { updates.push('start_date = ?'); values.push(start_date || null); }
    if (end_date !== undefined) { updates.push('end_date = ?'); values.push(end_date || null); }
    if (active !== undefined) { updates.push('active = ?'); values.push(active); }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    values.push(id);

    await pool.query(
      `UPDATE leagues SET ${updates.join(', ')} WHERE id = ?`,
      values
    );

    // Get the updated league
    const [leagues] = await pool.query(
      `SELECT l.*, be.name as billing_entity_name
       FROM leagues l
       LEFT JOIN billing_entities be ON l.billing_entity_id = be.id
       WHERE l.id = ? LIMIT 1`,
      [id]
    );

    res.json({ league: leagues[0] });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: ADDRESS_TAKEN });
    console.error('Error updating league:', err);
    res.status(500).json({ error: 'Failed to update league' });
  }
});

// DELETE /api/leagues/:id - Delete league (admin only)
router.delete('/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!ensureLeagueScope(req, res, id)) return;

  try {
    // Check if league exists
    const [existing] = await pool.query(
      'SELECT id FROM leagues WHERE id = ? LIMIT 1',
      [id]
    );

    if (existing.length === 0) {
      return res.status(404).json({ error: 'League not found' });
    }

    // Check if league has tournaments
    const [tournaments] = await pool.query(
      'SELECT id FROM tournament WHERE league_id = ? LIMIT 1',
      [id]
    );

    if (tournaments.length > 0) {
      return res.status(400).json({
        error: 'Cannot delete league with associated tournaments. Delete tournaments first.'
      });
    }

    await pool.query('DELETE FROM leagues WHERE id = ?', [id]);

    res.json({ message: 'League deleted successfully' });
  } catch (err) {
    console.error('Error deleting league:', err);
    res.status(500).json({ error: 'Failed to delete league' });
  }
});

module.exports = router;
