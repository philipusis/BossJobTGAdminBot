import { transaction } from './db.js';
import { sanitizeUpdate } from './domain.js';
import { errorCode, retryMs } from './telegram.js';
import { logger, now, elapsed } from './logger.js';

export async function persistBatch(pool, botId, batch) {
  if (!batch.length) return;
  const started = now();
  try {
    const inserted = await transaction(pool, async db => {
      let count = 0;
      for (const update of batch) {
        const result = await db.query(`INSERT INTO telegram_updates (bot_id,update_id,payload)
          VALUES ($1,$2,$3) ON CONFLICT (bot_id,update_id) DO NOTHING`, [botId, update.update_id, sanitizeUpdate(update)]);
        count += result.rowCount;
      }
      return count;
    });
    logger.debug('inbox_batch', { outcome: 'success', batch_size: batch.length, inserted,
      duplicates: batch.length - inserted, duration_ms: elapsed(started) });
  } catch (error) {
    logger.debug('inbox_batch', { outcome: 'error', batch_size: batch.length, code: errorCode(error), duration_ms: elapsed(started) });
    throw error;
  }
}
export async function enqueue(db, { botId, recipient, key, payload, requestId = null, executorId = null }) {
  await db.query(`INSERT INTO notifications (event_key,bot_id,recipient_chat_id,payload,request_id,executor_id)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_key) DO NOTHING`,
  [`${botId}:${recipient}:${key}`, botId, recipient, payload, requestId, executorId]);
}
export async function recover(pool, botId) {
  const counts = await transaction(pool, async db => {
    const inbox = await db.query(`UPDATE telegram_updates SET status='pending',locked_until=NULL
      WHERE bot_id=$1 AND status='processing' AND locked_until < now()`, [botId]);
    const outbox = await db.query(`UPDATE notifications SET status='pending',locked_until=NULL
      WHERE bot_id=$1 AND status='sending' AND locked_until < now()`, [botId]);
    return { inbox: inbox.rowCount, outbox: outbox.rowCount };
  });
  if (counts.inbox) logger.warn('inbox_recovered', { count: counts.inbox });
  if (counts.outbox) logger.warn('outbox_recovered', { count: counts.outbox });
}
export async function claimUpdate(pool, botId, lease) {
  return transaction(pool, async db => {
    // One leader/worker, serial processing. Retrying the head blocks later actions,
    // including actions of the same dialog. received_at handles Telegram ID resets.
    const { rows: [row] } = await db.query(`SELECT *, (next_attempt_at IS NULL OR next_attempt_at<=now()) AS ready
      FROM telegram_updates WHERE bot_id=$1 AND status IN ('pending','processing')
      ORDER BY received_at,update_id LIMIT 1 FOR UPDATE`, [botId]);
    if (!row || row.status !== 'pending' || !row.ready) return null;
    const { rows: [claimed] } = await db.query(`UPDATE telegram_updates SET status='processing',attempts=attempts+1,
      locked_until=now()+make_interval(secs=>$3) WHERE bot_id=$1 AND update_id=$2 RETURNING *`, [botId, row.update_id, lease]);
    return claimed;
  });
}
export async function failUpdate(pool, row, error) {
  await pool.query(`UPDATE telegram_updates SET status=$4,locked_until=NULL,last_error=$5,
    next_attempt_at=now()+($6::double precision * interval '1 millisecond')
    WHERE bot_id=$1 AND update_id=$2 AND attempts=$3 AND status='processing'`,
  [row.bot_id, row.update_id, row.attempts, row.attempts >= 8 ? 'failed' : 'pending', errorCode(error), retryMs(row.attempts, error)]);
}
export async function processUpdate(pool, row, handler) {
  const afterCommit = await transaction(pool, async db => {
    const { rows: [current] } = await db.query(`SELECT status,attempts FROM telegram_updates
      WHERE bot_id=$1 AND update_id=$2 FOR UPDATE`, [row.bot_id, row.update_id]);
    if (current?.status !== 'processing' || current.attempts !== row.attempts) return undefined;
    const finish = await handler(db, row);
    await db.query(`UPDATE telegram_updates SET status='processed',processed_at=now(),locked_until=NULL,last_error=NULL
      WHERE bot_id=$1 AND update_id=$2`, [row.bot_id, row.update_id]);
    return finish;
  });
  // No business work is repeated if a post-commit Telegram response is lost.
  await afterCommit?.();
}
export async function claimNotification(pool, botId, lease) {
  return transaction(pool, async db => {
    const { rows: [row] } = await db.query(`SELECT * FROM notifications WHERE bot_id=$1 AND status='pending'
      AND (next_attempt_at IS NULL OR next_attempt_at<=now()) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`, [botId]);
    if (!row) return null;
    const { rows: [claimed] } = await db.query(`UPDATE notifications SET status='sending',attempts=attempts+1,
      locked_until=now()+make_interval(secs=>$3) WHERE bot_id=$1 AND id=$2 RETURNING *`, [botId, row.id, lease]);
    return claimed;
  });
}
export async function finishNotification(pool, row, messageId) {
  await pool.query(`UPDATE notifications SET status='sent',sent_at=now(),telegram_message_id=$4,
    locked_until=NULL,last_error=NULL WHERE bot_id=$1 AND id=$2 AND attempts=$3 AND status='sending'`,
  [row.bot_id, row.id, row.attempts, messageId]);
}
export async function failNotification(pool, row, error) {
  await pool.query(`UPDATE notifications SET status=$4,locked_until=NULL,last_error=$5,
    next_attempt_at=now()+($6::double precision * interval '1 millisecond')
    WHERE bot_id=$1 AND id=$2 AND attempts=$3 AND status='sending'`,
  [row.bot_id, row.id, row.attempts, error.permanent ? 'failed' : 'pending', errorCode(error), retryMs(row.attempts, error)]);
}
