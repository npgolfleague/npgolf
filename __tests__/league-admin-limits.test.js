// A league admin can't reach other leagues' players or the shared courses.
const request = require('supertest');

process.env.JWT_SECRET = 'test-secret';

jest.mock('../src/middleware/league', () => ({
  leagueAliasMiddleware: (req, _res, next) => { req.league = { id: 1, name: 'One', billing_entity_id: 1 }; next(); }
}));
jest.mock('../src/db', () => ({ query: jest.fn(), execute: jest.fn(), getConnection: jest.fn() }));

const pool = require('../src/db');
const { signAccessToken } = require('../src/utils/authTokens');
const app = require('../src/server');

const SUPER = 1, ADMIN = 7, LEAGUE_ADMIN = 2;
const ROLES = { 1: 'super_admin', 7: 'admin', 2: 'league_admin' };
// 3 plays only in league 1, 5 only in league 3, 6 in both. 8 left the league but is in round 10.
const LEAGUES = { 2: [1], 3: [1], 5: [3], 6: [1, 3] };
const IN_ROUND = [8];
const OUTSIDER = /Only players in this league/;

const conn = { query: jest.fn(), execute: jest.fn(), beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn() };
const call = (method, url, id, body) => request(app)[method](url)
  .set('Authorization', `Bearer ${signAccessToken({ id, password: 'h' }, process.env.JWT_SECRET, '1h')}`).send(body);
const member = (league, id) => (LEAGUES[id] || []).includes(Number(league));

const answer = async (sql, params = []) => {
  if (sql.startsWith('SELECT id, name, email, role, active, password')) {
    return [[{ id: params[0], name: 'U', email: 'u', role: ROLES[params[0]], active: 1, password: 'h' }]];
  }
  if (sql.startsWith('SELECT 1 FROM league_players WHERE player_id')) return [(LEAGUES[params[0]] || []).some((l) => l !== Number(params[1])) ? [{ 1: 1 }] : []];
  if (sql.startsWith('SELECT 1 FROM league_players')) return [member(params[0], params[1]) ? [{ 1: 1 }] : []];
  if (/^SELECT player_id FROM league_players[\s\S]*UNION/.test(sql)) {
    const ids = params.slice(1, params.length / 2);
    return [ids.filter((id) => member(params[0], id) || IN_ROUND.includes(id)).map((player_id) => ({ player_id }))];
  }
  if (sql.startsWith('SELECT league_id FROM league_players')) return [(LEAGUES[params[0]] || []).map((league_id) => ({ league_id }))];
  if (sql.startsWith('SELECT l.id, l.name')) return [(LEAGUES[params[0]] || []).map((id) => ({ id, name: `League ${id}` }))];
  if (sql.startsWith('SELECT league_id FROM tournament')) return [[{ league_id: 1 }]];
  if (sql.startsWith('SELECT season_id FROM tournament')) return [[{ season_id: null }]];
  if (sql.startsWith('SELECT ht.par')) return [[{ par: 4 }]];
  if (sql.startsWith('SELECT id FROM players WHERE id')) return [params.map((id) => ({ id }))];
  if (sql.startsWith('SELECT player_id AS id')) return [[{ id: params[1], quota_18: 20, quota_9: 10 }]];
  if (/^SELECT p\.id, p\.role/.test(sql)) return [[{ id: Number(params[0]), role: 'player', email: 'old@example.test', phone: null, active: 1, sms_allowed: 0 }]];
  if (sql.includes('FROM tournament')) return [[{ id: 10, league_id: 1, number_of_holes: 9, is_completed: 0 }]];
  return [[]];
};

beforeEach(() => {
  jest.clearAllMocks();
  pool.query.mockImplementation(answer);
  pool.execute.mockResolvedValue([{ affectedRows: 1 }]);
  pool.getConnection.mockResolvedValue(conn);
  conn.query.mockImplementation(async (sql, params) => (/^\s*(INSERT|UPDATE|DELETE)/.test(sql) ? [{ insertId: 1, affectedRows: 1 }] : answer(sql, params)));
  conn.execute.mockResolvedValue([{ affectedRows: 1 }]);
});

const joined = () => [...pool.query.mock.calls, ...conn.query.mock.calls].some(([sql]) => /INTO (league_players|scores)/.test(sql));

