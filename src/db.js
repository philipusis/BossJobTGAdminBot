import pg from 'pg';
import { logger, now, elapsed, safeCode, sqlLabels, bindLogContext } from './logger.js';

export function createPool(settings, telemetry = logger) {
  const pool = new pg.Pool(settings);
  pool.on('connect', client => {
    const query = client.query.bind(client);
    client.query = (...args) => {
      if (!telemetry.enabled('debug')) return query(...args);
      const started = now(), labels = sqlLabels(args[0]);
      const finish = bindLogContext((error, result) => telemetry.debug('db_query', { ...labels,
        duration_ms: elapsed(started), outcome: error ? 'error' : 'success',
        ...(error ? { code: safeCode(error) } : {}), row_count: result?.rowCount }));
      // pg.Pool.query uses a callback internally; transactions use promises.
      const callback = typeof args.at(-1) === 'function' ? args.pop() : null;
      if (callback) {
        args.push((error, result) => { finish(error, result); callback(error, result); });
        try { return query(...args); } catch (error) { finish(error); throw error; }
      }
      try {
        const pending = query(...args);
        if (typeof pending?.then !== 'function') return pending;
        return pending.then(result => { finish(null, result); return result; }, error => { finish(error); throw error; });
      } catch (error) { finish(error); throw error; }
    };
  });
  const connect = pool.connect.bind(pool);
  pool.connect = callback => {
    if (!telemetry.enabled('debug')) return connect(callback);
    const started = now();
    const finish = bindLogContext(error => telemetry.debug('db_pool_wait', { duration_ms: elapsed(started),
      outcome: error ? 'error' : 'success', ...(error ? { code: safeCode(error) } : {}),
      db_total: pool.totalCount, db_idle: pool.idleCount, db_waiting: pool.waitingCount }));
    if (typeof callback === 'function') return connect((error, client, release) => { finish(error); callback(error, client, release); });
    return connect().then(client => { finish(); return client; }, error => { finish(error); throw error; });
  };
  return pool;
}

export async function transaction(pool, fn) {
  return logger.profile('db_transaction', {}, async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* Broken connection is discarded below. */ }
      throw error;
    } finally { client.release(); }
  });
}

// Dedicated session, never returned to the pool while the lock is held.
export async function acquireLeadership(pool, botId, onLost) {
  const client = await pool.connect();
  let lost = false;
  const fail = () => { if (!lost) { lost = true; onLost(); } };
  client.on('error', fail);
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [botId]);
    if (!rows[0].locked) throw Object.assign(new Error('Уже работает другой экземпляр этого бота'), { code: 'ALREADY_RUNNING' });
  } catch (error) { client.release(true); throw error; }
  const check = async () => {
    if (lost) throw Object.assign(new Error('Leadership lost'), { code: 'LEADERSHIP_LOST' });
    try { await client.query('SELECT 1'); } catch (error) { fail(); throw error; }
  };
  // The workers/poller explicitly check this session before work. Connection
  // errors also stop the owner. An additional SQL heartbeat timer is redundant.
  return { check, async close() {
    lost = true;
    // Closing the session releases the advisory lock even after connection failure.
    client.release(true);
  } };
}
