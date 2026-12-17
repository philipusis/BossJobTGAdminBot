import { config, ConfigError, loadLocalEnv } from '../src/config.js';
import { createPool } from '../src/db.js';
import { ensureSchema, SchemaError } from '../src/schema.js';
import { errorCode } from '../src/telegram.js';

let pool;
try {
  const settings = config(loadLocalEnv(), { databaseOnly: true });
  pool = createPool(settings.db);
  const changed = await ensureSchema(pool);
  console.log(changed ? 'Схема БД обновлена.' : 'Схема БД уже актуальна.');
} catch (error) {
  console.error(error instanceof ConfigError || error instanceof SchemaError ? error.message : `Ошибка миграции БД: ${errorCode(error)}`);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
