import { config, loadLocalEnv } from '../src/config.js';
import { createPool } from '../src/db.js';
import { errorCode } from '../src/telegram.js';
let pool;
try {
  const settings = config(loadLocalEnv(), { databaseOnly: true });
  pool = createPool(settings.db);
  await pool.query('SELECT 1');
  console.log('OK: SELECT 1 — подключение PostgreSQL работает.');
  const { rows: [server] } = await pool.query('SELECT version() AS version');
  console.log(`PostgreSQL Windows: ${/Visual C\+\+|mingw|windows/i.test(server.version) ? 'подтверждено сервером' : 'не подтверждено строкой версии сервера'}.`);
  const { rows: [tables] } = await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables
    WHERE table_schema='public' AND table_name=ANY($1::text[])`,
  [['services','admins','executors','executor_services','requests','invitations','notifications','telegram_updates']]);
  if (tables.n !== 8) throw Object.assign(new Error('Schema missing'), { code: 'SCHEMA_INCOMPLETE' });
  console.log('OK: восемь таблиц общей схемы доступны.');
  const { rows: [recipients] } = await pool.query(`SELECT count(*)::int AS active,
    count(*) FILTER(WHERE notify_new_requests)::int AS subscribed,
    count(*) FILTER(WHERE notify_executor_registrations)::int AS executor_subscribed FROM admins WHERE active`);
  console.log(`Активных администраторов: ${recipients.active}; подписчиков на новые запросы: ${recipients.subscribed}; на регистрации исполнителей: ${recipients.executor_subscribed}.`);
} catch (error) { console.error(`Проверка БД не пройдена: ${errorCode(error)}`); process.exitCode = 1; }
finally { await pool?.end(); }
