import { config, loadLocalEnv, ConfigError } from './src/config.js';
import { createPool } from './src/db.js';
import { Telegram, errorCode } from './src/telegram.js';
import { logger } from './src/logger.js';
import { run } from './src/app.js';
import { SchemaError } from './src/schema.js';

const stop = new AbortController();
process.once('SIGINT', () => stop.abort('SIGINT'));
process.once('SIGTERM', () => stop.abort('SIGTERM'));
try {
  const settings = config(loadLocalEnv());
  logger.setLevel(settings.logLevel);
  const pool = createPool(settings.db);
  pool.on('error', error => { logger.error('db_connection_lost', { code: errorCode(error) }); stop.abort(); process.exitCode = 1; });
  await run({ pool, api: new Telegram(settings.token, settings.httpTimeout), settings, signal: stop.signal });
} catch (error) {
  if (error instanceof ConfigError || error instanceof SchemaError) console.error(error.message);
  else logger.error('fatal', { code: errorCode(error) });
  process.exitCode = 1;
}
