import { createHash, randomBytes } from 'node:crypto';

export const hashToken = token => createHash('sha256').update(token).digest('hex');
export const newToken = () => randomBytes(24).toString('base64url');
export class UserError extends Error {}
export async function requireAdmin(db, userId, { forUpdate = false } = {}) {
  const { rows } = await db.query(`SELECT * FROM admins WHERE telegram_user_id=$1 AND active FOR ${forUpdate ? 'UPDATE' : 'SHARE'}`, [userId]);
  if (!rows[0]) throw new UserError('Доступ закрыт. Обратитесь к владельцу бота.');
  return rows[0];
}
export async function registerAdmin(db, hash, user) {
  const { rows: [invite] } = await db.query("SELECT * FROM invitations WHERE token_hash=$1 AND kind='admin' FOR UPDATE", [hash]);
  if (!invite || (invite.used_by_telegram_user_id && invite.used_by_telegram_user_id !== String(user.id))) {
    throw new UserError('Приглашение недействительно или уже использовано другим аккаунтом.');
  }
  await db.query(`INSERT INTO admins (telegram_user_id,name) VALUES ($1,$2)
    ON CONFLICT (telegram_user_id) DO NOTHING`, [user.id, [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Администратор']);
  const { rows: [admin] } = await db.query('SELECT * FROM admins WHERE telegram_user_id=$1 FOR SHARE', [user.id]);
  if (!invite.used_at) await db.query('UPDATE invitations SET used_at=now(),used_by_telegram_user_id=$2 WHERE id=$1', [invite.id, user.id]);
  return admin;
}
export async function issueInvitation(db, kind, adminId = null) {
  const token = newToken();
  await db.query('INSERT INTO invitations (kind,token_hash,created_by_admin_id) VALUES ($1,$2,$3)', [kind, hashToken(token), adminId]);
  return token;
}
export async function issueExecutorInvitation(db, executorId, adminId) {
  const { rows: [executor] } = await db.query('SELECT name,telegram_user_id FROM executors WHERE id=$1 FOR SHARE', [executorId]);
  if (!executor) throw new UserError('Исполнитель не найден.');
  if (executor.telegram_user_id) throw new UserError('Исполнитель уже принял приглашение.');
  const token = newToken();
  await db.query(`INSERT INTO invitations (kind,token_hash,created_by_admin_id,executor_id)
    VALUES ('executor',$1,$2,$3)`, [hashToken(token), adminId, executorId]);
  return { token, name: executor.name };
}
export async function card(db, id, lock = false) {
  const { rows: [executor] } = await db.query(`SELECT * FROM executors WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!executor) throw new UserError('Исполнитель не найден. Откройте список заново.');
  const { rows: services } = await db.query(`SELECT s.* FROM services s JOIN executor_services es ON es.service_id=s.id
    WHERE es.executor_id=$1 ORDER BY s.id`, [id]);
  const { rows: [usage] } = await db.query('SELECT EXISTS(SELECT FROM requests WHERE executor_id=$1) AS assigned', [id]);
  const result = { ...executor, services, hasRequests: usage.assigned };
  result.version = hashToken(JSON.stringify([executor.telegram_user_id, executor.name, executor.phone, executor.email, executor.active, services.map(s => s.id)]));
  return result;
}
export async function deleteExecutor(db, userId, draft) {
  await requireAdmin(db, userId);
  // Lock the parent before reading requests so a concurrent assignment either
  // commits first and is visible, or waits until this transaction finishes.
  const current = await card(db, draft.id, true);
  if (current.hasRequests) throw new UserError('Удаление невозможно: у исполнителя есть назначенные заявки.');
  if (current.version !== draft.version) throw new UserError('Карточка изменилась. Откройте её заново и проверьте данные перед удалением.');
  await db.query('DELETE FROM invitations WHERE executor_id=$1', [current.id]);
  await db.query('DELETE FROM executor_services WHERE executor_id=$1', [current.id]);
  await db.query("DELETE FROM notifications WHERE executor_id=$1 AND status IN ('pending','sending')", [current.id]);
  await db.query('UPDATE notifications SET executor_id=NULL WHERE executor_id=$1', [current.id]);
  await db.query('DELETE FROM executors WHERE id=$1', [current.id]);
}
export async function saveExecutor(db, userId, draft, action = 'save') {
  if (action === 'disable') return setExecutorAccess(db, userId, draft.id, false);
  await requireAdmin(db, userId);
  const current = await card(db, draft.id, true);
  // A second admission must never overwrite the first administrator's services.
  if (action === 'admit' && current.active) return current;
  if (draft.version !== current.version) throw new UserError('Карточка уже изменена другим администратором. Откройте её заново.');
  if (draft.section === 'profile') {
    if (action !== 'save') throw new UserError('Допуск выполняется в карточке исполнителя или при выборе видов работ.');
    if (!draft.name?.trim() || draft.name.length > 200) throw new UserError('Имя должно содержать от 1 до 200 символов.');
    await db.query('UPDATE executors SET name=$2,phone=$3,email=$4 WHERE id=$1', [draft.id, draft.name, draft.phone, draft.email]);
    return card(db, draft.id);
  }
  const ids = [...new Set(draft.serviceIds)].sort((a,b) => BigInt(a) < BigInt(b) ? -1 : 1);
  const { rows: services } = await db.query('SELECT * FROM services WHERE id=ANY($1::bigint[]) ORDER BY id FOR SHARE', [ids]);
  const previous = new Set(current.services.map(s => s.id));
  if (services.length !== ids.length || services.some(s => !s.active && !previous.has(s.id))) {
    throw new UserError('Выбранная услуга больше недоступна. Начните редактирование заново.');
  }
  if ((action === 'admit' || current.active) && !services.some(s => s.active)) throw new UserError('Выберите хотя бы одну активную услугу.');
  if (draft.section === 'services') {
    if (action === 'admit') await db.query('UPDATE executors SET active=true WHERE id=$1', [draft.id]);
  } else {
    if (!draft.name?.trim() || draft.name.length > 200) throw new UserError('Имя должно содержать от 1 до 200 символов.');
    await db.query('UPDATE executors SET name=$2,phone=$3,email=$4,active=$5 WHERE id=$1',
      [draft.id, draft.name, draft.phone, draft.email, action === 'admit' ? true : current.active]);
  }
  await db.query('DELETE FROM executor_services WHERE executor_id=$1', [draft.id]);
  await db.query('INSERT INTO executor_services (executor_id,service_id) SELECT $1,unnest($2::bigint[])', [draft.id, ids]);
  return card(db, draft.id);
}

// Immediate access command: no draft or assignment changes, safe to repeat.
export async function setExecutorAccess(db, userId, id, active) {
  await requireAdmin(db, userId);
  const current = await card(db, id, true);
  if (current.active === active) return current;
  if (active) {
    const { rows } = await db.query('SELECT id,active FROM services WHERE id=ANY($1::bigint[]) ORDER BY id FOR SHARE', [current.services.map(s => s.id)]);
    if (!rows.some(s => s.active)) throw new UserError('Сначала выберите хотя бы один доступный вид работ. Затем нажмите «Допустить к работе».');
  }
  await db.query('UPDATE executors SET active=$2 WHERE id=$1', [id, active]);
  return card(db, id);
}

// Used before persisting Telegram input: invitations never enter the inbox in plaintext.
export function sanitizeUpdate(update) {
  const copy = structuredClone(update);
  delete copy.adminInviteHash;
  const text = copy.message?.text;
  const match = text?.match(/^\/start(?:@[A-Za-z0-9_]+)?\s+admin_([A-Za-z0-9_-]{1,58})\s*$/);
  if (match) {
    copy.adminInviteHash = hashToken(match[1]);
    copy.message.text = '/start admin_[скрыто]';
  }
  // Telegram may include the invitation message again as reply_to_message.
  function scrub(value) {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string') value[key] = item.replace(/((?:\/start(?:@\w+)?\s+|[?&]start=)(?:admin_|executor_))[A-Za-z0-9_-]+/g, '$1[скрыто]');
      else scrub(item);
    }
  }
  scrub(copy);
  return copy;
}
