import { config, ConfigError } from './config.js';
import { transaction } from './db.js';
import { issueInvitation } from './domain.js';

const usernamePattern = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
const normalize = value => String(value || '').trim().replace(/^@/, '').toLowerCase();

export function adminInvitationConfig(env) {
  const token = (env.ADMIN_BOT_TOKEN || env.BOT_TOKEN || '').trim();
  if (!token) throw new ConfigError('Для выпуска приглашения заполните ADMIN_BOT_TOKEN (или BOT_TOKEN).');
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new ConfigError('Некорректный ADMIN_BOT_TOKEN');
  return { ...config(env, { databaseOnly: true }), token, executorUsername: env.EXECUTOR_BOT_USERNAME };
}

export async function resolveAdminBot(api, { expectedUsername, executorUsername } = {}) {
  if (expectedUsername !== undefined && !usernamePattern.test(normalize(expectedUsername))) {
    throw new ConfigError('Не указывайте имя вручную: выполните npm run invite:admin без аргументов.');
  }
  const me = await api.call('getMe');
  if (me?.is_bot !== true || !usernamePattern.test(me.username || '')) {
    throw new ConfigError('Telegram не вернул username бота. Приглашение не создано.');
  }
  if (normalize(me.username) === normalize(executorUsername)) {
    throw new ConfigError('Токен ADMIN_BOT_TOKEN (или BOT_TOKEN) принадлежит EXECUTOR_BOT_USERNAME. Проверьте настройки: админский и исполнительский боты должны быть разными.');
  }
  if (expectedUsername !== undefined && normalize(expectedUsername) !== normalize(me.username)) {
    throw new ConfigError('Указанный username не совпадает с ботом по ADMIN_BOT_TOKEN (или BOT_TOKEN). Приглашение не создано. Выполните npm run invite:admin без аргументов.');
  }
  return me;
}

export async function issueAdminInvitation({ pool, api, expectedUsername, executorUsername }) {
  // Resolve and validate the destination before any database connection or write.
  const me = await resolveAdminBot(api, { expectedUsername, executorUsername });
  const token = await transaction(pool, db => issueInvitation(db, 'admin'));
  return `https://t.me/${me.username}?start=admin_${token}`;
}
