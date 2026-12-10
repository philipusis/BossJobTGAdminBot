import { persistBatch } from './queues.js';
import { errorCode, retryMs, sleep } from './telegram.js';
import { logger, withTrace } from './logger.js';

export class Poller {
  constructor({ pool, botId, api, settings, leadership, persist = persistBatch }) {
    Object.assign(this, { pool, botId, api, settings, leadership, persist });
    this.offset = undefined;
  }
  async step(signal) {
    await this.leadership.check();
    const batch = await this.api.call('getUpdates', {
      timeout: this.settings.pollTimeout, allowed_updates: ['message', 'callback_query'],
      ...(this.offset === undefined ? {} : { offset: this.offset })
    }, signal);
    // Once a response is obtained, shutdown must not cancel the transaction.
    if (batch.length) {
      await this.leadership.check();
      await this.persist(this.pool, this.botId, batch);
      this.offset = Math.max(...batch.map(u => u.update_id)) + 1;
    }
  }
  async run(signal) {
    let attempts = 0;
    while (!signal.aborted) {
      try { await withTrace('poll', () => this.step(signal)); attempts = 0; }
      catch (error) {
        if (signal.aborted) break;
        // A conflict means another application uses the token, possibly another DB.
        if (error.code === 409 || error.permanent || error.code === 'LEADERSHIP_LOST') throw error;
        const wait = retryMs(++attempts, error);
        logger.warn('poll_retry', { code: errorCode(error), attempt: attempts, retry_ms: wait });
        await sleep(wait, signal);
      }
    }
  }
}
