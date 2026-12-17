// Text messages per league: who may turn them on, and that nothing is sent
// when they're off. Real auth middleware; the database and Twilio are mocked.
const fs = require('fs');
const path = require('path');
const request = require('supertest');

process.env.JWT_SECRET = 'test-secret';
process.env.APP_BASE_URL = 'https://golf.example.test';

const mockCreate = jest.fn();
jest.mock('twilio', () => {
  const real = jest.requireActual('twilio');
  return Object.assign(() => ({ messages: { create: mockCreate } }), {
    validateRequest: real.validateRequest, getExpectedTwilioSignature: real.getExpectedTwilioSignature
  });
});
jest.mock('../src/email', () => ({ ...jest.requireActual('../src/email'), sendEmail: jest.fn(async () => ({})) }));
jest.mock('../src/db', () => ({ query: jest.fn(), execute: jest.fn(), getConnection: jest.fn() }));

const twilio = require('twilio');
const pool = require('../src/db');
const { sendEmail } = require('../src/email');
const { signAccessToken } = require('../src/utils/authTokens');
const { normalizePhone, sendLeagueText } = require('../src/twilio');
const app = require('../src/server');

// League 1 "Desert" (/one) and league 2 "Harbor" (/two). Player 9 is in both.
const ROLES = { 1: 'super_admin', 2: 'league_admin', 3: 'admin', 4: 'player', 9: 'player' };
const MEMBERS = { 1: [2, 3, 4, 9], 2: [2, 9] };
const NAMES = { 1: 'Desert', 2: 'Harbor' };
const LEAGUE_OF = { 10: 1, 20: 2 };
let enabled; // league id -> sms_enabled; a missing key means no settings row
let player;
let optedIn;

const answer = async (sql, params = []) => {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (s.startsWith('SELECT id, name, email, role, active, password')) {
    return [[{ id: params[0], name: 'U', email: 'u@x.co', role: ROLES[params[0]], active: 1, password: 'h' }]];
  }
  if (/FROM leagues WHERE alias/.test(s)) {
    const id = { one: 1, two: 2 }[params[0]];
    return [id ? [{ id, billing_entity_id: 1, name: NAMES[id], alias: params[0], active: 1 }] : []];
  }
  if (s.startsWith('SELECT l.name, ls.sms_enabled')) {
    return [NAMES[params[0]] ? [{ name: NAMES[params[0]], sms_enabled: enabled[params[0]] ?? null }] : []];
  }
  if (s.startsWith('SELECT 1 FROM league_players')) return [(MEMBERS[params[0]] || []).includes(Number(params[1])) ? [{ 1: 1 }] : []];
  if (s.startsWith('SELECT league_id FROM tournament')) return [LEAGUE_OF[params[0]] ? [{ league_id: LEAGUE_OF[params[0]] }] : []];
  if (/FROM tournament( t|) (JOIN course|WHERE id)/.test(s)) return [[{ id: params[0], league_id: LEAGUE_OF[params[0]], date: '2027-03-17', course_name: 'Oak' }]];
  if (s.startsWith('UPDATE league_settings SET sms_enabled')) { enabled[params[1]] = params[0]; return [{}]; }
  if (s.startsWith('SELECT * FROM league_settings')) return [params[0] in enabled ? [{ league_id: params[0], sms_enabled: enabled[params[0]] }] : []];
  if (/FROM leagues WHERE id/.test(s)) return [NAMES[params[0]] ? [{ id: Number(params[0]), billing_entity_id: 1, active: 1 }] : []];
  if (s.startsWith('SELECT id, phone FROM players WHERE sms_allowed = 1')) return [optedIn];
  if (s.startsWith('SELECT p.id, p.role, p.email, p.phone')) return [[player]];
  if (s.startsWith('SELECT phone')) return [[player]];
  if (/^SELECT (p\.id, )?p\.name, p\.phone/.test(s)) return [[player]];
  if (s.startsWith('SELECT id, league_id, season_year') || /FROM league_seasons/.test(s)) return [[{ id: 1, league_id: 1, season_year: 2027, status: 'open' }]];
  if (/^INSERT/.test(s)) return [{ insertId: 77 }];
  return [[]];
};

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  process.env.SMS_ENABLED = 'true';
  process.env.TWILIO_AUTH_TOKEN = 'tok';
  enabled = { 1: 1, 2: 0 };
  player = { id: 9, name: 'Pat', role: 'player', phone: '(813) 555-0100', email: 'pat@x.co', sms_allowed: 1, email_allowed: 1 };
  optedIn = [];
  mockCreate.mockReset().mockResolvedValue({ sid: 'SM1' });
  sendEmail.mockClear();
  pool.query.mockReset().mockImplementation(answer);
  pool.execute.mockReset().mockImplementation(answer);
});
afterAll(() => { delete process.env.SMS_ENABLED; });

