import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { config, loadLocalEnv } from '../src/config.js';
import { createPool } from '../src/db.js';

export async function testDatabase({ empty = false } = {}) {
  loadLocalEnv();
  const settings = config(process.env, { databaseOnly: true });
  const url = new URL(settings.db.connectionString);
  const host = url.hostname;
  const privateHost = host === 'localhost' || host === '[::1]' || (isIP(host) === 4 &&
    (/^(127\.|10\.|192\.168\.)/.test(host) || (host.startsWith('172.') && Number(host.split('.')[1])>=16 && Number(host.split('.')[1])<=31)));
  if (process.env.TEST_LOCAL_DB_CONFIRMED !== 'true' || process.env.TEST_WINDOWS_PG_HOST !== host || !privateHost || url.pathname !== '/jobstgbot') {
    throw new Error('DB tests require explicitly confirmed local Windows PostgreSQL (TEST_WINDOWS_PG_HOST, TEST_LOCAL_DB_CONFIRMED=true).');
  }
  const owner = createPool({ ...settings.db, max: 1 });
  const schema = 'admin_test_'+randomBytes(8).toString('hex');
  const options = `-c search_path=${schema},pg_catalog`;
  const pool = createPool({ ...settings.db, options });
  try {
    await owner.query('SELECT 1');
    const { rows: [server] } = await owner.query('SELECT version() AS version');
    if (!/Visual C\+\+|mingw|windows/i.test(server.version)) throw new Error('Tests require Windows PostgreSQL');
    await owner.query(`CREATE SCHEMA ${schema}`);
    if (!empty) {
      const sql = readFileSync(new URL('../sql/001_initial.sql', import.meta.url),'utf8').replaceAll('public.',`${schema}.`);
      await owner.query(sql);
    }
  } catch {
    try { await owner.query('ROLLBACK'); await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } catch { /* Connection may be unavailable. */ }
    await pool.end(); await owner.end();
    throw new Error('Cannot initialize tests on the confirmed Windows PostgreSQL server; no working tables were changed.');
  }
  return { pool, schema, settings, options, async close() {
    await pool.end();
    // Identifier is generated above, never supplied by a user; public is never dropped.
    await owner.query(`DROP SCHEMA ${schema} CASCADE`);
    await owner.end();
  } };
}
