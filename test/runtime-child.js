// Test-only subprocess: fake Telegram transport with real isolated PostgreSQL.
// It does not import index.js or load a .env; only environment variables are used.
import { config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { run } from '../src/app.js';
const settings = config(process.env);
const pool = createPool({ ...settings.db, options: process.env.TEST_DB_OPTIONS });
const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());
let delivered = false;
const api = { async call(method, params, signal) {
  if (method === 'getMe') return { id: 700099, is_bot: true };
  if (method === 'deleteWebhook') { if (params.drop_pending_updates !== false) throw new Error('Lost updates'); return true; }
  if (method === 'getUpdates') {
    if (!delivered) { delivered=true; return [{update_id:900,message:{chat:{id:999,type:'group'},from:{id:999},text:'test'}}]; }
    process.send?.({ type:'persisted', offset:params.offset });
    await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort',resolve,{once:true}); });
    return [];
  }
  return { message_id:1 };
} };
await run({pool,api,settings,signal:controller.signal});