const as = (id) => `Bearer ${signAccessToken({ id, password: 'h' }, process.env.JWT_SECRET, '1h')}`;
const call = (method, url, id, body) => {
  const req = request(app)[method](url);
  return (id ? req.set('Authorization', as(id)) : req).send(body);
};
const writes = () => [...pool.query.mock.calls, ...pool.execute.mock.calls].filter(([sql]) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql));
const texts = () => mockCreate.mock.calls.map(([m]) => m);

describe('who can turn a league\'s texts on or off', () => {
  test.each([['super admin', 1, 200], ['older admin role', 3, 403], ['league admin', 2, 403], ['player', 4, 403], ['nobody signed in', null, 401]])(
    '%s', async (_n, id, status) => {
      for (const url of ['/api/leagues/2/texting', '/two/api/leagues/2/texting']) {
        enabled[2] = 0;
        const res = await call('put', url, id, { enabled: true });
        expect(res.status).toBe(status);
        expect(enabled[2]).toBe(status === 200 ? 1 : 0);
      }
    });

  test('it changes only the league named, and can be turned off again', async () => {
    const on = await call('put', '/api/leagues/2/texting', 1, { enabled: true });
    expect(on.body).toMatchObject({ league_id: 2, sms_enabled: 1, texting_on: true });
    await call('put', '/api/leagues/1/texting', 1, { enabled: false }).expect(200);
    expect(enabled).toEqual({ 1: 0, 2: 1 });
  });

  test.each([[{}], [{ enabled: 'false' }], [{ enabled: 1 }], [{ sms_enabled: true }]])('%j is refused', async (body) => {
    await call('put', '/api/leagues/2/texting', 1, body).expect(400);
    expect(writes()).toEqual([]);
  });

  test('an unknown league is 404', () => call('put', '/api/leagues/99/texting', 1, { enabled: true }).expect(404));

  // Every other route that writes a league or its settings.
  test.each([
    ['league settings', 'put', '/two/api/leagues/2/settings', 2, {}],
    ['league settings as super admin', 'put', '/two/api/leagues/2/settings', 1, {}],
    ['settings', 'put', '/two/api/settings', 2, { tournament_fee_18_holes: 20 }],
    ['league', 'put', '/two/api/leagues/2', 2, { name: 'Harbor' }],
    ['new league', 'post', '/api/leagues', 1, { billing_entity_id: 1, name: 'N', slug: 'n' }]
  ])('saving the %s cannot change it', async (_n, method, url, id, body) => {
    if (method === 'post') {
      pool.query.mockImplementation(async (sql, p) => (/FROM billing_entities/.test(sql) ? [[{ id: 1 }]] : answer(sql, p)));
    }
    const res = await call(method, url, id, { ...body, sms_enabled: 1, texting_on: true, enabled: true });
    expect(res.status).toBeLessThan(300);
    expect(writes().length).toBeGreaterThan(0);
    expect(writes().some(([sql]) => /sms_enabled/.test(sql))).toBe(false);
    expect(enabled[2]).toBe(0);
  });

  test('new leagues start off', () => {
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    expect(read('schema.sql')).toMatch(/`sms_enabled` tinyint\(1\) NOT NULL DEFAULT '0'/);
    expect(read('migrations/072_sms_enabled_per_league.sql')).toMatch(/sms_enabled TINYINT\(1\) NOT NULL DEFAULT 0/);
  });

  test('a league admin can see the status', async () => {
    const res = await call('get', '/one/api/leagues/1/settings', 2);
    expect(res.body).toMatchObject({ sms_enabled: 1, sms_site_enabled: true, texting_on: true });
    process.env.SMS_ENABLED = 'false';
    const off = await call('get', '/one/api/settings', 2);
    expect(off.body).toMatchObject({ sms_enabled: 1, texting_on: false });
  });
});

