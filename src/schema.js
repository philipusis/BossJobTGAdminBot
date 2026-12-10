import { readFileSync } from 'node:fs';
import { logger } from './logger.js';

const tables = ['services', 'admins', 'executors', 'executor_services', 'requests',
  'invitations', 'notifications', 'telegram_updates'];

export class SchemaError extends Error {
  constructor() {
    super('Схема БД неполная или занята другими объектами. Автоматическая инициализация возможна только в пустой схеме; существующие данные не изменены.');
    this.code = 'SCHEMA_INCOMPLETE';
  }
}

// One round trip also verifies connectivity. Respect search_path so tests and
// explicitly isolated installations never inspect or initialize public instead.
async function inspect(db) {
  const { rows: [state] } = await db.query(`SELECT current_schema() AS schema,
    ARRAY(SELECT c.relname::text FROM pg_catalog.pg_class c
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p')) AS tables,
    (EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = current_schema()::regnamespace)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE pronamespace = current_schema()::regnamespace)
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace = current_schema()::regnamespace)) AS occupied`);
  if (!state.schema || state.schema === 'information_schema' || state.schema.startsWith('pg_')) throw new SchemaError();
  if (tables.every(name => state.tables.includes(name))) return { ...state, ready: true };
  if (state.occupied) throw new SchemaError();
  return { ...state, ready: false };
}

export async function ensureSchema(pool) {
  const initial = await inspect(pool);
  if (initial.ready) return false;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Schema-wide lock, independent of Telegram bot_id. Recheck after acquiring
    // it: another starting process may already have committed initialization.
    await client.query('SELECT pg_advisory_xact_lock(1247035970, hashtext($1))', [initial.schema]);
    const state = await inspect(client);
    if (state.schema !== initial.schema) throw new SchemaError();
    if (state.ready) {
      await client.query('COMMIT');
      return false;
    }
    // The canonical script includes its own BEGIN/COMMIT. Move only that outer
    // transaction boundary here, so the lock, recheck and DDL commit together.
    const sql = readFileSync(new URL('../sql/001_initial.sql', import.meta.url), 'utf8')
      .replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '')
      .replaceAll('public.', `"${state.schema.replaceAll('"', '""')}".`);
    logger.info('schema_initializing');
    await client.query(sql);
    await client.query('COMMIT');
    logger.info('schema_initialized');
    return true;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* Discard the connection below. */ }
    throw error;
  } finally {
    // Initialization runs only on an empty schema; discard its dedicated session
    // even on network failures, never return an uncertain transaction to the pool.
    client.release(true);
  }
}
