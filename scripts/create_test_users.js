// Create (or reset) one test login per role in a league, for local testing only.
// The accounts use @npgolf.test emails so they never collide with real players.
// A new random password is generated on each run and printed with the emails;
// save the output to .env.testusers (git-ignored by the .env.* rule).
//
// Usage:
//   docker exec npgolf-app node scripts/create_test_users.js [leagueAlias] > .env.testusers
// Default league alias: paradise
require('dotenv').config();
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { hashPassword, passwordProblem } = require('../src/utils/passwords');

const ROLES = [
  ['super_admin', 'Test Super Admin', 'M'],
  ['admin', 'Test Admin', 'M'],
  ['league_admin', 'Test League Admin', 'F'],
  ['player', 'Test Player', 'M'],
  ['player', 'Test Player Two', 'F']
];

const makePassword = () => {
  for (;;) {
    const pw = `Np-${crypto.randomBytes(9).toString('base64url')}`;
    if (!passwordProblem || !passwordProblem(pw)) return pw;
  }
};

(async () => {
  if (process.env.NODE_ENV === 'production') {
    console.error('Refusing to create test users with NODE_ENV=production');
    process.exit(1);
  }
  const alias = process.argv[2] || 'paradise';
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || '',
    database: process.env.DB_NAME || 'npgolf'
  });

  const [[league]] = await conn.query('SELECT id, billing_entity_id, name FROM leagues WHERE alias = ?', [alias]);
  if (!league) throw new Error(`No league with alias '${alias}'`);

  const password = makePassword();
  const hash = await hashPassword(password);
  const lines = [];

  let n = 0;
  for (const [role, name, sex] of ROLES) {
    n += 1;
    const email = `test.${role.replace('_', '')}${role === 'player' ? n - 3 : ''}.${alias}@npgolf.test`;
    const [existing] = await conn.query('SELECT id FROM players WHERE email = ?', [email]);
    let id;
    if (existing.length) {
      id = existing[0].id;
      await conn.query('UPDATE players SET password = ?, role = ?, active = 1 WHERE id = ?', [hash, role, id]);
    } else {
      const [r] = await conn.query(
        `INSERT INTO players (billing_entity_id, name, email, sex, role, active, password, quota_18, quota_9)
         VALUES (?, ?, ?, ?, ?, 1, ?, 18, 9)`,
        [league.billing_entity_id, name, email, sex, role, hash]
      );
      id = r.insertId;
    }
    const [member] = await conn.query('SELECT id FROM league_players WHERE league_id = ? AND player_id = ?', [league.id, id]);
    if (!member.length) {
      await conn.query('INSERT INTO league_players (league_id, player_id, quota_18, quota_9) VALUES (?, ?, 18, 9)', [league.id, id]);
    }
    lines.push(`${role.padEnd(13)} ${email}`);
  }
  await conn.end();

  console.log(`League: ${league.name} (/${alias})`);
  console.log(lines.join('\n'));
  console.log(`Password (all accounts): ${password}`);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
