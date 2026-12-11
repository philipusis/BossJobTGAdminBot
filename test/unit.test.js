import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { config, loadLocalEnv } from '../src/config.js';
import { hashToken, newToken, sanitizeUpdate } from '../src/domain.js';
import { Poller } from '../src/polling.js';
import { Telegram, TelegramError, retryMs, errorCode } from '../src/telegram.js';
import { adminInvitationConfig, issueAdminInvitation, resolveAdminBot } from '../src/admin-invitation.js';
import { acquireLeadership } from '../src/db.js';
import { serviceValue } from '../src/services.js';
import { serviceDraftView, serviceDeleteView, serviceView } from '../src/service-views.js';

test('service field validation, bounded views and Telegram callback size', () => {
  assert.equal(serviceValue('title', '  Работа  '), 'Работа');
  assert.equal(serviceValue('description', '-'), '');
  assert.equal(serviceValue('description', 'Строка 1\nСтрока 2'), 'Строка 1\nСтрока 2');
  assert.equal(serviceValue('sort_order', '-2147483648'), -2147483648);
  for (const [field, value] of [['title',''],['title','a'.repeat(201)],['title','a\nb'],['description','a'.repeat(1501)],
    ['sort_order','2147483648'],['sort_order','1.5'],['sort_order','1e2'],['active','true']]) assert.throws(() => serviceValue(field,value));
  const draft = { id:'9223372036854775807', nonce:'a'.repeat(12), title:'я'.repeat(200), description:'я'.repeat(1500), active:true, sort_order:0 };
  for (const view of [serviceDraftView(draft), serviceDeleteView(draft), serviceView(draft)]) {
    assert.ok(view.text.length <= 4096);
    for (const b of view.reply_markup.inline_keyboard.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
  }
});

const env = () => ({ DATABASE_URL: 'postgresql://test:test@127.0.0.1/jobstgbot', DATABASE_SSL_MODE: 'disable',
  ADMIN_BOT_TOKEN: '123:fake', ADMIN_NOTIFICATION_TELEGRAM_ID: '42', EXECUTOR_BOT_USERNAME: 'example_executor_bot' });
test('configuration: environment only, fallback, actionable missing names, safe TLS', () => {
  const data = env();
  assert.equal(config(data).pollTimeout, 30);
  assert.ok(config(data).httpTimeout > 30000);
  const fallback = { ...data, ADMIN_BOT_TOKEN: '', BOT_TOKEN: '234:fake', BOT_ID: 'wrong', USER_ID: 'wrong' };
  assert.equal(config(fallback).token, '234:fake');
  assert.equal(config(fallback).recipient, '42');
  assert.throws(() => config({ DATABASE_URL: data.DATABASE_URL }), /ADMIN_BOT_TOKEN.*ADMIN_NOTIFICATION_TELEGRAM_ID.*EXECUTOR_BOT_USERNAME/);
  assert.equal(config({ ...data, DATABASE_SSL_MODE: 'verify-full' }).db.ssl.rejectUnauthorized, true);
  assert.throws(() => config({ ...data, DATABASE_URL: data.DATABASE_URL+'?sslmode=no-verify' }), /DATABASE_SSL_MODE/);
  assert.throws(() => config({ ...data, DATABASE_SSL_MODE: 'require' }), /DATABASE_SSL_MODE/);
});
test('local .env is optional and cannot overwrite platform settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'admin-env-'));
  try {
    writeFileSync(join(dir,'.env'), 'ADMIN_BOT_TOKEN=local\nEXECUTOR_BOT_USERNAME=executor_bot\n');
    const data = { ADMIN_BOT_TOKEN: 'platform' };
    loadLocalEnv(data, join(dir,'.env'));
    assert.equal(data.ADMIN_BOT_TOKEN, 'platform'); assert.equal(data.EXECUTOR_BOT_USERNAME, 'executor_bot');
    assert.deepEqual(loadLocalEnv({}, join(dir,'absent')), {});
  } finally { rmSync(dir, { recursive: true }); }
});
test('invitation entropy, deep link size and scrubbing before storage', () => {
  const token = newToken();
  assert.equal(Buffer.from(token,'base64url').length,24);
  assert.ok(`executor_${token}`.length <= 64);
  const original = { update_id: 1, message: { text: '/start admin_'+token, reply_to_message: { text:'https://t.me/example?start=admin_'+token } } };
  const stored = sanitizeUpdate(original);
  assert.equal(stored.adminInviteHash, hashToken(token));
  assert.ok(!JSON.stringify(stored).includes(token));
  assert.ok(original.message.text.includes(token));
  assert.equal(sanitizeUpdate({message:{text:'admin_contact@example.invalid'}}).message.text,'admin_contact@example.invalid');
});
test('polling acknowledges only the committed batch, keeps offset on empty or failed save; restart starts without offset', async () => {
  const calls = [], events = [];
  let batch = [{ update_id: 9 }, { update_id: 10 }], fail = true;
  const deps = { pool: {}, botId: '123', settings: { pollTimeout: 30 }, leadership: { check: async () => {} },
    api: { call: async (method, params) => { calls.push(params); events.push('fetch'); return batch; } },
    persist: async () => { events.push('saving'); if (fail) throw new Error('DB'); events.push('commit'); } };
  const p = new Poller(deps);
  await assert.rejects(p.step(), /DB/);
  assert.equal(p.offset, undefined);
  fail = false; await p.step(); assert.equal(p.offset, 11);
  batch = []; await p.step(); assert.equal(p.offset, 11);
  assert.equal(calls[0].offset, undefined); assert.equal(calls[1].offset, undefined); assert.equal(calls[2].offset,11);
  assert.deepEqual(calls[0].allowed_updates, ['message','callback_query']);
  assert.deepEqual(events, ['fetch','saving','fetch','saving','commit','fetch']);
  const restarted = new Poller(deps); await restarted.step(); assert.equal(calls.at(-1).offset, undefined);
});
test('SIGTERM during received batch does not interrupt persistence', async () => {
  const controller = new AbortController(); let saved = false;
  const p = new Poller({ pool:{},botId:'123',settings:{pollTimeout:30},leadership:{check:async()=>{}},
    api:{call:async()=>{ controller.abort(); return [{update_id:50}]; }},
    persist:async()=>{ await new Promise(resolve=>setTimeout(resolve,10)); saved=true; } });
  await p.run(controller.signal);
  assert.equal(saved,true); assert.equal(p.offset,51);
});
test('Telegram client uses explicit API calls, handles retry_after and does not expose response details', async () => {
  const calls = [];
  const api = new Telegram('123:secret', 40000, async (url, options) => {
    calls.push({url,options});
    return { status: 429, json: async () => ({ ok:false,error_code:429,description:'secret personal content',parameters:{retry_after:70} }) };
  });
  await assert.rejects(api.call('getUpdates',{timeout:30}), error => {
    assert.equal(error.retryAfter,70); assert.equal(error.permanent,false);
    assert.equal(retryMs(1,error),70000); assert.ok(!error.message.includes('personal')); return true;
  });
  assert.equal(calls.length,1);
  assert.equal(JSON.parse(calls[0].options.body).offset,undefined);
  assert.equal(new TelegramError(403).permanent,true);
  assert.equal(errorCode(new Error('secret')),'OPERATION_FAILED');
});
test('409 stops the poller instead of fighting another process', async () => {
  const p = new Poller({ pool:{},botId:'123',settings:{pollTimeout:30},leadership:{check:async()=>{}},api:{call:async()=>{throw new TelegramError(409);}} });
  await assert.rejects(p.run(new AbortController().signal), error => error.code===409);
});

