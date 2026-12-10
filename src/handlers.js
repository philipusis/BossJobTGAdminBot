import { randomBytes } from 'node:crypto';
import { card, issueInvitation, registerAdmin, requireAdmin, saveExecutor, UserError } from './domain.js';
import { enqueue } from './queues.js';
import { errorCode } from './telegram.js';
import { logger } from './logger.js';

const button = (text, callback_data) => ({ text, callback_data });
const keyboard = rows => ({ inline_keyboard: rows });
const idPattern = /^[1-9]\d{0,18}$/;
const textLimit = text => String(text).slice(0,3500);
export const menu = () => ({ text: 'Управление исполнителями', reply_markup: keyboard([
  [button('Сгенерировать ссылку для исполнителя', 'invite')],
  [button('Активные исполнители', 'list:active:0'), button('Неактивные исполнители', 'list:inactive:0')]
]) });
export function cardView(executor) {
  return { text: textLimit(`Исполнитель: ${executor.name}\nТелефон: ${executor.phone || 'Не указано'}\nПочта: ${executor.email || 'Не указано'}\nВиды работ: ${executor.services.map(s => s.title + (s.active ? '' : ' (недоступна)')).join(', ') || 'Не указано'}\nСтатус: ${executor.active ? 'Активен' : 'Неактивен'}`),
    reply_markup: keyboard([
      [button('Редактировать', `edit:${executor.id}`), button('Выбрать виды работ', `edit:${executor.id}`)],
      [button(executor.active ? 'Отключить исполнителя' : 'Допустить к работе', `${executor.active ? 'disable' : 'edit'}:${executor.id}`)],
      [button('Меню', 'menu')]
    ]) };
}

