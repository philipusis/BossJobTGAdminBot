import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { schemaSnapshot, schemaDifferences } from './schema-snapshot.js';
import { testDatabase } from './local-db.js';
import { transaction, acquireLeadership, createPool } from '../src/db.js';
import { hashToken, issueInvitation, registerAdmin, card, saveExecutor, UserError } from '../src/domain.js';
import { persistBatch, enqueue, recover, claimUpdate, processUpdate, failUpdate, claimNotification, failNotification } from '../src/queues.js';
import { notificationMessage, sendNext } from '../src/notifications.js';
import { TelegramError } from '../src/telegram.js';
import { Handlers } from '../src/handlers.js';
import { run } from '../src/app.js';
import { issueAdminInvitation } from '../src/admin-invitation.js';
import { createLogger, withTrace } from '../src/logger.js';
import { ensureSchema, SchemaError } from '../src/schema.js';

const draftOf = e => ({ ...e, serviceIds:e.services.map(s=>s.id) });
test('Windows PostgreSQL integration — isolated schema only', { timeout:90000 }, async t => {
  const fixture = await testDatabase();
  const { pool, schema } = fixture;
  t.after(() => fixture.close());
  let nextUser = 800000;
  const adminUser = String(++nextUser), otherAdminUser = String(++nextUser);
  await pool.query("INSERT INTO admins (telegram_user_id,name,notify_new_requests,notify_executor_registrations) VALUES ($1,'Test admin',true,true),($2,'Other test admin',true,true)", [adminUser,otherAdminUser]);
  const { rows:services } = await pool.query("INSERT INTO services (title,active) VALUES ('Test A',true),('Test B',true),('Test inactive',false) RETURNING *");
  const executor = async () => (await pool.query("INSERT INTO executors (telegram_user_id,name) VALUES ($1,'Test executor') RETURNING *", [++nextUser])).rows[0];
  const settings = { executorUsername:'example_executor_bot', leaseSeconds:120, notificationInterval:1100, workerInterval:10, httpTimeout:40000, pollTimeout:30 };

  await t.test('startup initializes an empty schema before Telegram; restart preserves existing rows', async () => {
    const fresh = await testDatabase({ empty: true });
    try {
      const appPool = createPool({ ...fresh.settings.db, options: fresh.options });
      const controller = new AbortController();
      let ready = false;
      const api = { call: async method => {
        if (method === 'getMe') {
          assert.equal((await fresh.pool.query('SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1', [fresh.schema])).rows[0].n, 8);
          return { id: 700096 };
        }
        return true;
      } };
      await run({ pool: appPool, api, settings, signal: controller.signal,
        onReady: () => { ready = true; controller.abort(); } });
      assert.equal(ready, true);
      await fresh.pool.query("INSERT INTO services(title) VALUES ('Preserved')");
      await fresh.pool.query("INSERT INTO telegram_updates(bot_id,update_id,payload,status) VALUES (700096,1,'{}','processed')");
      assert.equal(await ensureSchema(fresh.pool), false);
      assert.equal((await fresh.pool.query('SELECT title FROM services')).rows[0].title, 'Preserved');
      assert.equal((await fresh.pool.query('SELECT status FROM telegram_updates')).rows[0].status, 'processed');
    } finally { await fresh.close(); }
  });
  await t.test('concurrent empty-schema initialization executes DDL only once', async () => {
    const fresh = await testDatabase({ empty: true });
    try {
      let probes = 0, release;
      const bothInspected = new Promise(resolve => { release = resolve; });
      const concurrent = {
        query: async (...args) => {
          const result = await fresh.pool.query(...args);
          if (++probes === 2) release();
          await bothInspected;
          return result;
        },
        connect: () => fresh.pool.connect()
      };
      const results = await Promise.all([ensureSchema(concurrent), ensureSchema(concurrent)]);
      assert.deepEqual(results.sort(), [false, true]);
      assert.equal((await fresh.pool.query('SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1', [fresh.schema])).rows[0].n, 8);
    } finally { await fresh.close(); }
  });
  await t.test('DDL failure rolls back every table and releases initialization lock for retry', async () => {
    const fresh = await testDatabase({ empty: true });
    try {
      const failing = {
        query: (...args) => fresh.pool.query(...args),
        connect: async () => {
          const client = await fresh.pool.connect();
          return {
            query: (sql, ...args) => client.query(sql.includes('CREATE TABLE') ? `${sql}\nSELECT 1/0;` : sql, ...args),
            release: discard => client.release(discard)
          };
        }
      };
      await assert.rejects(ensureSchema(failing), error => error.code === '22012');
      assert.equal((await fresh.pool.query('SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=$1::regnamespace', [fresh.schema])).rows[0].n, 0);
      assert.equal(await ensureSchema(fresh.pool), true);
    } finally { await fresh.close(); }
  });
  await t.test('partial or unrelated schema stops startup without touching data or calling Telegram', async () => {
    for (const table of ['services', 'unrelated']) {
      const fresh = await testDatabase({ empty: true });
      try {
        await fresh.pool.query(`CREATE TABLE ${table}(value text); INSERT INTO ${table} VALUES ('Preserved')`);
        const appPool = createPool({ ...fresh.settings.db, options: fresh.options });
        let called = false;
        await assert.rejects(run({ pool: appPool, settings,
          api: { call: async () => { called = true; } } }), SchemaError);
        assert.equal(called, false);
        assert.equal((await fresh.pool.query(`SELECT value FROM ${table}`)).rows[0].value, 'Preserved');
        assert.equal((await fresh.pool.query('SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1', [fresh.schema])).rows[0].n, 1);
      } finally { await fresh.close(); }
    }
  });

  await t.test('canonical eight-table constraints verification rolls back its fixture', async () => {
    const sql = readFileSync(new URL('../sql/verify.sql', import.meta.url),'utf8')
      .replaceAll('public.',`${schema}.`).replaceAll("table_schema = 'public'",`table_schema = '${schema}'`);
    await pool.query(sql);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1",[schema])).rows[0].n,8);
  });
  await t.test('database profiling preserves promises/callbacks, pool waits and transactions without exposing values', async () => {
    const records=[];
    const telemetry=createLogger({level:'debug',stdout:line=>records.push(JSON.parse(line)),stderr:line=>records.push(JSON.parse(line))});
    const profiled=createPool({...fixture.settings.db,options:fixture.options,max:1},telemetry);
    try {
      await withTrace('edit',async()=>{
        const held=await profiled.connect();
        const waiting=profiled.query('SELECT $1::text AS value',['PRIVATE_CONTACT']);
        await new Promise(resolve=>setTimeout(resolve,10));
        held.release();
        assert.equal((await waiting).rows[0].value,'PRIVATE_CONTACT');
        await new Promise((resolve,reject)=>profiled.query('SELECT 1 AS value',(error,result)=>{
          if(error)return reject(error);
          try{assert.equal(result.rows[0].value,1);resolve();}catch(e){reject(e);}
        }));
        assert.equal(await transaction(profiled,async db=>(await db.query('SELECT 2 AS value')).rows[0].value),2);
        await assert.rejects(transaction(profiled,db=>db.query('SELECT $1::integer',['PRIVATE_INVALID_INTEGER'])),error=>error.code==='22P02');
        assert.equal((await profiled.query('SELECT 3 AS value')).rows[0].value,3);
      });
      const queries=records.filter(r=>r.event==='db_query');
      assert.ok(queries.some(r=>r.outcome==='error'&&r.code==='22P02'));
      assert.ok(queries.some(r=>r.operation==='rollback'));
      assert.ok(records.some(r=>r.event==='db_pool_wait'&&r.duration_ms>=5));
      assert.ok(records.every(r=>r.action==='edit'&&Number.isFinite(r.duration_ms)));
      assert.equal(new Set(records.map(r=>r.trace_id)).size,1);
      assert.ok(!JSON.stringify(records).match(/PRIVATE_|SELECT|connectionString|password/));
    } finally { await profiled.end(); }
  });
  await t.test('admin invitation registration, repeat, stolen invitation and revoked access', async () => {
    const token = await transaction(pool, db=>issueInvitation(db,'admin'));
    const user = {id:++nextUser,first_name:'Test'};
    const first = await transaction(pool, db=>registerAdmin(db,hashToken(token),user));
    const second = await transaction(pool, db=>registerAdmin(db,hashToken(token),user));
    assert.equal(first.id,second.id);
    await assert.rejects(transaction(pool, db=>registerAdmin(db,hashToken(token),{id:++nextUser})),UserError);
    await pool.query('UPDATE admins SET active=false WHERE id=$1',[first.id]);
    assert.equal((await transaction(pool, db=>registerAdmin(db,hashToken(token),user))).active,false);
    const another = await transaction(pool, db=>issueInvitation(db,'admin'));
    assert.equal((await transaction(pool, db=>registerAdmin(db,hashToken(another),user))).active,false);
    const invite = (await pool.query('SELECT * FROM invitations WHERE token_hash=$1',[hashToken(token)])).rows[0];
    assert.equal(invite.used_by_telegram_user_id,String(user.id));
    assert.ok(!JSON.stringify(invite).includes(token));
  });
  await t.test('auto-addressed administrator link stores admin hash and registers its owner', async () => {
    const api={call:async method=>{assert.equal(method,'getMe');return {is_bot:true,username:'Actual_Admin_Bot'};}};
    const link=await issueAdminInvitation({pool,api,executorUsername:'Other_Executor_Bot'});
    const url=new URL(link);
    assert.equal(url.pathname,'/Actual_Admin_Bot');
    const start=url.searchParams.get('start');
    assert.match(start,/^admin_/);
    const hash=hashToken(start.slice(6));
    const invite=(await pool.query('SELECT * FROM invitations WHERE token_hash=$1',[hash])).rows[0];
    assert.equal(invite.kind,'admin');assert.equal(invite.used_at,null);
    const user={id:++nextUser,first_name:'Test linked admin'};
    const admin=await transaction(pool,db=>registerAdmin(db,hash,user));
    assert.equal(admin.telegram_user_id,String(user.id));assert.equal(admin.active,true);
  });
  await t.test('concurrent use of one invitation admits only one account; rollback restores unused invitation', async () => {
    const token = await transaction(pool,db=>issueInvitation(db,'admin'));
    const results = await Promise.allSettled([++nextUser,++nextUser].map(id=>transaction(pool,db=>registerAdmin(db,hashToken(token),{id}))));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    const other = await transaction(pool,db=>issueInvitation(db,'admin'));
    const id=++nextUser;
    await assert.rejects(transaction(pool,async db=>{await registerAdmin(db,hashToken(other),{id});throw new Error('rollback');}));
    assert.equal((await pool.query('SELECT 1 FROM admins WHERE telegram_user_id=$1',[id])).rowCount,0);
    assert.equal((await pool.query('SELECT used_at FROM invitations WHERE token_hash=$1',[hashToken(other)])).rows[0].used_at,null);
  });
  await t.test('card editing, admission, disable and validation are atomic', async () => {
    const e=await executor();
    let d=draftOf(await card(pool,e.id));
    await assert.rejects(transaction(pool,db=>saveExecutor(db,adminUser,d,'admit')),/активную услугу/);
    d={...d,name:'Changed test',phone:'+0 123',email:'test@example.invalid',serviceIds:[services[0].id]};
    await transaction(pool,db=>saveExecutor(db,adminUser,d));
    let current=await card(pool,e.id);
    assert.equal(current.name,'Changed test'); assert.equal(current.active,false); assert.equal(current.services.length,1);
    await transaction(pool,db=>saveExecutor(db,adminUser,draftOf(current),'admit'));
    current=await card(pool,e.id); assert.equal(current.active,true);
    const before=current;
    await assert.rejects(transaction(pool, async db=>{await saveExecutor(db,adminUser,{...draftOf(current),name:'Rollback'});throw new Error('abort');}));
    assert.equal((await card(pool,e.id)).name,before.name);
    await pool.query(`INSERT INTO requests (submission_key,service_id,client_telegram_user_id,client_name,client_phone,executor_id)
      VALUES ('11111111-1111-4111-8111-111111111111',$1,123,'Test client','123',$2)`,[services[0].id,e.id]);
    await transaction(pool,db=>saveExecutor(db,adminUser,{id:e.id},'disable'));
    current=await card(pool,e.id); assert.equal(current.active,false); assert.equal(current.services[0].id,services[0].id);
    assert.equal((await pool.query('SELECT executor_id FROM requests WHERE executor_id=$1',[e.id])).rowCount,1);
  });
  await t.test('concurrent admissions keep first services; concurrent edits reject stale snapshot', async () => {
    const e=await executor(), d=draftOf(await card(pool,e.id));
    const admissions=await Promise.all([
      transaction(pool,db=>saveExecutor(db,adminUser,{...d,serviceIds:[services[0].id]},'admit')),
      transaction(pool,db=>saveExecutor(db,otherAdminUser,{...d,serviceIds:[services[1].id]},'admit'))
    ]);
    assert.equal(admissions[0].services[0].id,admissions[1].services[0].id);
    const current=draftOf(await card(pool,e.id));
    const edits=await Promise.allSettled([
      transaction(pool,db=>saveExecutor(db,adminUser,{...current,name:'Editor one'})),
      transaction(pool,db=>saveExecutor(db,otherAdminUser,{...current,name:'Editor two'}))
    ]);
    assert.equal(edits.filter(r=>r.status==='fulfilled').length,1);
    assert.match(edits.find(r=>r.status==='rejected').reason.message,/изменена другим/);
    const admitted=await card(pool,e.id);
    await transaction(pool,db=>saveExecutor(db,otherAdminUser,{...d,serviceIds:[services[2].id]},'admit'));
    assert.equal((await card(pool,e.id)).version,admitted.version);
  });
  await t.test('inactive services cannot be added and rights are rechecked on save', async () => {
    const e=await executor(), d=draftOf(await card(pool,e.id));
    await assert.rejects(transaction(pool,db=>saveExecutor(db,adminUser,{...d,serviceIds:[services[2].id]})),/недоступна/);
    const revoked=++nextUser;
    await pool.query("INSERT INTO admins (telegram_user_id,name,active) VALUES ($1,'Revoked',false)",[revoked]);
    await assert.rejects(transaction(pool,db=>saveExecutor(db,revoked,{...d,name:'Forbidden'})),/Доступ закрыт/);
    assert.equal((await card(pool,e.id)).name,e.name);
  });
  await t.test('inbox batch transaction, duplicates retain processing state, invitation is hashed', async () => {
    const bot='700001';
    await assert.rejects(persistBatch(pool,bot,[{update_id:1},{update_id:-1}]));
    assert.equal((await pool.query('SELECT * FROM telegram_updates WHERE bot_id=$1',[bot])).rowCount,0);
    await persistBatch(pool,bot,[{update_id:1,message:{text:'/start admin_secretToken'}},{update_id:2}]);
    let row=await claimUpdate(pool,bot,120);
    assert.equal(row.update_id,'1');
    assert.equal(row.payload.adminInviteHash,hashToken('secretToken'));
    assert.ok(!JSON.stringify(row.payload).includes('secretToken'));
    await persistBatch(pool,bot,[{update_id:1}]);
    const duplicate=(await pool.query('SELECT * FROM telegram_updates WHERE bot_id=$1 AND update_id=1',[bot])).rows[0];
    assert.equal(duplicate.status,'processing'); assert.equal(duplicate.attempts,1); assert.deepEqual(duplicate.payload,row.payload);
    await processUpdate(pool,row,async()=>{});
    await persistBatch(pool,bot,[{update_id:1}]);
    assert.equal((await pool.query('SELECT status FROM telegram_updates WHERE bot_id=$1 AND update_id=1',[bot])).rows[0].status,'processed');
  });
  await t.test('retry blocks later actions; expired work recovers only for this bot; business and outbox rollback together', async () => {
    const bot='700002', foreign='700003';
    for (const id of [bot,foreign]) await persistBatch(pool,id,[{update_id:1},{update_id:2}]);
    const row=await claimUpdate(pool,bot,120);
    const other=await claimUpdate(pool,foreign,120);
    await assert.rejects(processUpdate(pool,row,async db=>{
      await db.query("INSERT INTO services(title) VALUES ('Must rollback')");
      await enqueue(db,{botId:bot,recipient:adminUser,key:'rollback',payload:{v:1,type:'global_limit',limit:5,window_seconds:60}});
      throw new Error('simulated transaction failure');
    }));
    assert.equal((await pool.query("SELECT 1 FROM services WHERE title='Must rollback'")).rowCount,0);
    assert.equal((await pool.query('SELECT 1 FROM notifications WHERE bot_id=$1',[bot])).rowCount,0);
    await failUpdate(pool,row,new Error('transient'));
    assert.equal(await claimUpdate(pool,bot,120),null);
    await pool.query("UPDATE telegram_updates SET status='processing',locked_until=now()-interval '1 second' WHERE bot_id=ANY($1::bigint[]) AND update_id=1",[[bot,foreign]]);
    await recover(pool,bot);
    assert.equal((await pool.query('SELECT status FROM telegram_updates WHERE bot_id=$1 AND update_id=1',[foreign])).rows[0].status,'processing');
    await pool.query('UPDATE telegram_updates SET next_attempt_at=NULL WHERE bot_id=$1',[bot]);
    const retried=await claimUpdate(pool,bot,120); assert.equal(retried.update_id,'1');
    await processUpdate(pool,retried,async db=>enqueue(db,{botId:bot,recipient:adminUser,key:'success',payload:{v:1,type:'global_limit',limit:5,window_seconds:60}}));
    assert.equal((await claimUpdate(pool,bot,120)).update_id,'2');
    assert.equal(other.bot_id,foreign);
  });
  await t.test('notification contract reads real fixtures, deduplicates events, retries 429 and rejects final errors', async () => {
    const bot='700004', foreign='700005', e=await executor();
    const payload={v:1,type:'executor_registered'};
    await transaction(pool,async db=>{
      for(let i=0;i<2;i++) await enqueue(db,{botId:bot,recipient:adminUser,key:'executor:'+e.id,payload,executorId:e.id});
      await enqueue(db,{botId:foreign,recipient:adminUser,key:'foreign',payload,executorId:e.id});
    });
    assert.equal((await pool.query('SELECT 1 FROM notifications WHERE bot_id=$1',[bot])).rowCount,1);
    let sent;
    const api={call:async(method,params)=>{sent=params;return {message_id:123};}};
    const row=(await pool.query('SELECT * FROM notifications WHERE bot_id=$1',[bot])).rows[0];
    const message=await notificationMessage(pool,row);
    assert.match(message.text,/Исполнитель зарегистрировался/); assert.equal(message.reply_markup.inline_keyboard[0][0].callback_data,`edit:${e.id}`);
    await sendNext({pool,botId:bot,api:{call:async()=>{throw new TelegramError(429,3);}},settings});
    let after=(await pool.query('SELECT * FROM notifications WHERE bot_id=$1',[bot])).rows[0];
    assert.equal(after.status,'pending'); assert.equal(after.last_error,'TELEGRAM_429');
    assert.ok(after.next_attempt_at.getTime()>Date.now());
    // A replacement sender must honor the persisted 429 cooldown for all records.
    let called=false;
    const wait=await sendNext({pool,botId:bot,api:{call:async()=>{called=true;}},settings});
    assert.ok(wait>0); assert.equal(called,false);
    await pool.query('UPDATE notifications SET next_attempt_at=NULL WHERE bot_id=$1',[bot]);
    await sendNext({pool,botId:bot,api,settings});
    assert.equal(String(sent.chat_id),adminUser);
    after=(await pool.query('SELECT * FROM notifications WHERE bot_id=$1',[bot])).rows[0];
    assert.equal(after.status,'sent'); assert.equal(after.telegram_message_id,'123'); assert.equal(after.attempts,2);
    assert.equal((await pool.query('SELECT status FROM notifications WHERE bot_id=$1',[foreign])).rows[0].status,'pending');
    await enqueue(pool,{botId:bot,recipient:adminUser,key:'blocked',payload,executorId:e.id});
    await sendNext({pool,botId:bot,api:{call:async()=>{throw new TelegramError(403);}},settings});
    assert.equal((await pool.query("SELECT status FROM notifications WHERE bot_id=$1 AND event_key LIKE '%blocked'",[bot])).rows[0].status,'failed');
  });
  await t.test('notifications render requests and limits for active subscribers independently of configured recipient', async () => {
    const r=(await pool.query('SELECT id FROM requests LIMIT 1')).rows[0];
    const base={recipient_chat_id:adminUser,payload:{v:1,type:'request_created'},request_id:r.id};
    assert.match((await notificationMessage(pool,base)).text,/Исполнитель: /);
    const comment = '🔧'.repeat(3000);
    await pool.query('UPDATE requests SET client_username=$2,client_phone=$3,client_email=$4,client_comment=$5 WHERE id=$1',[r.id,'Multi_contact','+79991234567','multi@example.com',comment]);
    const details=(await notificationMessage(pool,base)).text;
    for(const text of ['@Multi_contact','+79991234567','multi@example.com',`Комментарий: ${comment}`]) assert.ok(details.includes(text));
    await pool.query('UPDATE requests SET executor_id=NULL WHERE id=$1',[r.id]);
    assert.match((await notificationMessage(pool,base)).text,/Исполнитель не назначен/);
    assert.match((await notificationMessage(pool,{recipient_chat_id:adminUser,payload:{v:1,type:'global_limit',limit:5,window_seconds:60}})).text,/общий лимит/);
    assert.match((await notificationMessage(pool,{...base,recipient_chat_id:otherAdminUser})).text,/Запрос/);
    await pool.query('UPDATE admins SET notify_new_requests=false WHERE telegram_user_id=$1',[adminUser]);
    await assert.rejects(notificationMessage(pool,base),e=>e.code==='RECIPIENT_UNSUBSCRIBED');
    await pool.query('UPDATE admins SET notify_new_requests=true WHERE telegram_user_id=$1',[adminUser]);
    await pool.query('UPDATE admins SET active=false WHERE telegram_user_id=$1',[adminUser]);
    await assert.rejects(notificationMessage(pool,base),e=>e.code==='RECIPIENT_INACTIVE');
    await pool.query('UPDATE admins SET active=true WHERE telegram_user_id=$1',[adminUser]);
  });
  await t.test('sending lease recovery is bot-scoped and stale claim cannot change a newer attempt', async () => {
    const bot='700006', foreign='700007';
    for(const id of [bot,foreign]) await enqueue(pool,{botId:id,recipient:adminUser,key:'lease',payload:{v:1,type:'global_limit',limit:5,window_seconds:60}});
    const old=await claimNotification(pool,bot,120); await claimNotification(pool,foreign,120);
    await pool.query("UPDATE notifications SET locked_until=now()-interval '1 second' WHERE bot_id=ANY($1::bigint[])",[[bot,foreign]]);
    await recover(pool,bot);
    assert.equal((await pool.query('SELECT status FROM notifications WHERE bot_id=$1',[foreign])).rows[0].status,'sending');
    const newer=await claimNotification(pool,bot,120); assert.equal(newer.attempts,2);
    await failNotification(pool,old,new TelegramError(403));
    assert.equal((await pool.query('SELECT status FROM notifications WHERE bot_id=$1',[bot])).rows[0].status,'sending');
  });
  await t.test('old buttons check revoked rights, draft expiry/restart, private chat only, save and cancel', async () => {
    const bot='700008',e=await executor(); let update=0;
    let h=new Handlers({botId:bot,settings,api:{call:async()=>({message_id:1})}});
    const dispatch=async(data, text, type='private')=>{
      const payload=data ? {callback_query:{id:'fake',from:{id:Number(adminUser)},data,message:{chat:{id:Number(adminUser),type}}}}
        : {message:{from:{id:Number(adminUser)},chat:{id:Number(adminUser),type},text}};
      await persistBatch(pool,bot,[{update_id:++update,...payload}]);
      const row=await claimUpdate(pool,bot,120); await processUpdate(pool,row,(db,r)=>h.handle(db,r));
      return (await pool.query('SELECT payload FROM notifications WHERE bot_id=$1 ORDER BY id DESC LIMIT 1',[bot])).rows[0]?.payload;
    };
    await dispatch(`profile:${e.id}`);
    let draft=[...h.drafts.values()][0];
    await dispatch(`field:${draft.nonce}:name`); await dispatch(null,'Edited in draft');
    assert.equal((await card(pool,e.id)).name,e.name);
    await dispatch(`cancel:${draft.nonce}`); assert.equal(h.drafts.size,0);
    await dispatch(`profile:${e.id}`); draft=[...h.drafts.values()][0];
    await dispatch(`field:${draft.nonce}:phone`); await dispatch(null,'+0 555');
    await dispatch(`save:${draft.nonce}`);
    await dispatch(`edit:${e.id}`); draft=[...h.drafts.values()][0];
    await dispatch(`toggle:${draft.nonce}:${services[0].id}:0`);
    assert.equal((await card(pool,e.id)).phone,'+0 555');
    assert.equal((await card(pool,e.id)).services[0].id,services[0].id);
    await dispatch(`executor:${e.id}`);
    assert.match((await dispatch(`save:${draft.nonce}`)).text,/Черновик/);
    await dispatch(`edit:${e.id}`); draft=[...h.drafts.values()][0];
    h=new Handlers({botId:bot,settings,api:{call:async()=>({message_id:1})}});
    assert.match((await dispatch(`save:${draft.nonce}`)).text,/перезапуска/);
    await pool.query('UPDATE admins SET active=false WHERE telegram_user_id=$1',[adminUser]);
    assert.match((await dispatch(`disable:${e.id}`)).text,/Доступ закрыт/);
    await pool.query('UPDATE admins SET active=true WHERE telegram_user_id=$1',[adminUser]);
    const before=(await pool.query('SELECT count(*)::int AS n FROM notifications WHERE bot_id=$1',[bot])).rows[0].n;
    await dispatch(`edit:${e.id}`,undefined,'group');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM notifications WHERE bot_id=$1',[bot])).rows[0].n,before);
  });
  await t.test('leadership excludes a second receiver and is released on close', async () => {
    const first=await acquireLeadership(pool,'700090',()=>{});
    await assert.rejects(acquireLeadership(pool,'700090',()=>{}),e=>e.code==='ALREADY_RUNNING');
    await first.check(); await first.close();
    const next=await acquireLeadership(pool,'700090',()=>{}); await next.close();
  });
  await t.test('default startup reaches ready without a fixed pause and uses exactly two SQL requests', async () => {
    const records=[];
    const telemetry=createLogger({level:'debug',stdout:line=>records.push(JSON.parse(line)),stderr:line=>records.push(JSON.parse(line))});
    const appPool=createPool({...fixture.settings.db,options:fixture.options},telemetry);
    const controller=new AbortController();let ready=false,queriesAtReady;
    const api={call:async(method,params)=>{
      if(method==='getMe')return {id:700097};
      assert.equal(method,'deleteWebhook');assert.equal(params.drop_pending_updates,false);return true;
    }};
    // No settleMs override: this verifies the actual default startup path.
    const timer=setTimeout(()=>controller.abort(),3000);
    try {
      await run({pool:appPool,api,settings:{...settings,logLevel:'silent'},signal:controller.signal,onReady:()=>{
        ready=true;queriesAtReady=records.filter(r=>r.event==='db_query');controller.abort();
      }});
    } finally {clearTimeout(timer);}
    assert.equal(ready,true,'startup must reach ready before the deadline, without overriding its delay');
    assert.equal(queriesAtReady.length,2);
    assert.ok(queriesAtReady.every(r=>r.operation==='select'&&r.outcome==='success'));
  });
  await t.test('runtime removes webhook preserving pending updates and answers callbacks', async () => {
    const bot='700098';
    await persistBatch(pool,bot,[{update_id:1,callback_query:{id:'test_callback',data:'menu',from:{id:Number(adminUser)},message:{chat:{id:Number(adminUser),type:'private'}}}}]);
    const calls=[];const controller=new AbortController();
    const api={call:async(method,params,signal)=>{
      calls.push({method,params});
      if(method==='getMe')return {id:Number(bot)};
      if(method==='getUpdates'){
        await new Promise(resolve=>{if(signal.aborted)resolve();else signal.addEventListener('abort',resolve,{once:true});});return [];
      }
      if(method==='sendMessage'){controller.abort();return {message_id:1};}
      return true;
    }};
    const appPool=createPool({...fixture.settings.db,options:fixture.options});
    const timer=setTimeout(()=>controller.abort(),5000);
    await run({pool:appPool,api,settings,signal:controller.signal});clearTimeout(timer);
    assert.equal(calls.find(c=>c.method==='deleteWebhook').params.drop_pending_updates,false);
    assert.ok(calls.some(c=>c.method==='answerCallbackQuery'));
    assert.ok(calls.some(c=>c.method==='sendMessage'));
    assert.equal((await pool.query('SELECT status FROM telegram_updates WHERE bot_id=$1',[bot])).rows[0].status,'processed');
  });
  await t.test('real SIGTERM, env-only start and durable batch across process restart', {timeout:15000}, async () => {
    const child=fork(new URL('./runtime-child.js',import.meta.url),[],{
      cwd:'/tmp',silent:true,env:{PATH:process.env.PATH,DATABASE_URL:fixture.settings.db.connectionString,DATABASE_SSL_MODE:'disable',
        ADMIN_BOT_TOKEN:'700099:fake',EXECUTOR_BOT_USERNAME:'example_executor_bot',
        TEST_DB_OPTIONS:fixture.options,WORKER_INTERVAL_MS:'10',LOG_LEVEL:'debug'}
    });
    let output=''; child.stdout.on('data',d=>output+=d); child.stderr.on('data',d=>output+=d);
    t.after(()=>{if(child.exitCode===null)child.kill('SIGKILL');});
    const message=await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw new Error('Child exited before persistence');})]);
    assert.equal(message[0].offset,901);
    const exited=once(child,'exit'); child.kill('SIGTERM');
    const [code,signal]=await exited; assert.equal(code,0); assert.equal(signal,null);
    assert.match(output,/stopped/);
    const records=output.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line));
    assert.ok(records.some(r=>r.event==='db_query'));
    assert.ok(records.some(r=>r.event==='db_transaction'));
    assert.ok(records.some(r=>r.event==='inbox_batch'&&r.inserted===1));
    assert.ok(records.some(r=>r.event==='resources'&&r.rss_bytes>0));
    assert.ok(records.some(r=>r.event==='stopped'&&Number.isFinite(r.duration_ms)));
    assert.ok(!output.includes('700099:fake'));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM telegram_updates WHERE bot_id=700099')).rows[0].n,1);
    const next=await acquireLeadership(pool,'700099',()=>{});await next.close();
  });
});

