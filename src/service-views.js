const button = (text, callback_data) => ({ text, callback_data });
const keyboard = rows => ({ inline_keyboard: rows });

export function serviceView(service) {
  return { text: `Вид работ: ${service.title.slice(0,200)}\nОписание: ${service.description.slice(0,1500) || 'Не указано'}\nПорядок: ${service.sort_order}\nСтатус: ${service.active ? 'Доступен для назначения' : 'В архиве'}`,
    reply_markup: keyboard([
      [button('✏️ Редактировать', `work_edit:${service.id}`), button('🗑️ Удалить', `work_delete:${service.id}`)],
      [button('К видам работ', 'work_list:0'), button('Меню', 'menu')]
    ]) };
}

export function serviceDraftView(draft) {
  return { text: `${draft.id ? 'Редактирование вида работ' : 'Новый вид работ'}\nНазвание: ${draft.title.slice(0,200) || 'Не указано'}\nОписание: ${draft.description.slice(0,1500) || 'Не указано'}\nПорядок: ${draft.sort_order}\nСтатус: ${draft.active ? 'Доступен для назначения' : 'В архиве'}\nИзменения применятся после сохранения.`,
    reply_markup: keyboard([
      [button('Название', `work_field:${draft.nonce}:title`), button('Описание', `work_field:${draft.nonce}:description`)],
      [button('Порядок', `work_field:${draft.nonce}:sort_order`), button(draft.active ? 'В архив' : 'Восстановить', `work_active:${draft.nonce}`)],
      [button('💾 Сохранить', `work_save:${draft.nonce}`), button('❌ Отмена', `work_cancel:${draft.nonce}`)]
    ]) };
}

export function servicePrompt(draft) {
  const prompts = { title: 'Введите название вида работ (до 200 символов).',
    description: 'Введите описание (до 1500 символов). Для удаления описания отправьте «-».',
    sort_order: 'Введите целое число для порядка отображения. Меньшее число показывается раньше.' };
  return { text: prompts[draft.field], reply_markup: keyboard([[button('❌ Отмена', `work_cancel:${draft.nonce}`)]]) };
}

export function serviceDeleteView(draft) {
  return { text: `Удалить вид работ «${draft.title.slice(0,200)}»?\n${draft.inUse
    ? 'Он связан с исполнителями или заявками, поэтому будет перенесён в архив.'
    : 'Если связей нет, запись будет удалена. Если до подтверждения появятся связи, вид работ будет перенесён в архив.'}\nАрхивные виды работ недоступны для новых назначений. Существующие связи и заявки сохраняются.`,
    reply_markup: keyboard([[button('🗑️ Подтвердить удаление', `work_confirm:${draft.nonce}`), button('❌ Отмена', `work_cancel:${draft.nonce}`)]]) };
}

export async function serviceList(db, page = 0, notice = '') {
  const { rows } = await db.query('SELECT id,title,active FROM services ORDER BY sort_order,id LIMIT 9 OFFSET $1', [page * 8]);
  const keys = rows.slice(0,8).map(s => [button(`${s.active ? '' : '[Архив] '}${s.title}`.slice(0,60), `work_card:${s.id}`)]);
  const navigation = [];
  if (page) navigation.push(button('← Назад', `work_list:${page-1}`));
  if (rows.length > 8) navigation.push(button('Далее →', `work_list:${page+1}`));
  if (navigation.length) keys.push(navigation);
  keys.push([button('➕ Добавить вид работ', 'work_new')]);
  keys.push([button('Меню', 'menu')]);
  return { text: `${notice ? notice+'\n' : ''}Виды работ · страница ${page+1}${rows.length ? '' : '\nВидов работ на этой странице нет.'}`, reply_markup: keyboard(keys) };
}
