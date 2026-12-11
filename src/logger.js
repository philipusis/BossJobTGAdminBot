import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: Infinity };
const context = new AsyncLocalStorage();
const events = new Set([
  'starting', 'leadership_acquired', 'ready', 'stopping', 'stopped', 'fatal',
  'schema_initializing', 'schema_initialized', 'schema_migrating', 'schema_migrated',
  'db_connection_lost', 'db_pool_wait', 'db_query', 'db_transaction', 'resources',
  'telegram_request', 'poll_retry', 'inbox_batch', 'inbox_process', 'inbox_recovered',
  'outbox_recovered', 'outbox_send', 'outbox_cooldown', 'update_retry', 'sender_retry',
  'callback_answer_failed', 'invitation_delivery_failed_generate_again', 'action_rejected'
]);
const actions = new Set(['poll', 'notification', 'register_admin', 'start', 'help', 'cancel', 'request_notifications', 'executor_notifications',
  'menu', 'invite', 'list', 'executors', 'executor', 'edit', 'profile', 'enable', 'disable', 'field', 'toggle', 'services', 'save', 'admit', 'message', 'unknown',
  'work_list', 'work_new', 'work_card', 'work_edit', 'work_delete', 'work_field', 'work_active', 'work_save', 'work_cancel', 'work_confirm']);
const tags = {
  method: new Set(['getMe', 'getWebhookInfo', 'getUpdates', 'deleteWebhook', 'sendMessage', 'answerCallbackQuery', 'other']),
  outcome: new Set(['success', 'error', 'cancelled', 'rollback', 'stale']),
  operation: new Set(['select', 'insert', 'update', 'delete', 'begin', 'commit', 'rollback', 'other']),
  table: new Set(['services', 'admins', 'executors', 'executor_services', 'requests', 'invitations', 'notifications', 'telegram_updates', 'other']),
  reason: new Set(['SIGTERM', 'SIGINT', 'shutdown', 'fatal', 'leadership_lost']),
  action: actions,
  status: new Set(['pending', 'processing', 'processed', 'sending', 'sent', 'failed'])
};
const numericFields = new Set(['duration_ms', 'wait_ms', 'queue_wait_ms', 'attempt', 'retry_ms',
  'batch_size', 'inserted', 'duplicates', 'count', 'row_count', 'http_status', 'retry_after_seconds',
  'db_total', 'db_idle', 'db_waiting', 'rss_bytes', 'heap_used_bytes', 'heap_total_bytes',
  'external_bytes', 'uptime_ms', 'cpu_user_ms', 'cpu_system_ms']);
const codes = new Set(['OPERATION_FAILED', 'ALREADY_RUNNING', 'LEADERSHIP_LOST', 'INVALID_PAYLOAD', 'SCHEMA_INCOMPLETE',
  'EXECUTOR_NOT_FOUND', 'REQUEST_NOT_FOUND', 'RECIPIENT_INACTIVE', 'RECIPIENT_UNSUBSCRIBED',
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'EPERM', 'EACCES', 'ABORTED', 'TIMEOUT']);

export function logLevel(value = 'info') {
  const level = String(value).trim().toLowerCase();
  if (!Object.hasOwn(levels, level)) throw new Error('LOG_LEVEL: допустимы debug, info, warn, error, silent');
  return level;
}

// Only known codes are logged; never error.message, SQL detail, cause or stack.
export function safeCode(error) {
  const code = error?.code ?? error;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599) return `TELEGRAM_${code}`;
  if (typeof code === 'string' && (codes.has(code) || /^TELEGRAM_[1-5]\d{2}$/.test(code) || /^(?:\d{2}[A-Z0-9]{3}|XX[A-Z0-9]{3}|P0[A-Z0-9]{3})$/.test(code))) return code;
  if (error?.name === 'AbortError') return 'ABORTED';
  if (error?.name === 'TimeoutError') return 'TIMEOUT';
  return 'OPERATION_FAILED';
}

function safeFields(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (numericFields.has(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      result[key] = Math.round(value * 100) / 100;
    } else if (tags[key]?.has(value)) result[key] = value;
    else if (key === 'code') result.code = safeCode(value);
  }
  return result;
}

export function createLogger({ level = 'info', stdout = line => process.stdout.write(line), stderr = line => process.stderr.write(line) } = {}) {
  let threshold = levels[logLevel(level)];
  const enabled = level => levels[level] >= threshold && level !== 'silent';
  const write = (level, event, fields) => {
    if (!enabled(level) || !events.has(event)) return;
    const record = { time: new Date().toISOString(), level, event, ...context.getStore(), ...safeFields(fields) };
    (levels[level] >= levels.warn ? stderr : stdout)(JSON.stringify(record) + '\n');
  };
  const result = { setLevel(value) { threshold = levels[logLevel(value)]; }, enabled };
  for (const level of ['debug','info','warn','error']) result[level] = (event, fields) => write(level, event, fields);
  result.profile = async (event, fields, operation) => {
    if (!enabled('debug')) return operation();
    const started = performance.now();
    try {
      const value = await operation();
      write('debug', event, { ...fields, outcome: 'success', duration_ms: performance.now() - started });
      return value;
    } catch (error) {
      write('debug', event, { ...fields, outcome: error?.name === 'AbortError' ? 'cancelled' : 'error',
        code: safeCode(error), duration_ms: performance.now() - started });
      throw error;
    }
  };
  return result;
}

export const logger = createLogger();
export const elapsed = started => performance.now() - started;
export const now = () => performance.now();
export function withTrace(action, operation) {
  return context.run({ trace_id: randomUUID(), action: actions.has(action) ? action : 'unknown' }, operation);
}
export function bindLogContext(operation) {
  const trace = context.getStore();
  return (...args) => context.run(trace, () => operation(...args));
}
export function updateAction(update) {
  if (update.adminInviteHash) return 'register_admin';
  if (update.callback_query) {
    const action = String(update.callback_query.data || '').split(':')[0];
    return actions.has(action) ? action : 'unknown';
  }
  const command = update.message?.text?.match(/^\/(start|help|cancel)(?:@\w+)?(?:\s|$)/)?.[1];
  return command || 'message';
}

export function sqlLabels(query) {
  const sql = typeof query === 'string' ? query : query?.text;
  if (typeof sql !== 'string') return { operation: 'other', table: 'other' };
  const operation = sql.trim().split(/\s/, 1)[0].toLowerCase();
  const match = sql.match(/\b(?:FROM|INTO|UPDATE)\s+(?:[a-z_][a-z_0-9]*\.)?([a-z_][a-z_0-9]*)/i);
  const table = match?.[1]?.toLowerCase();
  return { operation: tags.operation.has(operation) ? operation : 'other', table: tags.table.has(table) ? table : 'other' };
}
