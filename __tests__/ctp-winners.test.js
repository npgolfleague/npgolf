// Closest-to-the-pin winners an admin enters by hand must survive completion
// and be paid, also when they are added after the round is completed.
const request = require('supertest');
jest.mock('../src/middleware/admin', () => {
  const pass = (req, _res, next) => { req.user = { id: 1, role: 'super_admin' }; next(); };
  return { requireAdmin: pass, requireSuperAdmin: pass, requireAnyAdmin: pass, requireAuth: pass,
    assertLeagueAdmin: async () => {}, assertTournamentAccess: async () => {}, AuthError: class extends Error {},
    isAdminCapableRole: () => true, isSuperAdminRole: () => true };
});
jest.mock('../src/middleware/league', () => ({ leagueAliasMiddleware: (req, _res, next) => { req.league = { id: 1 }; next(); } }));
jest.mock('../src/middleware/season', () => ({ ...jest.requireActual('../src/middleware/season'), requireOpenSeason: (_q, _s, next) => next() }));
jest.mock('../src/db', () => ({ query: jest.fn(), getConnection: jest.fn() }));
const pool = require('../src/db');
const app = require('../src/server');
const { resolveCtpWinners, splitCtpPrizes } = require('../src/ctp');

const connect = (answer) => {
  const c = { query: jest.fn(async (sql, p) => answer(sql, p) || [[]]), beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn(), destroy: jest.fn() };
  pool.getConnection.mockResolvedValue(c);
  return c;
};
const row = (hole_number, player_id, extra = {}) => ({ hole_id: 100 + hole_number, hole_number, player_id, player_name: `P${player_id}`, ...extra });
const holesAndPlayers = (wins) => wins.map((w) => [w.hole_number, w.player_id]);

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  pool.query.mockReset();
});

describe('resolveCtpWinners', () => {
  test('a hand-entered winner beats the scorecards; other holes use the closest entry', () => {
    const cards = [row(3, 1), row(3, 2), row(7, 2)];
    expect(holesAndPlayers(resolveCtpWinners([row(3, 9)], cards, 18))).toEqual([[3, 9], [7, 2]]);
  });

  test('9-hole rounds have two winners, and a hand-entered one is never the one left out', () => {
    expect(holesAndPlayers(resolveCtpWinners([row(8, 9)], [row(4, 1), row(6, 2)], 9))).toEqual([[4, 1], [8, 9]]);
    expect(resolveCtpWinners([], [row(4, 1), row(6, 2), row(8, 3)], 9)).toHaveLength(2);
  });
});

test('splitCtpPrizes shares the CTP pot equally between the saved winners', async () => {
  const updates = [];
  const db = { query: jest.fn(async (sql, p) => {
    if (/FROM tournament t/.test(sql)) return [[{ number_of_holes: 9, skins_collected: null, skins_ctp_fee_9_holes: 5, skins_ctp_fee_18_holes: 10, skins_ctp_players: 18 }]];
    if (/COUNT\(\*\)/.test(sql)) return [[{ winners: 2 }]];
    if (/UPDATE tournament_ctp_winners/.test(sql)) { updates.push(p); return [{}]; }
    return [[]];
  }) };
  await splitCtpPrizes(db, 20);
  expect(updates).toEqual([[18, 20]]); // 18 players x $5 x 40% = $36, two winners
});