test('leadership does not query in the background; explicit checks and session-loss protection remain', async () => {
  const queries=[];let losses=0,released=false;
  const client=new EventEmitter();
  client.query=async sql=>{queries.push(sql);return {rows:[{locked:true}]};};
  client.release=()=>{released=true;};
  const leader=await acquireLeadership({connect:async()=>client},'123',()=>{losses++;});
  try {
    assert.equal(queries.length,1);
    await new Promise(resolve=>setTimeout(resolve,2200));
    assert.equal(queries.length,1,'idle ownership must not create periodic SQL requests');
    await leader.check();assert.equal(queries.length,2);
    client.emit('error',new Error('connection lost'));
    await assert.rejects(leader.check(),error=>error.code==='LEADERSHIP_LOST');
    assert.equal(losses,1);assert.equal(queries.length,2);
  } finally {await leader.close();}
  assert.equal(released,true);
});

test('admin invitation bootstrap needs database and admin token, not recipient or executor settings', () => {
  const { DATABASE_URL, DATABASE_SSL_MODE, ADMIN_BOT_TOKEN } = env();
  assert.equal(adminInvitationConfig({ DATABASE_URL, DATABASE_SSL_MODE, ADMIN_BOT_TOKEN }).token, ADMIN_BOT_TOKEN);
  assert.equal(adminInvitationConfig({ DATABASE_URL, DATABASE_SSL_MODE, BOT_TOKEN: '456:fallback' }).token, '456:fallback');
  assert.throws(() => adminInvitationConfig({ DATABASE_URL }), /ADMIN_BOT_TOKEN/);
});