const SENDS = (alias, round) => [
  ['invite-sms', `/${alias}/api/tournaments/${round}/invite-sms`, {}],
  ['send-sms', `/${alias}/api/tournaments/${round}/send-sms`, {}],
  ['send-invitations', `/${alias}/api/tournaments/${round}/send-invitations`, { method: 'sms' }],
  ['one player', `/${alias}/api/players/9/send-sms`, { message: 'Hello' }]
];

describe('sending', () => {
  test.each(SENDS('one', 10))('%s sends when the league is on, naming the league', async (_n, url, body) => {
    await call('post', url, 2, body).expect(200);
    expect(texts()).toHaveLength(1);
    expect(texts()[0].to).toBe('+18135550100');
    expect(texts()[0].body).toMatch(/^Desert: /);
  });

  test.each(SENDS('two', 20))('%s sends nothing when the league is off', async (_n, url, body) => {
    const res = await call('post', url, 2, body);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/turned off for this league/);
    expect(texts()).toEqual([]);
  });

  test.each(SENDS('one', 10))('%s sends nothing when the whole site is off', async (_n, url, body) => {
    process.env.SMS_ENABLED = 'false';
    const res = await call('post', url, 2, body);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/whole site/);
    expect(texts()).toEqual([]);
  });

  test.each(SENDS('one', 10))('%s sends nothing when the league has no settings', async (_n, url, body) => {
    enabled = {};
    await call('post', url, 2, body).expect(409);
    expect(texts()).toEqual([]);
  });

  test('an unnamed league or method sends nothing', async () => {
    await call('post', '/api/players/9/send-sms', 1, { message: 'Hi' }).expect(400);
    await call('post', '/one/api/tournaments/10/send-invitations', 2, {}).expect(400);
    for (const id of [undefined, null, 0, 'x', 99]) await expect(sendLeagueText(id, '8135550100', 'Hi')).rejects.toThrow();
    expect(texts()).toEqual([]);
  });

  test('"both" still emails when texts are off, and says so', async () => {
    const res = await call('post', '/two/api/tournaments/20/send-invitations', 2, { method: 'both' }).expect(200);
    expect(res.body.sms).toMatchObject({ sent: 0, skipped: expect.stringMatching(/turned off/) });
    expect(res.body.email.sent).toBe(1);
    expect(texts()).toEqual([]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  test('turning a league off during a send stops the rest', async () => {
    mockCreate.mockImplementation(async () => { enabled[1] = 0; return {}; });
    pool.query.mockImplementation(async (sql, p) => (/SELECT p\.id, p\.name, p\.phone/.test(sql) ? [[player, { ...player, id: 4 }]] : answer(sql, p)));
    const res = await call('post', '/one/api/tournaments/10/invite-sms', 2, {}).expect(200);
    expect(res.body).toMatchObject({ sent: 1, failed: [{ id: 4 }] });
    expect(texts()).toHaveLength(1);
  });

  test.each([[1, true, 1], [2, true, 0], [1, false, 0]])('sign-up in league %i with the box %j sends %i', async (league_id, sms_allowed, count) => {
    pool.query.mockImplementation(async (sql, p) => (/SELECT p\.id\s+FROM players p/.test(sql) ? [[]] : answer(sql, p)));
    await call('post', '/api/auth/register', null, {
      league_id, sms_allowed, name: 'New Person', email: 'new@x.co', phone: '813-555-0123', password: 'correct4horsebattery'
    }).expect(201);
    expect(texts()).toHaveLength(count);
  });

  test('no file but src/twilio.js can send a text', () => {
    const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(path.join(dir, f.name)) : [path.join(dir, f.name)]));
    const offenders = files(path.join(__dirname, '../src')).filter((f) => !/src[\\/](middleware[\\/])?twilio\.js$/.test(f))
      .filter((f) => /messages\.create|require\('twilio'\)|api\.twilio/.test(fs.readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
    expect(require('../src/twilio').sendSMS).toBeUndefined();
  });
});

describe('consent', () => {
  const smsWrites = () => writes().filter(([sql]) => /sms_allowed/.test(sql));

  test('adding a player sends nothing and does not opt them in', async () => {
    await call('post', '/one/api/players', 2, { name: 'New', email: 'n@x.co', phone: '8135550199', sms_allowed: 1 }).expect(201);
    expect(texts()).toEqual([]);
    const [sql, values] = writes().find(([s]) => /INSERT INTO players/.test(s));
    const names = sql.match(/players \(([^)]*)\)/)[1].split(',').map((n) => n.trim());
    expect(values[names.indexOf('sms_allowed')]).toBe(0);
    expect(values[names.indexOf('email_allowed')]).toBe(1);
  });

  test.each([1, 2])('admin %i cannot opt a player in', async (id) => {
    player.sms_allowed = 0;
    await call('put', '/one/api/players/9', id, { sms_allowed: 1 }).expect(403);
    expect(writes()).toEqual([]);
  });

  test.each([
    ['turning texts off', { sms_allowed: 0 }, true],
    ['a new number', { phone: '8135550999', sms_allowed: 1 }, true],
    ['removing the number', { phone: null }, true],
    ['the same number written differently', { phone: '813.555.0100', sms_allowed: 1 }, false],
    ['another change', { name: 'Patricia' }, false]
  ])('an admin edit: %s', async (_n, body, optsOut) => {
    await call('put', '/one/api/players/9', 2, body);
    expect(writes().length).toBeGreaterThan(0);
    expect(smsWrites().some(([sql]) => /sms_allowed = 0/.test(sql))).toBe(optsOut);
  });

  test('players choose for themselves only', async () => {
    await call('put', '/one/api/players/me/texting', 9, { sms_allowed: true, id: 4 }).expect(200);
    expect(smsWrites()[0][1]).toEqual([1, 9]);
    await call('put', '/one/api/players/me/texting', 9, { sms_allowed: false }).expect(200);
    expect(smsWrites()[1][1]).toEqual([0, 9]);
    await call('put', '/one/api/players/me/texting', null, { sms_allowed: true }).expect(401);
    await call('put', '/one/api/players/me/texting', 9, { sms_allowed: 'no' }).expect(400);
    player.phone = null;
    await call('put', '/one/api/players/me/texting', 9, { sms_allowed: true }).expect(400);
    expect(smsWrites()).toHaveLength(2);
  });

  test.each([['STOP', [5, 6, 7]], [' stop ', [5, 6, 7]], ['Stop by at 5?', null]])('a reply of %j', async (Body, ids) => {
    optedIn = [{ id: 5, phone: '(813) 555-0100' }, { id: 6, phone: '18135550100' }, { id: 7, phone: '+18135550100' }, { id: 8, phone: '8135550101' }];
    const body = { From: '+18135550100', Body };
    const sig = twilio.getExpectedTwilioSignature('tok', 'https://golf.example.test/api/players/sms-webhook', body);
    await request(app).post('/api/players/sms-webhook').type('form').set('X-Twilio-Signature', sig).send(body).expect(200);
    expect(smsWrites().map(([, p]) => p)).toEqual(ids ? [ids] : []);
  });

  test.each([
    ['8135550100', '+18135550100'], ['1 (813) 555-0100', '+18135550100'], ['+44 20 7946 0958', '+442079460958'],
    ['555-0100', null], ['', null], [null, null]
  ])('phone %j becomes %j', (raw, e164) => expect(normalizePhone(raw)).toBe(e164));
});
