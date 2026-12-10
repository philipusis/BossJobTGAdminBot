import { setTimeout as delay } from 'node:timers/promises';
import { logger } from './logger.js';

export class TelegramError extends Error {
  constructor(code, retryAfter = 0) {
    super(`Telegram API: ${code}`);
    this.code = Number(code); this.retryAfter = Number(retryAfter) || 0;
    this.permanent = [400, 401, 403, 404].includes(this.code);
  }
}

export class Telegram {
  constructor(token, timeout, transport = fetch, telemetry = logger) {
    this.token = token; this.timeout = timeout; this.transport = transport; this.telemetry = telemetry;
  }
  async call(method, params = {}, signal) {
    return this.telemetry.profile('telegram_request', { method }, async () => {
      const timeout = AbortSignal.timeout(this.timeout);
      const response = await this.transport(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      let data;
      try { data = await response.json(); } catch { throw new TelegramError(response.status >= 400 ? response.status : 502); }
      if (!data.ok) throw new TelegramError(data.error_code || response.status, data.parameters?.retry_after);
      return data.result;
    });
  }
}

export const retryMs = (attempt, error = {}) => Math.max(
  Math.min(60000, 500 * 2 ** Math.min(attempt, 7)), (error.retryAfter || 0) * 1000
);
export async function sleep(ms, signal) {
  try { await delay(ms, undefined, { signal }); } catch (error) { if (error.name !== 'AbortError') throw error; }
}
// Never log arbitrary error.message, SQL detail, Telegram response, URL or payload.
export function errorCode(error) {
  if (error instanceof TelegramError) return `TELEGRAM_${error.code}`;
  return /^[A-Z0-9_]{2,40}$/.test(String(error?.code)) ? error.code : 'OPERATION_FAILED';
}