test('administrator subscriptions: own private controls, idempotency, rollback and outbox recheck', async t => {
  const f = await testDatabase(); t.after(() => f.close());
  const { pool } = f, botId = '740001', userId = 840001;
  await pool.query("INSERT INTO admins(telegram_user_id,name) VALUES($1,'Subscriber'),(840002,'Other')", [userId]);
  const h = new Handlers({ botId, settings: {}, api: { call() { assert.fail('No real API'); } } });
  let updateId = 0;
  async function send(data, { fromId = userId, type = 'private', rollback = false } = {}) {
    const row = { update_id: ++updateId, payload: data ? { callback_query: { from: { id: fromId },
      message: { chat: { id: fromId, type } }, data } } : { message: { from: { id: fromId }, chat: { id: fromId, type }, text: '/start' } } };
    await transaction(pool, async db => {
      await h.handle(db, row);
      if (rollback) throw new Error('test rollback');
    });
    return (await pool.query('SELECT payload FROM notifications WHERE event_key=$1', [`${botId}:${fromId}:update:${row.update_id}`])).rows[0]?.payload;
  }
  const flag = async () => (await pool.query('SELECT notify_new_requests FROM admins WHERE telegram_user_id=$1', [userId])).rows[0].notify_new_requests;
  const keys = view => view.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.equal(await flag(), false);
  assert.ok(keys(await send()).includes('request_notifications:on'));
  for (let i=0; i<2; i++) {
    const reply = await send('request_notifications:on');
    assert.match(reply.text, /Вы подписаны/); assert.ok(keys(reply).includes('request_notifications:off'));
    assert.equal(await flag(), true);
  }
  await assert.rejects(send('request_notifications:off', { rollback: true }), /test rollback/);
  assert.equal(await flag(), true);
  assert.equal(await send('request_notifications:off', { type: 'group' }), undefined);
  assert.equal(await flag(), true);
  assert.match((await send('request_notifications:off:840002')).text, /устарела/);
  assert.equal(await flag(), true);
  assert.match((await send('request_notifications:on', { fromId: 840003 })).text, /Доступ закрыт/);
  await pool.query('UPDATE admins SET active=false WHERE telegram_user_id=$1', [userId]);
  assert.match((await send('request_notifications:off')).text, /Доступ закрыт/);
  assert.equal(await flag(), true);
  await pool.query('UPDATE admins SET active=true WHERE telegram_user_id=$1', [userId]);
  await Promise.all([send('request_notifications:off'), send('request_notifications:off')]);
  assert.equal(await flag(), false);
  assert.equal((await pool.query('SELECT notify_new_requests FROM admins WHERE telegram_user_id=840002')).rows[0].notify_new_requests, false);
  assert.ok(keys(await send()).includes('request_notifications:on'));

  const service = (await pool.query("INSERT INTO services(title) VALUES('Work') RETURNING id")).rows[0].id;
  const request = (await pool.query(`INSERT INTO requests(submission_key,service_id,client_telegram_user_id,client_name,client_email)
    VALUES('00000000-0000-4000-8000-000000000001',$1,840004,'Client','client@example.invalid') RETURNING id`, [service])).rows[0].id;
  const senderBot = '740002', foreignBot = '740003';
  for (const target of [senderBot, foreignBot]) await enqueue(pool, { botId: target, recipient: userId,
    key: 'request-created:'+request, requestId: request, payload: { v: 1, type: 'request_created' } });
  const settings = { leaseSeconds: 120, notificationInterval: 1000 };
  await sendNext({ pool, botId: senderBot, settings, api: { call() { assert.fail('Unsubscribed recipient must not receive the request'); } } });
  const event = (await pool.query('SELECT status,last_error FROM notifications WHERE bot_id=$1', [senderBot])).rows[0];
  assert.deepEqual(event, { status: 'failed', last_error: 'RECIPIENT_UNSUBSCRIBED' });
  assert.equal((await pool.query('SELECT status FROM notifications WHERE bot_id=$1', [foreignBot])).rows[0].status, 'pending');
  await send('request_notifications:on');
  // New subscription does not revive suppressed events.
  assert.equal((await pool.query('SELECT status FROM notifications WHERE bot_id=$1', [senderBot])).rows[0].status, 'failed');
  await enqueue(pool, { botId: senderBot, recipient: userId, key: 'new-request-event', requestId: request, payload: { v: 1, type: 'request_created' } });
  let sent;
  await sendNext({ pool, botId: senderBot, settings, api: { async call(method, params) { sent = params; return { message_id: 1 }; } } });
  assert.equal(String(sent.chat_id), String(userId)); assert.match(sent.text, /Запрос/);
});
test('admin subscription migration: concurrent safe, transactional, preserves data and ready query budget', async t => {
  const f = await testDatabase(); t.after(() => f.close());
  await f.pool.query("INSERT INTO admins(telegram_user_id,name) VALUES(840010,'Existing')");
  await f.pool.query('ALTER TABLE admins DROP COLUMN notify_new_requests');
  const sql = readFileSync(new URL('../sql/003_admin_request_subscriptions.sql', import.meta.url), 'utf8');
  await assert.rejects(ensureSchema(f.pool, { readMigration: () => sql.replace('COMMIT;', 'SELECT 1/0;\nCOMMIT;') }));
  assert.equal((await f.pool.query("SELECT FROM information_schema.columns WHERE table_schema=$1 AND table_name='admins' AND column_name='notify_new_requests'", [f.schema])).rowCount, 0);
  assert.deepEqual((await Promise.all([ensureSchema(f.pool), ensureSchema(f.pool)])).sort(), [false, true]);
  assert.deepEqual((await f.pool.query('SELECT name,notify_new_requests FROM admins')).rows, [{ name: 'Existing', notify_new_requests: false }]);
  await f.pool.query('UPDATE admins SET notify_new_requests=true');
  let calls = 0;
  assert.equal(await ensureSchema({ query: (...args) => { calls++; return f.pool.query(...args); } }), false);
  assert.equal(calls, 1);
  assert.equal((await f.pool.query('SELECT notify_new_requests FROM admins')).rows[0].notify_new_requests, true);
});

