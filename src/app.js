import { acquireLeadership } from './db.js';
import { ensureSchema } from './schema.js';
import { Poller } from './polling.js';
import { Handlers } from './handlers.js';
import { recover, claimUpdate, processUpdate, failUpdate } from './queues.js';
import { sendNext } from './notifications.js';
import { sleep, errorCode, retryMs } from './telegram.js';
import { logger, now, elapsed, withTrace, updateAction } from './logger.js';

export async function run({ pool, api, settings, signal, onReady = () => {} }) {
  logger.setLevel(settings.logLevel || 'info');
  const started = now();
  let stoppingAt, resourceTimer;
  const controller = new AbortController();
  const stop = () => {
    if (!controller.signal.aborted) {
      stoppingAt = now();
      logger.info('stopping', { reason: ['SIGTERM','SIGINT'].includes(signal?.reason) ? signal.reason : 'shutdown' });
      controller.abort();
    }
  };
  logger.info('starting');
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
  let leader, fatal;
  const lost = () => { fatal = Object.assign(new Error('Leadership lost'), { code: 'LEADERSHIP_LOST' }); stop(); };
  const guard = fn => fn().catch(error => { fatal = error; stop(); });
  try {
    await ensureSchema(pool);
    const me = await api.call('getMe', {}, controller.signal);
    const botId = String(me.id);
    leader = await acquireLeadership(pool, botId, lost);
    logger.info('leadership_acquired');
    if (controller.signal.aborted) { if (fatal) throw fatal; return; }
    let attempt = 0;
    while (!controller.signal.aborted) {
      try { await api.call('deleteWebhook', { drop_pending_updates: false }, controller.signal); break; }
      catch (error) {
        if (error.permanent || error.code === 409) throw error;
        const wait = retryMs(++attempt, error);
        logger.warn('poll_retry', { method: 'deleteWebhook', code: errorCode(error), attempt, retry_ms: wait });
        await sleep(wait, controller.signal);
      }
    }
    if (controller.signal.aborted) { if (fatal) throw fatal; return; }
    const handlers = new Handlers({ botId, settings, api });
    const poller = new Poller({ pool, botId, api, settings, leadership: leader });
    const worker = async () => {
      while (!controller.signal.aborted) {
        let row;
        try {
          await leader.check();
          await recover(pool, botId);
          row = await claimUpdate(pool, botId, settings.leaseSeconds);
          if (row) {
            await withTrace(updateAction(row.payload), () => logger.profile('inbox_process', {
              attempt: row.attempts, queue_wait_ms: Math.max(0, Date.now() - new Date(row.received_at).getTime())
            }, async () => {
              if (row.payload.callback_query) {
                try { await api.call('answerCallbackQuery', { callback_query_id: row.payload.callback_query.id }); }
                catch (error) { logger.warn('callback_answer_failed', { code: errorCode(error) }); }
              }
              await processUpdate(pool, row, (db, update) => handlers.handle(db, update));
            }));
          }
        } catch (error) {
          if (row) await failUpdate(pool, row, error);
          logger[row?.attempts >= 8 ? 'error' : 'warn']('update_retry', { code: errorCode(error), attempt: row?.attempts,
            ...(row ? { retry_ms: retryMs(row.attempts, error), status: row.attempts >= 8 ? 'failed' : 'pending' } : {}) });
        }
        await sleep(settings.workerInterval, controller.signal);
      }
    };
    const sender = async () => {
      while (!controller.signal.aborted) {
        let wait = settings.workerInterval;
        try {
          await leader.check();
          wait = await withTrace('notification', () => sendNext({ pool, botId, api, settings })) || wait;
        }
        catch (error) { logger.warn('sender_retry', { code: errorCode(error), retry_ms: 1000 }); wait = 1000; }
        await sleep(wait, controller.signal);
      }
    };
    if (logger.enabled('debug')) {
      let previousCpu = process.cpuUsage();
      const sampleResources = () => {
        const memory = process.memoryUsage(), cpu = process.cpuUsage();
        logger.debug('resources', { rss_bytes: memory.rss, heap_used_bytes: memory.heapUsed,
          heap_total_bytes: memory.heapTotal, external_bytes: memory.external, uptime_ms: process.uptime() * 1000,
          cpu_user_ms: (cpu.user - previousCpu.user) / 1000, cpu_system_ms: (cpu.system - previousCpu.system) / 1000,
          db_total: pool.totalCount, db_idle: pool.idleCount, db_waiting: pool.waitingCount });
        previousCpu = cpu;
      };
      sampleResources();
      resourceTimer = setInterval(sampleResources, 60000);
      resourceTimer.unref();
    }
    logger.info('ready', { duration_ms: elapsed(started) }); onReady({ botId });
    await Promise.all([guard(() => poller.run(controller.signal)), guard(worker), guard(sender)]);
  } catch (error) {
    if (!controller.signal.aborted) fatal = error;
  } finally {
    stop(); signal?.removeEventListener('abort', stop);
    clearInterval(resourceTimer);
    await leader?.close();
    await pool.end();
    logger.info('stopped', { duration_ms: elapsed(stoppingAt ?? started) });
  }
  if (fatal) throw fatal;
}
