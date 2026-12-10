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
  if (/^[1-9]\d+$/.test(process.env.ADMIN_NOTIFICATION_TELEGRAM_ID || '')) {
    const { rowCount } = await pool.query('SELECT 1 FROM admins WHERE telegram_user_id=$1 AND active', [process.env.ADMIN_NOTIFICATION_TELEGRAM_ID]);
    console.log(`Получатель уведомлений: ${rowCount ? 'активный администратор' : 'нужно зарегистрировать по приглашению или проверить доступ'}.`);
  }
} catch (error) { console.error(`Проверка БД не пройдена: ${errorCode(error)}`); process.exitCode = 1; }
finally { await pool?.end(); }