describe('completing a tournament', () => {
  const complete = async (savedRows, cardRows) => {
    const c = connect((sql) => {
      if (/ls\.champion_tiebreak_player_id,/.test(sql)) return [[{ date: '2026-07-08', number_of_holes: 9, league_id: 1, season_id: 1, playoff_stage: 'regular', skins_collected: 90 }]];
      if (/score_count/.test(sql)) return [[{ score_count: 9 }]];
      if (/COALESCE\(tp\.tournament_quota/.test(sql)) return [[{ player_id: 5, name: 'A', current_quota: 8, total_points: 9 }]];
      if (/AS was_completed/.test(sql)) return [savedRows];
      if (/AS total_inches/.test(sql)) return [cardRows];
      if (/INSERT INTO/.test(sql)) return [{ insertId: 1 }];
      return null;
    });
    pool.query.mockResolvedValue([[]]);
    const res = await request(app).post('/api/tournaments/30/complete');
    return { res, inserts: c.query.mock.calls.filter(([sql]) => /INSERT INTO tournament_ctp_winners/.test(sql)).map(([, p]) => p) };
  };
  // Insert parameters: tournament, hole_id, hole, player, feet, inches, image, prize, entered_by_admin
  const summary = (inserts) => inserts.map((p) => [p[2], p[3], p[7], p[8]]);

  test('keeps winners entered by hand before completion and pays them', async () => {
    const { res, inserts } = await complete([row(4, 9, { entered_by_admin: 1, was_completed: 0 })], [row(6, 2)]);
    expect(res.status).toBe(200);
    expect(summary(inserts)).toEqual([[4, 9, 18, 1], [6, 2, 18, 0]]);
  });

  test('completing again follows a corrected scorecard but keeps hand-entered winners', async () => {
    const { inserts } = await complete(
      [row(4, 9, { entered_by_admin: 1, was_completed: 1 }), row(6, 1, { entered_by_admin: 0, was_completed: 1 })],
      [row(6, 2)]
    );
    expect(summary(inserts)).toEqual([[4, 9, 18, 1], [6, 2, 18, 0]]);
  });
});

describe('PUT ctp-winners', () => {
  const save = async ({ completed, holes = 9, savedCount = 2 }) => {
    pool.query.mockImplementation(async (sql) => {
      if (/SELECT id, course_id, number_of_holes, nine_hole_side/.test(sql)) return [[{ id: 20, course_id: 1, number_of_holes: holes, nine_hole_side: 'front' }]];
      if (/SELECT DISTINCT tp\.player_id/.test(sql)) return [[{ player_id: 9 }]];
      if (/FROM hole h/.test(sql)) return [[row(4), row(6), row(8)]];
      return [[]];
    });
    const c = connect((sql) => {
      if (/FROM tournament_paradise_points/.test(sql) && /LIMIT 1/.test(sql)) return [completed ? [{ 1: 1 }] : []];
      if (/COUNT\(\*\) AS winners/.test(sql)) return [[{ winners: savedCount }]];
      if (/t\.quota_collected/.test(sql)) return [[{ id: 20, number_of_holes: holes, quota_collected: 0 }]];
      if (/skins_ctp_players/.test(sql)) return [[{ number_of_holes: holes, skins_collected: 90 }]];
      return null;
    });
    const res = await request(app).put('/api/scores/tournament/20/ctp-winners').send({ winners: [{ hole_number: 4, player_id: 9, ctp_feet: 6, ctp_inches: 2 }] });
    return { res, c, ran: (re) => c.query.mock.calls.some(([sql]) => re.test(sql)) };
  };

  test('on a completed round, shares the pot again and updates season payouts', async () => {
    const { res, ran } = await save({ completed: true });
    expect(res.status).toBe(200);
    expect(ran(/UPDATE tournament_ctp_winners/)).toBe(true);
    expect(ran(/DELETE FROM tournament_payouts/)).toBe(true);
  });

  test('before completion, saves the winner without paying anything yet', async () => {
    const { res, ran } = await save({ completed: false });
    expect(res.status).toBe(200);
    expect(ran(/INSERT INTO tournament_ctp_winners/)).toBe(true);
    expect(ran(/tournament_payouts/)).toBe(false);
  });

  test('refuses a third winner in a 9-hole round', async () => {
    const { res, c } = await save({ completed: true, savedCount: 3 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/9-hole/);
    expect(c.commit).not.toHaveBeenCalled();
  });
});

describe('GET ctp-winners', () => {
  const list = async (is_completed) => {
    pool.query.mockImplementation(async (sql) => {
      if (/AS is_completed/.test(sql)) return [[{ number_of_holes: 18, is_completed }]];
      if (/FROM tournament_ctp_winners/.test(sql)) return [[row(3, 9)]];
      if (/FROM scores s/.test(sql)) return [[row(3, 1, { ctp_feet: 4, ctp_inches: 0 }), row(7, 2, { ctp_feet: 5, ctp_inches: 0 })]];
      return [[]];
    });
    return holesAndPlayers((await request(app).get('/api/scores/tournament/1/ctp-winners')).body);
  };
  test('during the round, fills the other holes from the scorecards', async () => expect(await list(0)).toEqual([[3, 9], [7, 2]]));
  test('after completion, shows exactly the saved winners', async () => expect(await list(1)).toEqual([[3, 9]]));
});