test('registration sender rechecks independent subscription and active rights without environment recipient',async t=>{
  const f=await testDatabase(); t.after(()=>f.close());
  const {pool}=f, botId='750001';
  await pool.query(`INSERT INTO admins(telegram_user_id,name,active,notify_new_requests,notify_executor_registrations) VALUES
    (850001,'First',true,false,true),(850002,'Second',true,true,true),
    (850003,'Inactive',false,true,true),(850004,'Requests only',true,true,false)`);
  const e=(await pool.query("INSERT INTO executors(telegram_user_id,name) VALUES(850010,'New executor') RETURNING id")).rows[0];
  for(const recipient of ['850001','850002','850003','850004','850005']) await enqueue(pool,{botId,recipient,key:'registration',executorId:e.id,payload:{v:1,type:'executor_registered'}});
  const sent=[], settings={leaseSeconds:120,notificationInterval:1000};
  const api={async call(method,params){sent.push(String(params.chat_id));return {message_id:sent.length};}};
  for(let i=0;i<5;i++) await sendNext({pool,botId,settings,api});
  assert.deepEqual(sent,['850001','850002']);
  const events=(await pool.query('SELECT status,last_error FROM notifications ORDER BY recipient_chat_id')).rows;
  assert.deepEqual(events.map(n=>n.status),['sent','sent','failed','failed','failed']);
  assert.equal(events[2].last_error,'RECIPIENT_INACTIVE');
  assert.equal(events[3].last_error,'RECIPIENT_UNSUBSCRIBED');
  assert.equal(events[4].last_error,'RECIPIENT_INACTIVE');
  await enqueue(pool,{botId,recipient:'850001',key:'pending-registration',executorId:e.id,payload:{v:1,type:'executor_registered'}});
  await pool.query('UPDATE admins SET notify_executor_registrations=false WHERE telegram_user_id=850001');
  await sendNext({pool,botId,settings,api});
  assert.deepEqual(sent,['850001','850002']);
  assert.equal((await pool.query('SELECT last_error FROM notifications ORDER BY id DESC LIMIT 1')).rows[0].last_error,'RECIPIENT_UNSUBSCRIBED');
});

