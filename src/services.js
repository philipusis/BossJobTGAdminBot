import { hashToken, requireAdmin, UserError } from './domain.js';

export function serviceValue(field, value) {
  if (typeof value !== 'string') throw new UserError('Отправьте значение текстом.');
  const text = value.trim();
  if (field === 'title') {
    if (!text || text.length > 200 || /[\x00-\x1f]/.test(text)) {
      throw new UserError('Название должно содержать от 1 до 200 символов без переносов строк.');
    }
    return text;
  }
  if (field === 'description') {
    if (text.length > 1500 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) {
      throw new UserError('Описание должно содержать не более 1500 символов.');
    }
    return text === '-' ? '' : text;
  }
  if (field === 'sort_order') {
    if (!/^-?\d{1,10}$/.test(text) || Number(text) < -2147483648 || Number(text) > 2147483647) {
      throw new UserError('Порядок — целое число от −2147483648 до 2147483647. Меньшее число показывается раньше.');
    }
    return Number(text);
  }
  throw new UserError('Поле недоступно для редактирования.');
}

// Every caller performs business work in an inbox transaction. Row locks and
// version checks prevent an old confirmation from overwriting another admin.
export async function serviceCard(db, id, lock = false) {
  const { rows: [service] } = await db.query(`SELECT * FROM services WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!service) throw new UserError('Вид работ не найден. Откройте список заново.');
  const { rows: [usage] } = await db.query(`SELECT
    EXISTS(SELECT FROM executor_services WHERE service_id=$1) AS assigned,
    EXISTS(SELECT FROM requests WHERE service_id=$1) AS requested`, [id]);
  return { ...service, inUse: usage.assigned || usage.requested,
    version: hashToken(JSON.stringify([service.title, service.description, service.active, service.sort_order])) };
}

export async function saveService(db, userId, draft) {
  await requireAdmin(db, userId);
  const title = serviceValue('title', draft.title);
  const description = serviceValue('description', draft.description);
  const sortOrder = serviceValue('sort_order', String(draft.sort_order));
  if (typeof draft.active !== 'boolean') throw new UserError('Некорректный статус вида работ.');
  if (draft.id) {
    const current = await serviceCard(db, draft.id, true);
    if (current.version !== draft.version) throw new UserError('Вид работ уже изменён другим администратором. Откройте его заново.');
    await db.query('UPDATE services SET title=$2,description=$3,sort_order=$4,active=$5 WHERE id=$1',
      [current.id, title, description, sortOrder, draft.active]);
    return serviceCard(db, current.id);
  }
  const { rows: [created] } = await db.query(`INSERT INTO services(title,description,sort_order,active)
    VALUES ($1,$2,$3,$4) RETURNING id`, [title, description, sortOrder, draft.active]);
  return serviceCard(db, created.id);
}

export async function deleteService(db, userId, draft) {
  await requireAdmin(db, userId);
  // FOR UPDATE also conflicts with FK checks: no new reference can appear
  // between the usage check and DELETE. Existing references are never removed.
  const current = await serviceCard(db, draft.id, true);
  if (current.version !== draft.version) throw new UserError('Вид работ уже изменён другим администратором. Проверьте его и повторите удаление.');
  if (current.inUse) {
    await db.query('UPDATE services SET active=false WHERE id=$1', [current.id]);
    return { archived: true };
  }
  await db.query('DELETE FROM services WHERE id=$1', [current.id]);
  return { archived: false };
}
