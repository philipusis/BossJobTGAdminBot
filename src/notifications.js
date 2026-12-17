import { claimNotification, failNotification, finishNotification } from './queues.js';
import { retryMs, errorCode } from './telegram.js';
import { logger, now, elapsed } from './logger.js';

const permanent = code => Object.assign(new Error(code), { code, permanent: true });
export async function notificationMessage(db, row) {
  const p = row.payload;
  if (p?.v !== 1) throw permanent('INVALID_PAYLOAD');
  if (p.type === 'reply') {
    if (typeof p.text !== 'string' || p.text.length > 4096) throw permanent('INVALID_PAYLOAD');
    if (p.protected !== false) await activeRecipient(db, row.recipient_chat_id);
    return { text: p.text, ...(p.reply_markup ? { reply_markup: p.reply_markup } : {}) };
  }
  if (['request_created', 'global_limit'].includes(p.type)) {
    await activeRecipient(db, row.recipient_chat_id, 'notify_new_requests');
  } else if (p.type === 'executor_registered') {
    await activeRecipient(db, row.recipient_chat_id, 'notify_executor_registrations');
  } else {
    await activeRecipient(db, row.recipient_chat_id);
  }
  if (p.type === 'executor_registered' && row.executor_id) {
    const { rows: [e] } = await db.query('SELECT * FROM executors WHERE id=$1', [row.executor_id]);
    if (!e) throw permanent('EXECUTOR_NOT_FOUND');
    return { text: `Исполнитель зарегистрировался\nTelegram ID: ${e.telegram_user_id}${e.telegram_username ? '\n@'+e.telegram_username : ''}`,
      reply_markup: { inline_keyboard: [[{ text: 'Выбрать виды работ', callback_data: `edit:${e.id}` }]] } };
  }
  if (p.type === 'request_created' && row.request_id) {
    const { rows: [r] } = await db.query(`SELECT r.*,s.title,e.name AS executor_name FROM requests r
      JOIN services s ON s.id=r.service_id LEFT JOIN executors e ON e.id=r.executor_id WHERE r.id=$1`, [row.request_id]);
    if (!r) throw permanent('REQUEST_NOT_FOUND');
    const contacts = [r.client_username && `Telegram: @${r.client_username}`, r.client_phone && `Телефон: ${r.client_phone}`,
      r.client_email && `Email: ${r.client_email}`].filter(Boolean).join('\n');
    const text = `Запрос №${r.id}\nКлиент: ${r.client_name.slice(0,200)}\n${contacts}\nУслуга: ${r.title.slice(0,200)}\n${r.executor_id ? 'Исполнитель: '+String(r.executor_name || '').slice(0,200) : 'Исполнитель не назначен'}${r.client_comment ? '\nКомментарий: '+r.client_comment : ''}`;
    return { text: [...text].slice(0,4096).join('') };
  }
  if (p.type === 'global_limit' && Number.isInteger(p.limit) && p.limit > 0 && Number.isInteger(p.window_seconds) && p.window_seconds > 0) {
    return { text: `Сработал общий лимит заявок: ${p.limit} за ${p.window_seconds} сек. Новые заявки временно ограничены.` };
  }
  throw permanent('INVALID_PAYLOAD');
}
async function activeRecipient(db, recipient, subscription) {
  const { rows: [admin] } = await db.query('SELECT notify_new_requests,notify_executor_registrations FROM admins WHERE telegram_user_id=$1 AND active', [recipient]);
  if (!admin) throw permanent('RECIPIENT_INACTIVE');
  if (subscription && !admin[subscription]) throw permanent('RECIPIENT_UNSUBSCRIBED');
}
export async function sendNext({ pool, botId, api, settings }) {
  // Keep the bot-wide flood-control pause even when a process restarts.
  const { rows: [cooldown] } = await pool.query(`SELECT ceil(extract(epoch FROM (max(next_attempt_at)-now()))*1000) AS wait
    FROM notifications WHERE bot_id=$1 AND status='pending' AND last_error='TELEGRAM_429' AND next_attempt_at>now()`, [botId]);
  if (Number(cooldown.wait) > 0) {
    logger.debug('outbox_cooldown', { wait_ms: Number(cooldown.wait) });
    return Number(cooldown.wait);
  }
  const row = await claimNotification(pool, botId, settings.leaseSeconds);
  if (!row) return 0;
  const started = now();
  try {
    const message = await notificationMessage(pool, row);
    const result = await api.call('sendMessage', { chat_id: row.recipient_chat_id, ...message });
    await finishNotification(pool, row, result.message_id);
    logger.debug('outbox_send', { outcome: 'success', status: 'sent', attempt: row.attempts, duration_ms: elapsed(started) });
    return settings.notificationInterval;
  } catch (error) {
    await failNotification(pool, row, error);
    const retry = retryMs(row.attempts, error);
    logger[error.permanent ? 'error' : 'warn']('outbox_send', { outcome: 'error',
      status: error.permanent ? 'failed' : 'pending', attempt: row.attempts, duration_ms: elapsed(started),
      code: errorCode(error), ...(!error.permanent ? { retry_ms: retry } : {}) });
    // Pause the entire sender on 429, not only the failed recipient's record.
    return error.code === 429 ? retry : settings.notificationInterval;
  }
}