test('executor subscription buttons are private, self-only, idempotent and independent of request subscription',async t=>{
  const f=await testDatabase(); t.after(()=>f.close()); const {pool}=f;
  const botId='750010',userId=850020;
  await pool.query("INSERT INTO admins(telegram_user_id,name) VALUES($1,'Subscriber'),(850021,'Other')",[userId]);
  const handlers=new Handlers({botId,settings:{},api:{call(){assert.fail('No real API');}}}); let seq=0;
  async function send(data,{type='private',who=userId,rollback=false}={}) {
    const id=++seq,from={id:who},chat={id:who,type};
    const row={update_id:id,payload:data?{callback_query:{from,message:{chat},data}}:{message:{from,chat,text:'/start'}}};
    await transaction(pool,async db=>{await handlers.handle(db,row);if(rollback)throw new Error('test rollback');});
    return (await pool.query('SELECT payload FROM notifications WHERE event_key=$1',[`${botId}:${who}:update:${id}`])).rows[0]?.payload;
  }
  const flags=async()=> (await pool.query('SELECT notify_new_requests,notify_executor_registrations FROM admins WHERE telegram_user_id=$1',[userId])).rows[0];
  assert.deepEqual(await flags(),{notify_new_requests:false,notify_executor_registrations:false});
  assert.ok((await send()).reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='executor_notifications:on'));
  await Promise.all([send('executor_notifications:on'),send('executor_notifications:on')]);
  assert.deepEqual(await flags(),{notify_new_requests:false,notify_executor_registrations:true});
  await send('request_notifications:on'); await send('executor_notifications:off');
  assert.deepEqual(await flags(),{notify_new_requests:true,notify_executor_registrations:false});
  await assert.rejects(send('executor_notifications:on',{rollback:true}),/test rollback/);
  assert.equal((await flags()).notify_executor_registrations,false);
  assert.equal(await send('executor_notifications:on',{type:'group'}),undefined);
  assert.match((await send('executor_notifications:on:850021')).text,/устарела/);
  assert.match((await send('executor_notifications:on',{who:850022})).text,/Доступ закрыт/);
  await pool.query('UPDATE admins SET active=false WHERE telegram_user_id=$1',[userId]);
  assert.match((await send('executor_notifications:on')).text,/Доступ закрыт/);
  assert.equal((await flags()).notify_executor_registrations,false);
  assert.equal((await pool.query('SELECT notify_executor_registrations FROM admins WHERE telegram_user_id=850021')).rows[0].notify_executor_registrations,false);
});
test('admin migration 004 rolls back failures, is concurrent safe and preserves independent flags',async t=>{
  const f=await testDatabase();t.after(()=>f.close());
  await f.pool.query("INSERT INTO admins(telegram_user_id,name,notify_new_requests) VALUES(850030,'Existing',true)");
  await f.pool.query('ALTER TABLE admins DROP COLUMN notify_executor_registrations');
  const sql=readFileSync(new URL('../sql/004_executor_registration_subscriptions.sql',import.meta.url),'utf8');
  await assert.rejects(ensureSchema(f.pool,{readExecutorMigration:()=>sql.replace('COMMIT;','SELECT 1/0;\nCOMMIT;')}));
  assert.equal((await f.pool.query("SELECT FROM information_schema.columns WHERE table_schema=$1 AND table_name='admins' AND column_name='notify_executor_registrations'",[f.schema])).rowCount,0);
  assert.deepEqual((await Promise.all([ensureSchema(f.pool),ensureSchema(f.pool)])).sort(),[false,true]);
  assert.deepEqual((await f.pool.query('SELECT notify_new_requests,notify_executor_registrations FROM admins')).rows,[{notify_new_requests:true,notify_executor_registrations:false}]);
  await f.pool.query('UPDATE admins SET notify_executor_registrations=true');
  assert.equal(await ensureSchema(f.pool),false);
  assert.equal((await f.pool.query('SELECT notify_executor_registrations FROM admins')).rows[0].notify_executor_registrations,true);
});

