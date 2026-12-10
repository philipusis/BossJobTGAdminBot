import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
for (const path of ['index.js', ...['src','scripts','test'].flatMap(dir => readdirSync(dir).filter(f => f.endsWith('.js')).map(f => `${dir}/${f}`))]) {
  const result = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(1);
}
console.log('OK: JavaScript syntax');
