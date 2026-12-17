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
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace = current_schema()::regnamespace)) AS occupied,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.requests',current_schema()))
      AND attname='client_comment' AND atttypid='text'::regtype AND NOT attisdropped) AS details_ready,
    NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid=to_regclass(format('%I.requests',current_schema()))
      AND conname IN ('requests_one_contact','requests_at_least_one_contact')) AS optional_contacts_ready,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_new_requests' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS subscriptions_ready,
    EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.admins',current_schema()))
      AND attname='notify_executor_registrations' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS executor_subscriptions_ready,
    (EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.invitations',current_schema()))
      AND attname='executor_id' AND atttypid='bigint'::regtype AND NOT attisdropped)
     AND EXISTS(SELECT FROM pg_attribute WHERE attrelid=to_regclass(format('%I.executors',current_schema()))
      AND attname='telegram_user_id' AND NOT attnotnull AND NOT attisdropped)) AS manual_executors_ready,
    EXISTS(SELECT FROM pg_constraint WHERE conrelid=to_regclass(format('%I.requests',current_schema()))
      AND conname='requests_comment_length' AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%char_length(client_comment) <= 3000%') AS comment_length_ready`);
  if (!state.schema || state.schema === 'information_schema' || state.schema.startsWith('pg_')) throw new SchemaError();
  if (tables.every(name => state.tables.includes(name))) return { ...state, ready: true };
  if (state.occupied) throw new SchemaError();
  return { ...state, ready: false };
}

export async function ensureSchema(pool, {
  readDetailsMigration = () => readFileSync(new URL('../sql/002_request_details.sql', import.meta.url), 'utf8'),
  readMigration = () => readFileSync(new URL('../sql/003_admin_request_subscriptions.sql', import.meta.url), 'utf8'),
  readExecutorMigration = () => readFileSync(new URL('../sql/004_executor_registration_subscriptions.sql', import.meta.url), 'utf8'),
  readManualMigration = () => readFileSync(new URL('../sql/005_manual_executors.sql', import.meta.url), 'utf8'),
  readCommentMigration = () => readFileSync(new URL('../sql/006_request_comment_length.sql', import.meta.url), 'utf8'),
  readContactsMigration = () => readFileSync(new URL('../sql/007_optional_request_contacts.sql', import.meta.url), 'utf8')
} = {}) {
  const initial = await inspect(pool);
  if (initial.ready && initial.details_ready && initial.subscriptions_ready && initial.executor_subscriptions_ready && initial.manual_executors_ready && initial.comment_length_ready && initial.optional_contacts_ready) return false;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Schema-wide lock, independent of Telegram bot_id. Recheck after acquiring
    // it: another starting process may already have committed initialization.
    await client.query('SELECT pg_advisory_xact_lock(1247035970, hashtext($1))', [initial.schema]);
    const state = await inspect(client);
    if (state.schema !== initial.schema) throw new SchemaError();
    if (state.ready && state.details_ready && state.subscriptions_ready && state.executor_subscriptions_ready && state.manual_executors_ready && state.comment_length_ready && state.optional_contacts_ready) {
      await client.query('COMMIT');
      return false;
    }
    // The canonical script includes its own BEGIN/COMMIT. Move only that outer
    // transaction boundary here, so the lock, recheck and DDL commit together.
    const scripts = state.ready
      ? [!state.details_ready && readDetailsMigration(), !state.subscriptions_ready && readMigration(), !state.executor_subscriptions_ready && readExecutorMigration(), !state.manual_executors_ready && readManualMigration(),
          !state.comment_length_ready && readCommentMigration(), (!state.details_ready || !state.optional_contacts_ready) && readContactsMigration()].filter(Boolean)
      : [readFileSync(new URL('../sql/001_initial.sql', import.meta.url), 'utf8')];
    const sql = scripts.map(script => script.replace(/^BEGIN;\s*$/m, '').replace(/^COMMIT;\s*$/m, '')
      .replaceAll('public.', `"${state.schema.replaceAll('"', '""')}".`)).join('\n');
    logger.info(state.ready ? 'schema_migrating' : 'schema_initializing');
    await client.query(sql);
    await client.query('COMMIT');
    logger.info(state.ready ? 'schema_migrated' : 'schema_initialized');
    return true;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* Discard the connection below. */ }
    throw error;
  } finally {
    // Discard the dedicated initialization/migration session
    // even on network failures, never return an uncertain transaction to the pool.
    client.release(true);
  }
}
