import { randomBytes } from 'node:crypto';
import { card, deleteExecutor, issueExecutorInvitation, issueInvitation, registerAdmin, requireAdmin, saveExecutor, setExecutorAccess, UserError } from './domain.js';
import { enqueue } from './queues.js';
import { errorCode } from './telegram.js';
import { logger } from './logger.js';
import { serviceCard, saveService, deleteService, serviceValue } from './services.js';
import { serviceView, serviceDraftView, servicePrompt, serviceDeleteView, serviceList } from './service-views.js';

const button = (text, callback_data) => ({ text, callback_data });
const keyboard = rows => ({ inline_keyboard: rows });
const idPattern = /^[1-9]\d{0,18}$/;
const textLimit = text => String(text).slice(0,3500);
export const menu = (admin = {}) => ({ text: 'Главное меню', reply_markup: keyboard([
  [button('Исполнители', 'executors')],
  [button('Виды работ', 'work_list:0')],
  [button(admin.notify_new_requests ? '🔕 Отписаться от новых запросов' : '🔔 Подписаться на новые запросы',
    `request_notifications:${admin.notify_new_requests ? 'off' : 'on'}`)],
  [button(admin.notify_executor_registrations ? '🔕 Отписаться от регистраций исполнителей' : '🔔 Подписаться на регистрации исполнителей',
    `executor_notifications:${admin.notify_executor_registrations ? 'off' : 'on'}`)]
]) });
export const executorsMenu = () => ({ text: 'Исполнители', reply_markup: keyboard([
  [button('Список исполнителей', 'list:all:0')],
  [button('Добавить исполнителя вручную', 'executor_new')],
  [button('➕ Сгенерировать ссылку-приглашение', 'invite')],
  [button('Меню', 'menu')]
]) });
const invitationStatus = accepted => accepted ? 'Приглашение принято' : 'Приглашение не принято';
const invitationButtons = (id, accepted) => accepted ? [] : [[button('Ссылка-приглашение', `executor_invite:${id}`)]];
export function cardView(executor) {
  return { text: textLimit(`Исполнитель: ${executor.name}\n${invitationStatus(executor.telegram_user_id)}\nТелефон: ${executor.phone || 'Не указано'}\nПочта: ${executor.email || 'Не указано'}\nВиды работ: ${executor.services.map(s => s.title + (s.active ? '' : ' (недоступна)')).join(', ') || 'Не указано'}\nСтатус: ${executor.active ? '🟢 Активен' : '🔴 Неактивен'}`),
    reply_markup: keyboard([
      ...invitationButtons(executor.id, executor.telegram_user_id),
      [button('✏️ Редактировать карточку', `profile:${executor.id}`), button('Выбрать виды работ', `edit:${executor.id}`)],
      [button(executor.active ? 'Отключить исполнителя' : 'Допустить к работе', `${executor.active ? 'disable' : 'enable'}:${executor.id}`)],
      ...(executor.hasRequests ? [] : [[button('Удалить исполнителя', `executor_delete:${executor.id}`)]]),
      [button('К списку исполнителей', 'list:all:0'), button('Меню', 'menu')]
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
        await reply(admin.active ? { ...menu(admin), text: 'Вы зарегистрированы.\nГлавное меню' } : { text: 'Доступ отозван. Обратитесь к владельцу бота.' }, admin.active);
      } else {
        const data = callback?.data || '';
        const [action, arg, value, pageArg] = data.split(':');
        // Take UPDATE immediately for subscription changes; upgrading two SHARE
        // locks concurrently would deadlock. The target is always the sender.
        const admin = await requireAdmin(db, user.id, { forUpdate: ['request_notifications', 'executor_notifications'].includes(action) });
        if (!callback && /^\/(start|help|cancel)(?:@\w+)?(?:\s|$)/.test(message.text || '')) {
          draft = undefined; await reply(menu(admin));
        } else if (callback && action === 'menu') {
          draft = undefined; await reply(menu(admin));
        } else if (callback && ['request_notifications', 'executor_notifications'].includes(action)) {
          if (!['on', 'off'].includes(arg) || value !== undefined) throw new UserError('Кнопка устарела. Откройте меню /start.');
          const enabled = arg === 'on';
          const field = action === 'request_notifications' ? 'notify_new_requests' : 'notify_executor_registrations';
          const topic = action === 'request_notifications' ? 'новые запросы' : 'регистрации исполнителей';
          await db.query(`UPDATE admins SET ${field}=$2 WHERE id=$1`, [admin.id, enabled]);
          draft = undefined;
          await reply({ ...menu({ ...admin, [field]: enabled }),
            text: enabled ? `Вы подписаны на ${topic}.` : `Вы отписаны от ${action === 'request_notifications' ? 'новых запросов' : 'регистраций исполнителей'}.` });
        } else if (callback && action === 'executors') {
          draft = undefined; await reply(executorsMenu());
        } else if (callback && (action === 'invite' || action === 'executor_invite' && idPattern.test(arg) && BigInt(arg) <= 9223372036854775807n)) {
          const personal = action === 'executor_invite';
          if (!personal) draft = undefined;
          const { token, name } = personal ? await issueExecutorInvitation(db, arg, admin.id)
            : { token: await issueInvitation(db, 'executor', admin.id) };
          ephemeral = { chat_id: message.chat.id, text: `Ссылка для исполнителя${personal ? ' «' + name + '»' : ''}:\nhttps://t.me/${this.settings.executorUsername}?start=executor_${token}`,
            reply_markup: keyboard([[personal ? button('К карточке исполнителя', `executor:${arg}`) : button('К исполнителям', 'executors')]]) };
        } else if (callback && action === 'list') {
          // Old filtered buttons now open the same unified list.
          if (!['all', 'active', 'inactive'].includes(arg) || !/^\d{1,6}$/.test(value)) throw new UserError('Кнопка устарела. Откройте меню /start.');
          const page = Number(value);
          const { rows } = await db.query('SELECT id,name,active,telegram_user_id FROM executors ORDER BY id LIMIT 9 OFFSET $1', [page * 8]);
          const keys = rows.slice(0,8).map(e => [button(`${e.name.slice(0,43)} ${!e.telegram_user_id ? '[Приглашение не принято]' : e.active ? '[🟢 Активен]' : '[🔴 Неактивен]'}`, `executor:${e.id}`)]);
          const navigation = [];
          if (page) navigation.push(button('← Назад', `list:all:${page-1}`));
          if (rows.length > 8) navigation.push(button('Далее →', `list:all:${page+1}`));
          if (navigation.length) keys.push(navigation);
          keys.push([button('К исполнителям', 'executors'), button('Меню', 'menu')]);
          draft = undefined;
          await reply({ text: `Список исполнителей · страница ${page+1}${rows.length ? '' : '\nИсполнителей нет.'}`, reply_markup: keyboard(keys) });
        } else if (callback && action === 'work_list' && /^\d{1,6}$/.test(arg)) {
          draft = undefined; await reply(await serviceList(db, Number(arg)));
        } else if (callback && action === 'work_new') {
          draft = { scenario: 'service', mode: 'edit', title: '', description: '', sort_order: 0, active: true,
            field: 'title', nonce: randomBytes(6).toString('hex'), expires: Date.now()+30*60*1000 };
          await reply(servicePrompt(draft));
        } else if (callback && ['work_card','work_edit','work_delete'].includes(action) && idPattern.test(arg) && BigInt(arg) <= 9223372036854775807n) {
          const service = await serviceCard(db, arg);
          if (action === 'work_card') { draft = undefined; await reply(serviceView(service)); }
          else {
            draft = { ...service, scenario: 'service', mode: action === 'work_delete' ? 'delete' : 'edit',
              nonce: randomBytes(6).toString('hex'), expires: Date.now()+30*60*1000 };
            await reply(draft.mode === 'delete' ? serviceDeleteView(draft) : serviceDraftView(draft));
          }
        } else if (callback && ['work_field','work_active','work_save','work_cancel','work_confirm'].includes(action)) {
          if (draft?.scenario !== 'service' || arg !== draft.nonce) throw new UserError('Черновик устарел или потерян после перезапуска. Откройте «Виды работ» и начните заново.');
          if (action === 'work_cancel') {
            const id = draft.id; draft = undefined;
            await reply(id ? serviceView(await serviceCard(db, id)) : await serviceList(db));
          } else if (action === 'work_confirm' && draft.mode === 'delete') {
            const result = await deleteService(db, user.id, draft);
            draft = undefined;
            await reply(await serviceList(db, 0, result.archived ? 'Вид работ перенесён в архив. Связи с исполнителями и заявки сохранены.' : 'Вид работ удалён.'));
          } else if (draft.mode === 'edit' && action !== 'work_confirm') {
            if (action === 'work_field') {
              if (!['title','description','sort_order'].includes(value)) throw new UserError('Кнопка устарела.');
              draft.field = value; await reply(servicePrompt(draft));
            } else if (action === 'work_active') {
              draft.active = !draft.active; draft.field = undefined; await reply(serviceDraftView(draft));
            } else {
              const service = await saveService(db, user.id, draft);
              draft = undefined; await reply(serviceView(service));
            }
          } else throw new UserError('Кнопка устарела. Откройте вид работ заново.');
        } else if (callback && action === 'executor_confirm') {
          if (draft?.scenario !== 'executor_delete' || arg !== draft.nonce) throw new UserError('Подтверждение устарело. Откройте карточку заново.');
          await deleteExecutor(db, user.id, draft);
          draft = undefined;
          await reply({ text: 'Исполнитель удалён из базы данных.', reply_markup: keyboard([[button('К списку исполнителей', 'list:all:0')]]) });
        } else if (callback && (action === 'executor_new' || ['executor','edit','profile','enable','disable','executor_delete'].includes(action) && idPattern.test(arg) && BigInt(arg) <= 9223372036854775807n)) {
          if (action === 'disable' || action === 'enable') {
            const result = await setExecutorAccess(db, user.id, arg, action === 'enable');
            draft = undefined; await reply(cardView(result));
          } else {
            const id = action === 'executor_new'
              ? (await db.query("INSERT INTO executors (name) VALUES ('Новый исполнитель') RETURNING id")).rows[0].id : arg;
            const executor = await card(db, id);
            if (action === 'executor') { draft = undefined; await reply(cardView(executor)); }
            else if (action === 'executor_delete') {
              if (executor.hasRequests) throw new UserError('Удаление невозможно: у исполнителя есть назначенные заявки.');
              draft = { scenario: 'executor_delete', id, version: executor.version,
                nonce: randomBytes(6).toString('hex'), expires: Date.now()+30*60*1000 };
              await reply({ text: `Удалить исполнителя «${executor.name}» из базы данных? Его персональные ссылки-приглашения перестанут действовать.`,
                reply_markup: keyboard([[button('Да, удалить', `executor_confirm:${draft.nonce}`), button('Отмена', `executor:${id}`)]]) });
            }
            else {
              draft = { scenario: 'executor', section: action === 'edit' ? 'services' : 'profile', accepted: Boolean(executor.telegram_user_id),
                id: executor.id, name: executor.name, phone: executor.phone, email: executor.email,
                version: executor.version, active: executor.active, serviceIds: executor.services.map(s => s.id),
                nonce: randomBytes(6).toString('hex'), expires: Date.now()+30*60*1000 };
              await reply(await this.draftView(db, draft));
            }
          }
        } else if (callback && ['field','toggle','services','save','admit','cancel'].includes(action)) {
          if (!draft || draft.scenario !== 'executor' || arg !== draft.nonce) throw new UserError('Черновик устарел или потерян после перезапуска. Откройте карточку и начните заново.');
          if (draft.section === 'services' && ['save','cancel'].includes(action)) {
            throw new UserError('Виды работ сохраняются сразу при выборе. Для выхода откройте карточку исполнителя.');
          }
          if (action === 'cancel') { const executor = await card(db, draft.id); draft = undefined; await reply(cardView(executor)); }
          else if (action === 'field') {
            if (draft.section !== 'profile') throw new UserError('Контакты редактируются через кнопку «✏️ Редактировать карточку».');
            if (!['name','phone','email'].includes(value)) throw new UserError('Кнопка устарела.');
            draft.field = value;
            await reply({ text: `Введите ${ { name: 'имя', phone: 'телефон', email: 'почту' }[value] }.${value === 'name' ? '' : ' Для удаления отправьте «-».'}`, reply_markup: keyboard([[button('❌ Отмена', `cancel:${draft.nonce}`)]]) });
          } else if (action === 'services' || action === 'toggle') {
            if (draft.section !== 'services') throw new UserError('Виды работ назначаются через кнопку «Выбрать виды работ».');
            const page = Number(action === 'services' ? value : pageArg);
            if (!Number.isInteger(page) || page < 0 || page > 100000) throw new UserError('Кнопка устарела.');
            if (action === 'toggle') {
              if (!idPattern.test(value) || BigInt(value) > 9223372036854775807n) throw new UserError('Кнопка устарела.');
              const { rows: [service] } = await db.query('SELECT active FROM services WHERE id=$1', [value]);
              let serviceIds;
              if (draft.serviceIds.includes(value)) serviceIds = draft.serviceIds.filter(id => id !== value);
              else if (service?.active) serviceIds = [...draft.serviceIds, value];
              else throw new UserError('Услуга больше недоступна.');
              // Install the new selection in memory only after successful SQL
              // validation and the inbox transaction commit. Rejected changes
              // must not leak into the next selection attempt.
              const saved = await saveExecutor(db, user.id, { ...draft, serviceIds });
              draft = { ...draft, version: saved.version, active: saved.active,
                name: saved.name, serviceIds: saved.services.map(s => s.id) };
            }
            draft.field = undefined;
            await reply(await this.draftView(db, draft, page));
          } else {
            if (action === 'admit' && draft.section !== 'services') throw new UserError('Допуск выполняется в карточке исполнителя или при выборе видов работ.');
            const result = action === 'admit'
              ? await setExecutorAccess(db, user.id, draft.id, true)
              : await saveExecutor(db, user.id, draft, action);
            draft = undefined; await reply(cardView(result));
          }
        } else if (!callback && draft?.scenario === 'service' && draft.field) {
          draft[draft.field] = serviceValue(draft.field, message.text);
          draft.field = undefined;
          await reply(serviceDraftView(draft));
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
      await reply({ text: error.message, reply_markup: keyboard([[button('Исполнители', 'executors'), button('Виды работ', 'work_list:0')]]) }, false);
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
    if (draft.section === 'profile') {
      return { text: textLimit(`Редактирование карточки: ${draft.name}\n${invitationStatus(draft.accepted)}\nТелефон: ${draft.phone || 'Не указано'}\nПочта: ${draft.email || 'Не указано'}`),
        reply_markup: keyboard([
          ...invitationButtons(draft.id, draft.accepted),
          [button('Имя', `field:${draft.nonce}:name`), button('Телефон', `field:${draft.nonce}:phone`), button('Почта', `field:${draft.nonce}:email`)],
          [button('💾 Сохранить', `save:${draft.nonce}`), button('❌ Отмена', `cancel:${draft.nonce}`)]
        ]) };
    }
    const { rows } = await db.query(`SELECT * FROM services WHERE active OR id=ANY($1::bigint[])
      ORDER BY sort_order,id LIMIT 9 OFFSET $2`, [draft.serviceIds, page*8]);
    const keys = rows.slice(0,8).map(s => [button(`${draft.serviceIds.includes(s.id) ? '✓ ' : ''}${s.title.slice(0,45)}${s.active ? '' : ' (недоступна)'}`, `toggle:${draft.nonce}:${s.id}:${page}`)]);
    const navigation = [];
    if (page) navigation.push(button('Назад', `services:${draft.nonce}:${page-1}`));
    if (rows.length > 8) navigation.push(button('Далее', `services:${draft.nonce}:${page+1}`));
    if (navigation.length) keys.push(navigation);
    if (!draft.active) keys.push([button('Допустить к работе', `admit:${draft.nonce}`)]);
    keys.push([button('К карточке исполнителя', `executor:${draft.id}`)]);
    return { text: textLimit(`Виды работ исполнителя: ${draft.name}\nВыбор и снятие вида работ сохраняются сразу.`), reply_markup: keyboard(keys) };
  }
}
