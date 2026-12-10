import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadLocalEnv } from '../src/config.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'bossjob-admin-standalone-'));
// Copy source artifacts only; no .git, local .env, parent files or installed modules.
for (const name of ['package.json','package-lock.json','.npmrc','.nvmrc','.node-version','.env.example','index.js','src','scripts','test','sql','docs','README.md']) {
  cpSync(join(root,name),join(directory,name),{recursive:true});
}
const local = loadLocalEnv({});
const env = { ...process.env };
for (const key of ['DATABASE_URL','DATABASE_SSL_MODE','DATABASE_CA_FILE','TEST_WINDOWS_PG_HOST','TEST_LOCAL_DB_CONFIRMED']) {
  if (env[key] === undefined && local[key] !== undefined) env[key] = local[key];
}
// Runtime tests deliberately use a fake API, even when the owner supplied a real token.
env.ADMIN_BOT_TOKEN = '700099:fake'; env.ADMIN_NOTIFICATION_TELEGRAM_ID = '123'; env.EXECUTOR_BOT_USERNAME = 'example_executor_bot';
delete env.NODE_PATH;
try {
  if (existsSync(join(directory,'.env')) || existsSync(join(directory,'node_modules'))) throw new Error('Isolation failed');
  for (const args of [['ci','--ignore-scripts','--no-audit','--no-fund'],['run','check'],['test'],['run','test:db']]) {
    const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',args,{cwd:directory,env,stdio:'inherit'});
    if (result.status !== 0) throw new Error('Standalone check failed');
  }
  console.log('OK: standalone npm ci, syntax, unit tests and PostgreSQL runtime/SIGTERM tests; no .env or parent dependencies.');
} catch {
  console.error('Самостоятельная проверка не пройдена.'); process.exitCode = 1;
} finally { rmSync(directory,{recursive:true,force:true}); }
