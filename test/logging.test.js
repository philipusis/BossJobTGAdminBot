import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogger, withTrace, bindLogContext, updateAction, sqlLabels } from '../src/logger.js';
import { config } from '../src/config.js';
import { Telegram } from '../src/telegram.js';

const capture = level => {
  const stdout = [], stderr = [];
  const log = createLogger({ level, stdout: line => stdout.push(JSON.parse(line)), stderr: line => stderr.push(JSON.parse(line)) });
  return { log, stdout, stderr };
};

test('LOG_LEVEL thresholds, stdout/stderr routing and silent mode', () => {
  for (const [level, expected] of [['debug',4],['info',3],['warn',2],['error',1],['silent',0]]) {
    const {log,stdout,stderr} = capture(level);
    log.debug('resources'); log.info('ready'); log.warn('poll_retry'); log.error('fatal');
    assert.equal(stdout.length + stderr.length, expected);
    assert.ok(stdout.every(r => ['debug','info'].includes(r.level)));
    assert.ok(stderr.every(r => ['warn','error'].includes(r.level)));
  }
  const data = { DATABASE_URL:'postgresql://test:test@127.0.0.1/jobstgbot', DATABASE_SSL_MODE:'disable' };
  assert.equal(config(data,{databaseOnly:true}).logLevel,'info');
  assert.equal(config({...data,LOG_LEVEL:'DEBUG'},{databaseOnly:true}).logLevel,'debug');
  assert.throws(() => config({...data,LOG_LEVEL:'secret-invalid-value'},{databaseOnly:true}), error => /LOG_LEVEL/.test(error.message) && !error.message.includes('secret-invalid-value'));
  const {log,stdout,stderr} = capture('info');
  log.info('schema_initializing'); log.info('schema_initialized');
  log.error('fatal', {code:'SCHEMA_INCOMPLETE'});
  assert.deepEqual(stdout.map(r=>r.event), ['schema_initializing','schema_initialized']);
  assert.equal(stderr[0].code,'SCHEMA_INCOMPLETE');
});

test('profiling measures success/failure, preserves return values and rethrows original error', async () => {
  const {log,stdout} = capture('debug');
  const value = {ok:true};
  assert.equal(await log.profile('inbox_process',{attempt:2},async()=>{await delay(5);return value;}),value);
  const error = Object.assign(new Error('secret private data'),{code:'ECONNRESET'});
  await assert.rejects(log.profile('inbox_process',{},async()=>{throw error;}), e=>e===error);
  assert.equal(stdout[0].outcome,'success'); assert.ok(stdout[0].duration_ms>=0); assert.equal(stdout[0].attempt,2);
  assert.equal(stdout[1].outcome,'error'); assert.equal(stdout[1].code,'ECONNRESET');
  assert.ok(!JSON.stringify(stdout).includes('secret private data'));
  log.setLevel('info');
  assert.equal(await log.profile('inbox_process',{},async()=>value),value); assert.equal(stdout.length,2);
});

test('only allowlisted fields and values are logged, even on debug', () => {
  const {log,stdout} = capture('debug');
  log.debug('telegram_request',{method:'sendMessage',duration_ms:12.345,token:'SECRET',text:'PRIVATE',
    chat_id:123456,username:'PRIVATE',sql:'SELECT SECRET',params:['SECRET'],payload:{text:'PRIVATE'},
    trace_id:'SECRET',code:'SECRET',action:'PRIVATE',row_count:-1,http_status:Infinity});
  log.debug('SECRET',{payload:'PRIVATE'});
  assert.equal(stdout.length,1);
  assert.deepEqual(Object.keys(stdout[0]).sort(),['code','duration_ms','event','level','method','time'].sort());
  assert.equal(stdout[0].code,'OPERATION_FAILED'); assert.equal(stdout[0].duration_ms,12.35);
  assert.ok(!JSON.stringify(stdout).match(/SECRET|PRIVATE|123456/));
});

test('parallel traces stay isolated and callback profiling keeps the captured context', async () => {
  const {log,stdout} = capture('debug');
  let bound;
  await Promise.all(['save','list'].map(action=>withTrace(action,async()=>{
    log.debug('db_query');
    if(action==='save') bound=bindLogContext(()=>log.debug('db_query'));
    await delay(action==='save'?8:2);
    log.debug('inbox_process');
  })));
  bound();
  const save=stdout.filter(r=>r.action==='save'), list=stdout.filter(r=>r.action==='list');
  assert.equal(save.length,3); assert.equal(list.length,2);
  assert.equal(new Set(save.map(r=>r.trace_id)).size,1); assert.equal(new Set(list.map(r=>r.trace_id)).size,1);
  assert.notEqual(save[0].trace_id,list[0].trace_id);
  assert.match(save[0].trace_id,/^[0-9a-f-]{36}$/);
});

test('action and SQL classification never return input values', () => {
  assert.equal(updateAction({callback_query:{data:'edit:SECRET'}}),'edit');
  assert.equal(updateAction({callback_query:{data:'SECRET'}}),'unknown');
  assert.equal(updateAction({message:{text:'/start admin_SECRET'},adminInviteHash:'HASH'}),'register_admin');
  assert.equal(updateAction({message:{text:'private contact'}}),'message');
  assert.deepEqual(sqlLabels('SELECT * FROM executors WHERE name=$1'),{operation:'select',table:'executors'});
  assert.deepEqual(sqlLabels('UPDATE secret_personal_table SET name=$1'),{operation:'update',table:'other'});
});

test('Telegram profiling does not expose token, request, response or error description', async () => {
  const {log,stdout} = capture('debug');
  let fail=false;
  const api = new Telegram('123:SECRET_TOKEN',40000,async()=>({status:200,json:async()=>fail
    ? {ok:false,error_code:429,description:'PRIVATE_ERROR',parameters:{retry_after:10}}
    : {ok:true,result:{message_id:123,text:'PRIVATE_RESPONSE'}}}),log);
  await withTrace('notification',()=>api.call('sendMessage',{chat_id:987654,text:'PRIVATE_MESSAGE'}));
  fail=true;
  await assert.rejects(api.call('sendMessage',{text:'PRIVATE_MESSAGE'}),e=>e.code===429);
  assert.equal(stdout.length,2); assert.equal(stdout[0].method,'sendMessage'); assert.equal(stdout[1].code,'TELEGRAM_429');
  assert.ok(stdout[0].duration_ms>=0); assert.ok(!JSON.stringify(stdout).match(/SECRET|PRIVATE|987654/));
});
