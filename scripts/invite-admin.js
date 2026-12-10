import { loadLocalEnv, ConfigError } from '../src/config.js';
import { createPool } from '../src/db.js';
import { adminInvitationConfig, issueAdminInvitation } from '../src/admin-invitation.js';
import { Telegram, errorCode } from '../src/telegram.js';

let pool;
try {
  if (process.argv.length > 3) throw new ConfigError('Использование: npm run invite:admin');
  const settings = adminInvitationConfig(loadLocalEnv());
  pool = createPool(settings.db);
  const link = await issueAdminInvitation({ pool,
    api: new Telegram(settings.token, settings.httpTimeout),
    expectedUsername: process.argv[2], executorUsername: settings.executorUsername });
  // Explicit owner command output; never called by the application's logger.
  console.log(link);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : `Приглашение не выпущено: ${errorCode(error)}`);
  process.exitCode = 1;
} finally { await pool?.end(); }
