// Which players an admin may put in a round. Playing in a round makes someone a
// member of its league, and members' contact details are visible to its admins,
// so a league admin can't pull in players of another league. Site admins can,
// because a player may play in several leagues.
const pool = require('../db');
const { isSuperAdminRole } = require('../middleware/admin');

const OUTSIDE_PLAYER = 'Only players in this league can be added. Ask the site admin to add someone from another league.';

// Returns the reason the signed-in admin may not use these players, or null.
// Players already in the round are fine.
const outsidePlayerProblem = async (user, tournamentId, leagueId, playerIds) => {
  if (isSuperAdminRole(user.role)) return null;
  const ids = [...new Set(playerIds.map(Number))];
  if (ids.length === 0) return null;
  if (!ids.every((id) => Number.isInteger(id) && id > 0)) return OUTSIDE_PLAYER;
  const marks = ids.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT player_id FROM league_players WHERE league_id = ? AND player_id IN (${marks})
     UNION
     SELECT player_id FROM tournament_players WHERE tournament_id = ? AND player_id IN (${marks})`,
    [leagueId, ...ids, tournamentId, ...ids]
  );
  const known = new Set(rows.map((row) => Number(row.player_id)));
  return ids.every((id) => known.has(id)) ? null : OUTSIDE_PLAYER;
};

module.exports = { outsidePlayerProblem };
