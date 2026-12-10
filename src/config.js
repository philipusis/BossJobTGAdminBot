import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { logLevel } from './logger.js';

export class ConfigError extends Error {}

export function loadLocalEnv(env = process.env, path = new URL('../.env', import.meta.url)) {
  try {
    for (const [key, value] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) {
      if (env[key] === undefined) env[key] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new ConfigError('Не удалось прочитать локальный .env');
  }
  return env;
}

export function config(env = process.env, { databaseOnly = false } = {}) {
  const missing = [];
  const required = (name, value = env[name]) => {
    if (!value?.trim()) missing.push(name);
    return value?.trim();
  };
  const databaseUrl = required('DATABASE_URL');
  const token = databaseOnly ? undefined : required('ADMIN_BOT_TOKEN', env.ADMIN_BOT_TOKEN || env.BOT_TOKEN);
  const recipient = databaseOnly ? undefined : required('ADMIN_NOTIFICATION_TELEGRAM_ID');
  const executorUsername = databaseOnly ? undefined : required('EXECUTOR_BOT_USERNAME');
  if (missing.length) throw new ConfigError(`Заполните обязательные настройки: ${missing.join(', ')}`);
  let url;
  try { url = new URL(databaseUrl); } catch { throw new ConfigError('Некорректный DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new ConfigError('DATABASE_URL должен указывать PostgreSQL');
  // pg connection-string SSL parameters can silently replace the explicit ssl object.
  if ([...url.searchParams.keys()].some(k => k.startsWith('ssl'))) {
    throw new ConfigError('Используйте DATABASE_SSL_MODE и DATABASE_CA_FILE вместо ssl-параметров URL');
  }
  if (!databaseOnly && !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new ConfigError('Некорректный ADMIN_BOT_TOKEN');
  if (!databaseOnly && !/^[1-9]\d{0,15}$/.test(recipient)) throw new ConfigError('ADMIN_NOTIFICATION_TELEGRAM_ID должен быть Telegram ID личного чата');
  if (!databaseOnly && !/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(executorUsername)) throw new ConfigError('EXECUTOR_BOT_USERNAME: укажите username без @');
  const number = (key, fallback, min, max) => {
    const n = Number(env[key] || fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`Некорректная настройка ${key}`);
    return n;
  };
  const sslMode = env.DATABASE_SSL_MODE || 'verify-full';
  if (!['disable', 'verify-full'].includes(sslMode)) throw new ConfigError('DATABASE_SSL_MODE: disable или verify-full');
  let ssl = false;
  if (sslMode === 'verify-full') {
    try { ssl = { rejectUnauthorized: true, ...(env.DATABASE_CA_FILE ? { ca: readFileSync(env.DATABASE_CA_FILE, 'utf8') } : {}) }; }
    catch { throw new ConfigError('Не удалось прочитать DATABASE_CA_FILE'); }
  }
  const pollTimeout = number('POLL_TIMEOUT_SECONDS', 30, 30, 30);
  const httpTimeout = number('TELEGRAM_HTTP_TIMEOUT_MS', 40000, 35000, 60000);
  let level;
  try { level = logLevel(env.LOG_LEVEL || 'info'); }
  catch { throw new ConfigError('LOG_LEVEL: допустимы debug, info, warn, error, silent'); }
  return {
    token, recipient, executorUsername, pollTimeout, httpTimeout, logLevel: level,
    workerInterval: number('WORKER_INTERVAL_MS', 500, 10, 10000),
    leaseSeconds: number('QUEUE_LEASE_SECONDS', 120, 90, 600),
    notificationInterval: number('NOTIFICATION_INTERVAL_MS', 1100, 1000, 10000),
    db: { connectionString: databaseUrl, ssl, max: number('DB_POOL_MAX', 5, 3, 20),
      connectionTimeoutMillis: number('DB_CONNECT_TIMEOUT_MS', 5000, 1000, 30000),
      statement_timeout: number('DB_STATEMENT_TIMEOUT_MS', 10000, 1000, 30000),
      idle_in_transaction_session_timeout: 30000, application_name: 'jobstgbot-admin' }
  };
}
