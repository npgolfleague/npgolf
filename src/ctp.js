// Closest-to-the-pin (CTP) winners.
//
// A winner comes from the scorecards (the closest distance entered on a par 3)
// or is entered by an admin. The admin's choice wins for its hole. Completing a
// tournament saves the winners in tournament_ctp_winners with their prize;
// entered_by_admin marks the ones that must survive completing it again.

const CTP_SHARE = 0.4; // of the skins/CTP pot; the rest is for skins
const NINE_HOLE_WINNERS = 2;

// One winner per hole, in hole order. adminRows and cardRows each list the best
// row for a hole first. A 9-hole round pays two winners: admin choices first,
// then the lowest-numbered holes.
const resolveCtpWinners = (adminRows, cardRows, numberOfHoles) => {
  const byHole = new Map();
  for (const rows of [adminRows || [], cardRows || []]) {
    const sorted = rows
      .filter((row) => Number.isFinite(Number(row.hole_number)))
      .sort((a, b) => Number(a.hole_number) - Number(b.hole_number));
    for (const row of sorted) {
      if (!byHole.has(Number(row.hole_number))) byHole.set(Number(row.hole_number), row);
    }
  }
  const winners = [...byHole.values()];
  return (Number(numberOfHoles) === 9 ? winners.slice(0, NINE_HOLE_WINNERS) : winners)
    .sort((a, b) => Number(a.hole_number) - Number(b.hole_number));
};

// Share a completed tournament's CTP pot equally between its saved winners,
// rounded down to the dollar.
const splitCtpPrizes = async (db, tournamentId) => {
  const [tournamentRows] = await db.query(
    `SELECT t.number_of_holes, t.skins_collected, ls.skins_ctp_fee_18_holes, ls.skins_ctp_fee_9_holes,
            (SELECT COUNT(*) FROM tournament_players tp
             WHERE tp.tournament_id = t.id AND tp.skins_ctp_paid = 1) AS skins_ctp_players
     FROM tournament t
     LEFT JOIN league_settings ls ON ls.league_id = t.league_id
     WHERE t.id = ?
     LIMIT 1`,
    [tournamentId]
  );
  const t = tournamentRows[0];
  if (!t) return;
  const [countRows] = await db.query(
    'SELECT COUNT(*) AS winners FROM tournament_ctp_winners WHERE tournament_id = ?',
    [tournamentId]
  );
  const winners = Number(countRows[0]?.winners) || 0;
  if (winners === 0) return;

  const fee = Number(Number(t.number_of_holes) === 9 ? t.skins_ctp_fee_9_holes : t.skins_ctp_fee_18_holes) || 0;
  const pot = t.skins_collected != null ? Number(t.skins_collected) : (Number(t.skins_ctp_players) || 0) * fee;
  await db.query(
    'UPDATE tournament_ctp_winners SET prize_money = ? WHERE tournament_id = ?',
    [Math.floor((pot * CTP_SHARE) / winners), tournamentId]
  );
};

module.exports = { NINE_HOLE_WINNERS, resolveCtpWinners, splitCtpPrizes };
