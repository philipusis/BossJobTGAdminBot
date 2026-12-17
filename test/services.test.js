import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { testDatabase } from './local-db.js';
import { transaction } from '../src/db.js';
import { card, hashToken, saveExecutor } from '../src/domain.js';
import { saveService, serviceCard, deleteService } from '../src/services.js';
import { Handlers } from '../src/handlers.js';
import { persistBatch, claimUpdate, processUpdate } from '../src/queues.js';

test('service catalog and executor navigation — isolated Windows PostgreSQL', { timeout: 60000 }, async t => {
  const fixture = await testDatabase();
  const { pool } = fixture;
  t.after(() => fixture.close());
  const adminUser = '810001', otherAdmin = '810002';
  await pool.query("INSERT INTO admins(telegram_user_id,name) VALUES($1,'Первый'),($2,'Второй')", [adminUser, otherAdmin]);
  const initial = title => ({ title, description: '', sort_order: 0, active: true });
  const create = title => transaction(pool, db => saveService(db, adminUser, initial(title)));
  let nextUser = 820000, nextBot = 730000;
  const executor = async active => (await pool.query("INSERT INTO executors(telegram_user_id,name,active) VALUES($1,'Исполнитель',$2) RETURNING *", [++nextUser, active])).rows[0];
  function dialog() {
    const botId = String(++nextBot), calls = [];
    let update = 0, h;
    const reset = () => { h = new Handlers({ botId, settings: { executorUsername: 'example_executor_bot' },
      api: { call: async (method, params) => { calls.push({ method, params }); return { message_id: 1 }; } } }); };
    reset();
    return { calls, reset, draft: () => [...h.drafts.values()][0],
      async send(data, text, type = 'private') {
        const from = { id: Number(adminUser) }, chat = { id: Number(adminUser), type };
        const payload = data ? { callback_query: { id: 'fake', from, message: { chat }, data } }
          : { message: { from, chat, text } };
        const id = ++update;
        await persistBatch(pool, botId, [{ update_id: id, ...payload }]);
        const row = await claimUpdate(pool, botId, 120);
        await processUpdate(pool, row, (db, r) => h.handle(db, r));
        return (await pool.query('SELECT payload FROM notifications WHERE event_key=$1', [`${botId}:${adminUser}:update:${id}`])).rows[0]?.payload;
      }
    };
  }

  await t.test('main menu, executor submenu and unified list include inactive accounts; legacy buttons', async () => {
    const active = await executor(true), inactive = await executor(false), d = dialog();
    const menu = await d.send(null, '/start');
    assert.deepEqual(menu.reply_markup.inline_keyboard.flat().map(b => b.text), ['Исполнители', 'Виды работ', '🔔 Подписаться на новые запросы', '🔔 Подписаться на регистрации исполнителей']);
    const submenu = await d.send('executors');
    assert.deepEqual(submenu.reply_markup.inline_keyboard.flat().map(b => b.text), ['Список исполнителей', 'Добавить исполнителя вручную', '➕ Сгенерировать ссылку-приглашение', 'Меню']);
    for (const data of ['list:all:0', 'list:active:0', 'list:inactive:0']) {
      const list = await d.send(data), buttons = list.reply_markup.inline_keyboard.flat();
      assert.ok(buttons.some(b => b.callback_data === `executor:${active.id}`));
      assert.ok(buttons.some(b => b.callback_data === `executor:${inactive.id}`));
      assert.match(list.text, /Список исполнителей/);
    }
    await d.send('invite');
    assert.equal(d.calls.length, 1);
    assert.match(d.calls[0].params.text, /example_executor_bot\?start=executor_/);
    assert.equal(d.calls[0].params.reply_markup.inline_keyboard[0][0].callback_data, 'executors');
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM invitations WHERE kind='executor'")).rows[0].n, 1);
    for (let i=0; i<7; i++) await executor(false);
    assert.ok((await d.send('list:all:0')).reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'list:all:1'));
    assert.ok((await d.send('list:all:1')).reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'list:all:0'));
  });

  await t.test('manual profile opens in edit mode, appears in list and issues a targeted invitation', async () => {
    const d = dialog();
    const view = await d.send('executor_new');
    const { id, nonce } = d.draft();
    assert.match(view.text, /Приглашение не принято/);
    const invite = view.reply_markup.inline_keyboard.flat().find(b => b.text === 'Ссылка-приглашение');
    await d.send(`field:${nonce}:name`);
    await d.send(null, 'Анна');
    await d.send(invite.callback_data);
    const token = d.calls[0].params.text.match(/start=executor_([A-Za-z0-9_-]+)/)[1];
    const invitation = (await pool.query('SELECT executor_id FROM invitations WHERE token_hash=$1', [hashToken(token)])).rows[0];
    assert.equal(invitation.executor_id, id);
    await d.send(`save:${nonce}`);
    const { rows: [{ page }] } = await pool.query('SELECT count(*) / 8 AS page FROM executors WHERE id < $1', [id]);
    const list = await d.send(`list:all:${page}`);
    assert.ok(list.reply_markup.inline_keyboard.flat().some(b => b.callback_data === `executor:${id}` && /Анна.*не принято/.test(b.text)));
    await pool.query('UPDATE executors SET telegram_user_id=$2 WHERE id=$1', [id, ++nextUser]);
    assert.match((await d.send(`executor:${id}`)).text, /Приглашение принято/);
    assert.match((await d.send(invite.callback_data)).text, /уже принял/);
  });

  await t.test('delete a prepared executor after confirmation, invalidate its link and preserve the catalog', async () => {
    const d = dialog(), service = await create('Вид работ для удаляемого исполнителя');
    await d.send('executor_new');
    const { id } = d.draft();
    await d.send(`executor_invite:${id}`);
    await pool.query('INSERT INTO executor_services VALUES ($1,$2)', [id, service.id]);
    const view = await d.send(`executor:${id}`);
    const remove = view.reply_markup.inline_keyboard.flat().find(b => b.text === 'Удалить исполнителя').callback_data;
    const prompt = await d.send(remove);
    const [confirm, cancel] = prompt.reply_markup.inline_keyboard[0];
    await d.send(cancel.callback_data);
    assert.match((await d.send(confirm.callback_data)).text, /устарело/);
    assert.equal((await card(pool, id)).id, id);
    await d.send(remove);
    const confirmed = await d.send(`executor_confirm:${d.draft().nonce}`);
    assert.match(confirmed.text, /удалён из базы/);
    await assert.rejects(card(pool, id), /не найден/);
    assert.equal((await pool.query('SELECT FROM invitations WHERE executor_id=$1', [id])).rowCount, 0);
    assert.equal((await serviceCard(pool, service.id)).id, service.id);
  });

  await t.test('assignment after deletion preview blocks confirmation and hides the delete button', async () => {
    const e = await executor(true), d = dialog(), service = await create('Назначенная заявка');
    await d.send(`executor_delete:${e.id}`);
    await pool.query(`INSERT INTO requests(submission_key,service_id,client_telegram_user_id,client_name,client_phone,executor_id)
      VALUES($1,$2,999,'Клиент','123',$3)`, [randomUUID(), service.id, e.id]);
    assert.match((await d.send(`executor_confirm:${d.draft().nonce}`)).text, /есть назначенные заявки/);
    const view = await d.send(`executor:${e.id}`);
    assert.ok(!view.reply_markup.inline_keyboard.flat().some(b => b.text === 'Удалить исполнителя'));
    assert.equal((await card(pool, e.id)).hasRequests, true);
  });

  await t.test('work selection saves immediately, hides save/cancel/disable and leaves profile editing separate', async () => {
    const first = await create('Первый вид работ'), second = await create('Второй вид работ');
    const e = await executor(false), d = dialog();
    const keys = view => view.reply_markup.inline_keyboard.flat();
    const view = await d.send(`executor:${e.id}`);
    assert.ok(keys(view).some(b => b.callback_data === `profile:${e.id}`));
    assert.ok(keys(view).some(b => b.callback_data === `enable:${e.id}`));
    assert.match((await d.send(`enable:${e.id}`)).text, /доступный вид работ/);
    assert.equal((await card(pool, e.id)).active, false);

    const work = await d.send(`edit:${e.id}`);
    assert.ok(!keys(work).some(b => ['Имя','Телефон','Почта'].includes(b.text)));
    assert.ok(!keys(work).some(b => /Сохранить|Отмена|Отключить исполнителя/.test(b.text)));
    assert.ok(keys(work).some(b => b.callback_data === `executor:${e.id}`));
    let nonce = d.draft().nonce;
    assert.match((await d.send(`field:${nonce}:name`)).text, /Редактировать карточку/);
    await d.send(`toggle:${nonce}:${first.id}:0`);
    assert.deepEqual((await card(pool, e.id)).services.map(s => s.id), [first.id]);
    assert.match((await d.send(`save:${nonce}`)).text, /сохраняются сразу/);
    assert.match((await d.send(`cancel:${nonce}`)).text, /сохраняются сразу/);
    d.draft().name = 'Не должно заменить имя';
    await d.send(`admit:${nonce}`);
    let saved = await card(pool, e.id);
    assert.equal(saved.active, true); assert.equal(saved.name, e.name);
    assert.deepEqual(saved.services.map(s => s.id), [first.id]); assert.equal(d.draft(), undefined);

    const activeWork = await d.send(`edit:${e.id}`); nonce = d.draft().nonce;
    assert.ok(!keys(activeWork).some(b => /Сохранить|Отмена|Отключить исполнителя/.test(b.text)));
    await d.send(`toggle:${nonce}:${second.id}:0`);
    assert.deepEqual((await card(pool, e.id)).services.map(s => s.id), [first.id, second.id]);
    await d.send(`toggle:${nonce}:${second.id}:0`);
    assert.deepEqual((await card(pool, e.id)).services.map(s => s.id), [first.id]);
    assert.match((await d.send(`toggle:${nonce}:${first.id}:0`)).text, /активную услугу/);
    assert.deepEqual((await card(pool, e.id)).services.map(s => s.id), [first.id]);
    assert.deepEqual(d.draft().serviceIds, [first.id]);
    const updatedCard = await d.send(`executor:${e.id}`);
    assert.ok(keys(updatedCard).some(b => b.callback_data === `disable:${e.id}`));
    await d.send(`disable:${e.id}`);
    saved = await card(pool, e.id); assert.equal(saved.active, false);
    assert.deepEqual(saved.services.map(s => s.id), [first.id]);
    assert.match((await d.send(`save:${nonce}`)).text, /Черновик/);

    const profile = await d.send(`profile:${e.id}`); nonce = d.draft().nonce;
    assert.ok(keys(profile).some(b => b.text === 'Телефон'));
    assert.ok(!keys(profile).some(b => b.callback_data.startsWith('toggle:')));
    assert.match((await d.send(`toggle:${nonce}:${second.id}:0`)).text, /Выбрать виды работ/);
    await d.send(`field:${nonce}:phone`); await d.send(null, '+79991234567');
    await d.send(`enable:${e.id}`);
    saved = await card(pool, e.id); assert.equal(saved.active, true); assert.equal(saved.phone, null);
    assert.deepEqual(saved.services.map(s => s.id), [first.id]);
    await d.send(`enable:${e.id}`); assert.equal((await card(pool,e.id)).version, saved.version);

    await d.send(`profile:${e.id}`); nonce = d.draft().nonce;
    await d.send(`field:${nonce}:name`); await d.send(null, 'Новое имя');
    d.draft().serviceIds = [second.id];
    await d.send(`save:${nonce}`);
    saved = await card(pool,e.id); assert.equal(saved.name, 'Новое имя');
    assert.deepEqual(saved.services.map(s => s.id), [first.id]);
  });

  await t.test('create, validation, preview, cancel, edit and delete confirmation through inbox', async () => {
    const d = dialog();
    await d.send('work_new');
    const cancelledNonce = d.draft().nonce;
    assert.match((await d.send(null, ' ')).text, /Название/);
    await d.send(null, 'Отменённая работа');
    await d.send(`work_cancel:${cancelledNonce}`);
    assert.equal((await pool.query("SELECT FROM services WHERE title='Отменённая работа'")).rowCount, 0);
    assert.match((await d.send(`work_save:${cancelledNonce}`)).text, /Черновик/);

    await d.send('work_new'); await d.send(null, 'Сборка мебели');
    const nonce = d.draft().nonce;
    await d.send(`work_field:${nonce}:description`); await d.send(null, 'Шкафы и столы');
    await d.send(`work_field:${nonce}:sort_order`);
    assert.match((await d.send(null, '1.5')).text, /целое число/);
    await d.send(null, '-10');
    assert.equal((await pool.query("SELECT FROM services WHERE title='Сборка мебели'")).rowCount, 0);
    assert.match((await d.send(`work_save:${nonce}`)).text, /Шкафы и столы/);
    const service = (await pool.query("SELECT * FROM services WHERE title='Сборка мебели'")).rows[0];
    assert.equal(service.sort_order, -10);
    assert.match((await d.send(`work_save:${nonce}`)).text, /Черновик/);

    await d.send(`work_edit:${service.id}`); let editNonce = d.draft().nonce;
    await d.send(`work_field:${editNonce}:title`); await d.send(null, 'Новое название');
    await d.send(`work_cancel:${editNonce}`);
    assert.equal((await serviceCard(pool, service.id)).title, service.title);
    await d.send(`work_edit:${service.id}`); editNonce = d.draft().nonce;
    await d.send(`work_field:${editNonce}:description`); await d.send(null, '-');
    await d.send(`work_active:${editNonce}`); await d.send(`work_save:${editNonce}`);
    assert.equal((await serviceCard(pool, service.id)).active, false);
    assert.equal((await serviceCard(pool, service.id)).description, '');
    await d.send(`work_edit:${service.id}`); editNonce = d.draft().nonce;
    await d.send(`work_active:${editNonce}`); await d.send(`work_save:${editNonce}`);
    assert.equal((await serviceCard(pool, service.id)).active, true);

    await d.send(`work_delete:${service.id}`); let deleteNonce = d.draft().nonce;
    await d.send(`work_cancel:${deleteNonce}`); assert.ok(await serviceCard(pool, service.id));
    await d.send(`work_delete:${service.id}`); deleteNonce = d.draft().nonce;
    assert.match((await d.send(`work_confirm:${deleteNonce}`)).text, /Вид работ удалён/);
    await assert.rejects(serviceCard(pool, service.id), /не найден/);
    assert.match((await d.send(`work_confirm:${deleteNonce}`)).text, /Черновик/);
  });

  await t.test('new catalog entry is assignable; linked deletion archives, retaining assignments and requests', async () => {
    const service = await create('Назначаемая работа'), e = await executor(false);
    const snapshot = await card(pool, e.id);
    await transaction(pool, db => saveExecutor(db, adminUser, { ...snapshot, serviceIds: [service.id] }, 'admit'));
    await pool.query(`INSERT INTO requests(submission_key,service_id,client_telegram_user_id,client_name,client_phone,executor_id)
      VALUES($1,$2,999,'Клиент','123',$3)`, [randomUUID(), service.id, e.id]);
    const d = dialog();
    assert.match((await d.send(`work_delete:${service.id}`)).text, /перенесён в архив/);
    const nonce = d.draft().nonce;
    assert.match((await d.send(`work_confirm:${nonce}`)).text, /Связи с исполнителями и заявки сохранены/);
    assert.equal((await serviceCard(pool, service.id)).active, false);
    assert.equal((await pool.query('SELECT FROM executor_services WHERE service_id=$1', [service.id])).rowCount, 1);
    assert.equal((await pool.query('SELECT FROM requests WHERE service_id=$1 AND executor_id=$2', [service.id, e.id])).rowCount, 1);
    assert.equal((await card(pool, e.id)).active, true);
    const other = await executor(false), otherCard = await card(pool, other.id);
    await assert.rejects(transaction(pool, db => saveExecutor(db, adminUser, { ...otherCard, serviceIds: [service.id] }, 'admit')), /недоступна/);
    await d.send(`edit:${other.id}`);
    assert.ok(!(await d.send(`edit:${other.id}`)).reply_markup.inline_keyboard.flat().some(b => b.callback_data?.includes(`:${service.id}:`)));
  });

  await t.test('a newly added reference after delete preview prevents physical removal; request-only reference also archives', async () => {
    const service = await create('Связь после предпросмотра'), e = await executor(false);
    const preview = await serviceCard(pool, service.id);
    assert.equal(preview.inUse, false);
    await pool.query('INSERT INTO executor_services VALUES($1,$2)', [e.id, service.id]);
    assert.equal((await transaction(pool, db => deleteService(db, adminUser, preview))).archived, true);
    const requestOnly = await create('Только история');
    await pool.query(`INSERT INTO requests(submission_key,service_id,client_telegram_user_id,client_name,client_phone)
      VALUES($1,$2,999,'Клиент','123')`, [randomUUID(), requestOnly.id]);
    assert.equal((await transaction(pool, db => deleteService(db, adminUser, requestOnly))).archived, true);
  });

  await t.test('concurrent editing and stale deletion reject lost updates; save rolls back on transaction failure', async () => {
    const service = await create('Конкурентное редактирование');
    const results = await Promise.allSettled([
      transaction(pool, db => saveService(db, adminUser, { ...service, title: 'Первое изменение' })),
      transaction(pool, db => saveService(db, otherAdmin, { ...service, title: 'Второе изменение' }))
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(results.find(r => r.status === 'rejected').reason.message, /изменён другим администратором/);
    await assert.rejects(transaction(pool, db => deleteService(db, adminUser, service)), /изменён другим администратором/);
    await assert.rejects(transaction(pool, async db => { await saveService(db, adminUser, initial('Откат')); throw new Error('test rollback'); }));
    assert.equal((await pool.query("SELECT FROM services WHERE title='Откат'")).rowCount, 0);
  });

  await t.test('catalog pagination, read, revoked rights, expired/restarted/cross-scenario buttons and private chat', async () => {
    const d = dialog();
    for (let i=0; i<10; i++) await create('Страница '+i);
    const list = await d.send('work_list:0');
    assert.ok(list.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'work_list:1'));
    assert.ok((await d.send('work_list:1')).reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'work_list:0'));
    assert.match((await d.send('work_list:999999')).text, /нет/);
    const service = await create('Права доступа');
    assert.match((await d.send(`work_card:${service.id}`)).text, /Права доступа/);
    assert.equal(await d.send('work_new', undefined, 'group'), undefined);
    await d.send(`work_edit:${service.id}`); let nonce = d.draft().nonce;
    assert.match((await d.send(`save:${nonce}`)).text, /Черновик/);
    d.draft().expires = 0;
    assert.match((await d.send(`work_save:${nonce}`)).text, /Черновик/);
    await d.send(`work_edit:${service.id}`); nonce = d.draft().nonce; d.reset();
    assert.match((await d.send(`work_save:${nonce}`)).text, /перезапуска/);
    await d.send(`work_delete:${service.id}`); nonce = d.draft().nonce;
    await pool.query('UPDATE admins SET active=false WHERE telegram_user_id=$1', [adminUser]);
    for (const action of [`work_confirm:${nonce}`, 'work_new', 'work_list:0', 'list:all:0', 'enable:1', 'disable:1']) {
      assert.match((await d.send(action)).text, /Доступ закрыт/);
    }
    await assert.rejects(transaction(pool, db => saveService(db, adminUser, initial('Нет прав'))), /Доступ закрыт/);
    await assert.rejects(transaction(pool, db => deleteService(db, adminUser, service)), /Доступ закрыт/);
    assert.ok(await serviceCard(pool, service.id));
    await pool.query('UPDATE admins SET active=true WHERE telegram_user_id=$1', [adminUser]);
  });
});