async function legacySchema(f, { subscriptions = true } = {}) {
  let sql = readFileSync(new URL('../sql/001_initial.sql', import.meta.url), 'utf8')
    .replace("    executor_id bigint REFERENCES public.executors(id) CHECK (executor_id IS NULL OR kind = 'executor'),\n", '')
    .replace('telegram_user_id bigint UNIQUE', 'telegram_user_id bigint NOT NULL UNIQUE')
    .replace('    client_comment text,\n', '')
    .replace(/    CONSTRAINT requests_comment_length CHECK \([\s\S]*?\),\n/, '')
    .replace('    CONSTRAINT requests_nonempty_contact', '    CONSTRAINT requests_one_contact CHECK (num_nonnulls(client_username, client_email, client_phone) = 1),\n    CONSTRAINT requests_nonempty_contact')
    .replaceAll('public.', `"${f.schema}".`);
  if (!subscriptions) sql = sql.replace('    active boolean NOT NULL DEFAULT true,\n    notify_new_requests boolean NOT NULL DEFAULT false,\n    notify_executor_registrations boolean NOT NULL DEFAULT false\n', '    active boolean NOT NULL DEFAULT true\n');
  await f.pool.query(sql);
  const cols = await f.pool.query("SELECT FROM information_schema.columns WHERE table_schema=$1 AND table_name='requests' AND column_name='client_comment'", [f.schema]);
  assert.equal(cols.rowCount, 0);
}
test('full catalog parity: fresh initialization equals manual and automatic migrations, including column order', async t => {
  const fresh = await testDatabase();
  t.after(() => fresh.close());
  const expected = await schemaSnapshot(fresh.pool, fresh.schema);
  assert.equal(expected.tables.length, 8);
  assert.equal(expected.columns.length, 64);
  assert.equal(expected.constraints.length, 46);
  assert.equal(expected.indexes.length, 26);
  assert.equal(expected.sequences.length, 6);
  for (const mode of ['manual', 'automatic']) {
    const old = await testDatabase({ empty: true });
    t.after(() => old.close());
    await legacySchema(old, { subscriptions: false });
    const service = (await old.pool.query("INSERT INTO services(title) VALUES('Preserved') RETURNING id")).rows[0].id;
    await old.pool.query("INSERT INTO admins(telegram_user_id,name) VALUES(800009001,'Preserved')");
    const request = (await old.pool.query(`INSERT INTO requests(submission_key,service_id,client_telegram_user_id,client_name,client_phone)
      VALUES(gen_random_uuid(),$1,987,'Preserved','1234567') RETURNING *`, [service])).rows[0];
    const migrate = async () => {
      if (mode === 'automatic') {
        const stop = new AbortController();
        const api = { call: async method => method === 'getMe' ? { id: 700096 } : true };
        return run({ pool: createPool({ ...old.settings.db, options: old.options }), api, settings: {},
          signal: stop.signal, onReady() { stop.abort(); } });
      }
      for (const name of ['002_request_details.sql', '003_admin_request_subscriptions.sql', '004_executor_registration_subscriptions.sql', '005_manual_executors.sql', '006_request_comment_length.sql', '007_optional_request_contacts.sql']) {
        await old.pool.query(readFileSync(new URL('../sql/'+name, import.meta.url), 'utf8').replaceAll('public.', `"${old.schema}".`));
      }
    };
    await migrate();
    assert.deepEqual(await schemaSnapshot(old.pool, old.schema), expected, mode);
    assert.deepEqual((await old.pool.query('SELECT * FROM requests')).rows, [{ ...request, client_comment: null }]);
    assert.equal((await old.pool.query('SELECT notify_new_requests FROM admins')).rows[0].notify_new_requests, false);
    await old.pool.query('UPDATE admins SET notify_new_requests=true');
    await migrate();
    assert.deepEqual(await schemaSnapshot(old.pool, old.schema), expected, mode+' repeated');
    assert.equal((await old.pool.query('SELECT notify_new_requests FROM admins')).rows[0].notify_new_requests, true);
  }
  // Ensure the comparison detects definition drift, not just names/counts.
  await fresh.pool.query('ALTER TABLE admins ALTER COLUMN notify_new_requests SET DEFAULT true');
  assert.deepEqual(schemaDifferences(expected, await schemaSnapshot(fresh.pool, fresh.schema)), ['columns']);
  await fresh.pool.query('DROP INDEX requests_executor_idx');
  assert.deepEqual(schemaDifferences(expected, await schemaSnapshot(fresh.pool, fresh.schema)).sort(), ['columns', 'indexes']);
});