describe('putting a player in a round', () => {
  const ways = [
    ['foursome player', (id, player) => call('post', '/api/tournaments/10/foursomes/A/players', id, { playerId: player })],
    ['foursome roster', (id, player) => call('put', '/api/tournaments/10/foursomes/A/roster', id, { playerIds: [3, player] })],
    ['foursome group', (id, player) => call('post', '/api/tournaments/10/foursome-group', id, { group: 'A', playerIds: [3, player] })],
    ['score', (id, player) => call('post', '/api/scores', id, {
      scores: [3, player].map((player_id) => ({ tournament_id: 10, player_id, hole_id: 1, score: 4, foursome_group: 'A' }))
    })]
  ];

  test.each(ways)('%s: a league admin cannot use a player of another league', async (_name, send) => {
    for (const player of [5, '5', 999]) {
      const res = await send(LEAGUE_ADMIN, player);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(OUTSIDER);
    }
    expect(joined()).toBe(false);
  });

  test.each(ways)('%s: own players, shared players and players already in the round are fine', async (_name, send) => {
    for (const player of [2, 6, 8]) expect((await send(LEAGUE_ADMIN, player)).status).toBeLessThan(300);
  });

  test.each(ways)('%s: site admins can add someone from another league', async (_name, send) => {
    expect((await send(SUPER, 5)).status).toBeLessThan(300);
    expect((await send(ADMIN, 5)).status).toBeLessThan(300);
  });
});

describe('deleting a player', () => {
  const sql = () => conn.execute.mock.calls.map(([text]) => text).join('\n');

  test('a league admin only takes them out of this league', async () => {
    // Asking for more than that makes no difference.
    const res = await call('delete', '/api/players/6', LEAGUE_ADMIN, { permanent: true, league_ids: [1, 3] }).expect(200);
    expect(res.body.message).toBe('Player removed from the league');
    expect(sql()).not.toMatch(/DELETE FROM (players|scores|quota|skins_quota|tournament_players) /);
    expect(conn.execute).toHaveBeenCalledWith('DELETE FROM league_players WHERE player_id = ? AND league_id = ?', ['6', 1]);
    expect(conn.execute).toHaveBeenCalledTimes(2);
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  const leftLeagues = () => conn.execute.mock.calls.filter(([text]) => text.startsWith('DELETE FROM league_players')).map(([, params]) => params[1]);

  test.each([[[1]], [[3]], [[1, 3]], [['3', 3]]])('a site admin chooses the leagues: %j', async (league_ids) => {
    await call('delete', '/api/players/6', SUPER, { league_ids }).expect(200);
    expect(leftLeagues()).toEqual([...new Set(league_ids.map(Number))]);
    expect(sql()).not.toMatch(/DELETE FROM (players|scores|quota|skins_quota|tournament_players) /);
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  test.each([[undefined], [{}], [{ league_ids: [] }], [{ league_ids: [1, 9] }], [{ league_ids: ['x'] }], [{ league_ids: 1 }], [{ permanent: 'true' }]])(
    'a site admin who does not choose properly deletes nothing: %j', async (body) => {
      await call('delete', '/api/players/6', SUPER, body).expect(400);
      expect(conn.execute).not.toHaveBeenCalled();
      expect(conn.release).toHaveBeenCalledTimes(1);
    });

  test('a site admin deletes them for good only when asked to', async () => {
    await call('delete', '/api/players/6', SUPER, { permanent: true }).expect(200);
    expect(sql()).toMatch(/DELETE FROM players /);
  });

  test('only site admins can see which leagues a player is in', async () => {
    const res = await call('get', '/api/players/6/leagues', SUPER).expect(200);
    expect(res.body.map((league) => league.id)).toEqual([1, 3]);
    await call('get', '/api/players/6/leagues', LEAGUE_ADMIN).expect(403);
  });
});

describe('editing a player who is also in another league', () => {
  const put = (id, player, body) => call('put', `/api/players/${player}`, id, body);

  test.each([['email', { email: 'new@example.test' }], ['role', { role: 'league_admin' }], ['active', { active: 0 }]])(
    'a league admin cannot change their %s', async (_name, body) => {
      await put(LEAGUE_ADMIN, 6, body).expect(403);
      expect(pool.execute).not.toHaveBeenCalled();
      await put(LEAGUE_ADMIN, 3, body);
      expect(pool.execute).toHaveBeenCalledTimes(1);
      await put(SUPER, 6, body);
      expect(pool.execute).toHaveBeenCalledTimes(2);
    });

  test('but can save the form with those unchanged', async () => {
    await put(LEAGUE_ADMIN, 6, { name: 'New', email: 'old@example.test', role: 'player', active: true, quota_9: 12 });
    expect(pool.execute).toHaveBeenCalledTimes(2);
  });
});

describe('courses are shared by every league', () => {
  test.each([
    ['post', '/api/courses'], ['put', '/api/courses/1'], ['delete', '/api/courses/1'], ['post', '/api/courses/parse-scorecard'],
    ['post', '/api/courses/1/tees'], ['put', '/api/courses/1/tees/2'], ['delete', '/api/courses/1/tees/2'], ['put', '/api/courses/1/tees/2/holes']
  ])('%s %s is for site admins only', async (method, url) => {
    await call(method, url, LEAGUE_ADMIN, {}).expect(403);
    expect((await call(method, url, SUPER, {})).status).not.toBe(403);
  });

  test('league admins can still see them', async () => {
    await call('get', '/api/courses', LEAGUE_ADMIN).expect(200);
  });
});