// Drafts are scoped by bot/chat/user, carry executor ID and an unguessable revision.
// A draft is installed only after the update's DB transaction commits.
export class Handlers {
  constructor({ botId, settings, api }) {
    Object.assign(this, { botId, settings, api }); this.drafts = new Map();
  }
  async handle(db, row) {
    const update = row.payload, callback = update.callback_query;
    const message = callback?.message || update.message;
    const user = callback?.from || message?.from;
    if (!user || !message || message.chat.type !== 'private' || String(message.chat.id) !== String(user.id)) return;
    const scope = `${this.botId}:${message.chat.id}:${user.id}`;
    for (const [key, draft] of this.drafts) if (draft.expires < Date.now()) this.drafts.delete(key);
    let draft = structuredClone(this.drafts.get(scope));
    let ephemeral;
    const reply = async (view, protectedReply = true) => enqueue(db, { botId: this.botId, recipient: message.chat.id,
      key: `update:${row.update_id}`, payload: { v: 1, type: 'reply', protected: protectedReply, ...view } });
    try {
      // Registration is the only scenario that is available without an active admin.
      if (!callback && update.adminInviteHash) {
        const admin = await registerAdmin(db, update.adminInviteHash, user);
        await reply(admin.active ? { ...menu(), text: 'Вы зарегистрированы.\nУправление исполнителями' } : { text: 'Доступ отозван. Обратитесь к владельцу бота.' }, admin.active);
      } else {
        const admin = await requireAdmin(db, user.id);
        const data = callback?.data || '';
        const [action, arg, value, pageArg] = data.split(':');
        if (!callback && /^\/(start|help|cancel)(?:@\w+)?(?:\s|$)/.test(message.text || '')) {
          draft = undefined; await reply(menu());
        } else if (callback && action === 'menu') {
          draft = undefined; await reply(menu());
        } else if (callback && action === 'invite') {
          const token = await issueInvitation(db, 'executor', admin.id);
          ephemeral = { chat_id: message.chat.id, text: `Ссылка для исполнителя:\nhttps://t.me/${this.settings.executorUsername}?start=executor_${token}` };
        } else if (callback && action === 'list') {
          if (!['active', 'inactive'].includes(arg) || !/^\d{1,6}$/.test(value)) throw new UserError('Кнопка устарела. Откройте меню /start.');
          const page = Number(value);
          const { rows } = await db.query('SELECT id,name FROM executors WHERE active=$1 ORDER BY id LIMIT 9 OFFSET $2', [arg === 'active', page * 8]);
          const keys = rows.slice(0,8).map(e => [button(e.name.slice(0,60), `executor:${e.id}`)]);
          const navigation = [];
          if (page) navigation.push(button('← Назад', `list:${arg}:${page-1}`));
          if (rows.length > 8) navigation.push(button('Далее →', `list:${arg}:${page+1}`));
          if (navigation.length) keys.push(navigation);
          keys.push([button('Меню', 'menu')]);
          draft = undefined;
          await reply({ text: `${arg === 'active' ? 'Активные' : 'Неактивные'} исполнители · страница ${page+1}${rows.length ? '' : '\nИсполнителей нет.'}`, reply_markup: keyboard(keys) });
        } else if (callback && ['executor','edit','disable'].includes(action) && idPattern.test(arg)) {
          if (action === 'disable') {
            const result = await saveExecutor(db, user.id, { id: arg }, 'disable');
            draft = undefined; await reply(cardView(result));
          } else {
            const executor = await card(db, arg);
            if (action === 'executor') { draft = undefined; await reply(cardView(executor)); }
            else {
              draft = { id: executor.id, name: executor.name, phone: executor.phone, email: executor.email,
                version: executor.version, active: executor.active, serviceIds: executor.services.map(s => s.id),
                nonce: randomBytes(6).toString('hex'), expires: Date.now()+30*60*1000 };
              await reply(await this.draftView(db, draft));
            }
          }
        } else if (callback && ['field','toggle','services','save','admit','cancel'].includes(action)) {
          if (!draft || arg !== draft.nonce) throw new UserError('Черновик устарел или потерян после перезапуска. Откройте карточку и начните заново.');
          if (action === 'cancel') { const executor = await card(db, draft.id); draft = undefined; await reply(cardView(executor)); }
          else if (action === 'field') {
            if (!['name','phone','email'].includes(value)) throw new UserError('Кнопка устарела.');
            draft.field = value;
            await reply({ text: `Введите ${ { name: 'имя', phone: 'телефон', email: 'почту' }[value] }.${value === 'name' ? '' : ' Для удаления отправьте «-».'}`, reply_markup: keyboard([[button('Отмена', `cancel:${draft.nonce}`)]]) });
          } else if (action === 'services' || action === 'toggle') {
            const page = Number(action === 'services' ? value : pageArg);
            if (!Number.isInteger(page) || page < 0 || page > 100000) throw new UserError('Кнопка устарела.');
            if (action === 'toggle') {
              if (!idPattern.test(value)) throw new UserError('Кнопка устарела.');
              const { rows: [service] } = await db.query('SELECT active FROM services WHERE id=$1', [value]);
              if (draft.serviceIds.includes(value)) draft.serviceIds = draft.serviceIds.filter(id => id !== value);
              else if (service?.active) draft.serviceIds.push(value);
              else throw new UserError('Услуга больше недоступна.');
            }
            draft.field = undefined;
            await reply(await this.draftView(db, draft, page));
          } else {
            const result = await saveExecutor(db, user.id, draft, action);
            draft = undefined; await reply(cardView(result));
          }
        } else if (!callback && draft?.field && typeof message.text === 'string') {
          const text = message.text;
          const field = draft.field;
          if (!text.trim() || text.length > (field === 'name' ? 200 : 254)) throw new UserError('Значение пустое или слишком длинное. Повторите ввод.');
          if (field === 'email' && text !== '-' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) throw new UserError('Введите корректную почту или «-».');
          draft[field] = field !== 'name' && text === '-' ? null : text;
          draft.field = undefined;
          await reply(await this.draftView(db, draft));
        } else {
          await reply({ text: 'Действие устарело или не поддерживается. Начните заново: /start.' });
        }
      }
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      logger.debug('action_rejected');
      // UserError is validation only: domain operations validate before any writes.
      await reply({ text: error.message }, false);
    }
    return async () => {
      if (draft) this.drafts.set(scope, draft); else this.drafts.delete(scope);
      if (ephemeral) {
        // Invitation secrets are sent only from memory, never stored in the outbox.
        try { await this.api.call('sendMessage', ephemeral); }
        catch (error) { logger.warn('invitation_delivery_failed_generate_again', { code: errorCode(error) }); }
      }
    };
  }
  async draftView(db, draft, page = 0) {
    const { rows } = await db.query(`SELECT * FROM services WHERE active OR id=ANY($1::bigint[])
      ORDER BY sort_order,id LIMIT 9 OFFSET $2`, [draft.serviceIds, page*8]);
    const keys = rows.slice(0,8).map(s => [button(`${draft.serviceIds.includes(s.id) ? '✓ ' : ''}${s.title.slice(0,45)}${s.active ? '' : ' (недоступна)'}`, `toggle:${draft.nonce}:${s.id}:${page}`)]);
    const navigation = [];
    if (page) navigation.push(button('← Услуги', `services:${draft.nonce}:${page-1}`));
    if (rows.length > 8) navigation.push(button('Услуги →', `services:${draft.nonce}:${page+1}`));
    if (navigation.length) keys.push(navigation);
    keys.push([button('Имя', `field:${draft.nonce}:name`), button('Телефон', `field:${draft.nonce}:phone`), button('Почта', `field:${draft.nonce}:email`)]);
    keys.push([button('Сохранить', `save:${draft.nonce}`), button('Отмена', `cancel:${draft.nonce}`)]);
    if (!draft.active) keys.push([button('Допустить к работе', `admit:${draft.nonce}`)]);
    return { text: textLimit(`Редактирование: ${draft.name}\nТелефон: ${draft.phone || 'Не указано'}\nПочта: ${draft.email || 'Не указано'}\nВыберите виды работ. Изменения сохранятся после подтверждения.`), reply_markup: keyboard(keys) };
  }
}