test('admin invitation uses authenticated username, admin prefix and commits only its hash', async () => {
  const events = [], writes = [];
  const pool = { connect: async () => {
    events.push('connect');
    return { query: async (sql, params) => { events.push(sql); if (params) writes.push(params); }, release: () => events.push('release') };
  } };
  const api = { call: async method => { events.push(method); return { is_bot: true, username: 'Actual_Admin_Bot' }; } };
  const link = await issueAdminInvitation({ pool, api, executorUsername: 'Different_Executor_Bot' });
  const url = new URL(link), start = url.searchParams.get('start');
  assert.equal(url.origin,'https://t.me'); assert.equal(url.pathname,'/Actual_Admin_Bot');
  assert.match(start,/^admin_[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(events.slice(0,3),['getMe','connect','BEGIN']);
  assert.deepEqual(events.slice(-2),['COMMIT','release']);
  assert.deepEqual(writes, [['admin', hashToken(start.slice(6)), null]]);
  assert.ok(!JSON.stringify(writes).includes(start.slice(6)));
  assert.equal((await resolveAdminBot(api,{ expectedUsername:'@actual_admin_bot' })).username,'Actual_Admin_Bot');
});

test('wrong manually supplied username cannot create an invitation or redirect the link', async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error('Must not connect'); } };
  const api = { call: async () => ({ is_bot:true, username:'Actual_Admin_Bot' }) };
  await assert.rejects(issueAdminInvitation({ pool, api, expectedUsername:'Executor_Bot' }), /не совпадает/);
  assert.equal(connected,false);
});

test('token belonging to configured executor bot is rejected before touching the database', async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error('Must not connect'); } };
  const api = { call: async () => ({ is_bot:true, username:'Executor_Bot' }) };
  await assert.rejects(issueAdminInvitation({ pool, api, executorUsername:'@executor_bot' }), /должны быть разными/);
  assert.equal(connected,false);
});

test('failed or incomplete getMe cannot create an invitation', async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error('Must not connect'); } };
  await assert.rejects(issueAdminInvitation({ pool, api:{ call: async () => { throw new TelegramError(401); } } }), e => e.code === 401);
  for (const result of [{is_bot:true}, {is_bot:false,username:'Example_Bot'}, {is_bot:true,username:'invalid/name'}]) {
    await assert.rejects(issueAdminInvitation({pool,api:{call:async()=>result}}), /не вернул username/);
  }
  assert.equal(connected,false);
});
