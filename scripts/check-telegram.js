import { config, loadLocalEnv, ConfigError } from '../src/config.js';
import { Telegram, errorCode } from '../src/telegram.js';
import { resolveAdminBot } from '../src/admin-invitation.js';
try {
  const settings = config(loadLocalEnv());
  const api = new Telegram(settings.token, settings.httpTimeout);
  await resolveAdminBot(api, { executorUsername: settings.executorUsername });
  const webhook = await api.call('getWebhookInfo');
  console.log('OK: настоящий Telegram getMe; токен принят, аккаунт является ботом.');
  console.log('OK: username по токену отличается от EXECUTOR_BOT_USERNAME; адрес приглашения определяется автоматически.');
  console.log(`Webhook: ${webhook.url ? 'установлен; будет удалён при запуске с сохранением ожидающих обновлений' : 'не установлен'}.`);
  console.log('Сообщения не отправлялись, обновления не подтверждались.');
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : `Проверка Telegram не пройдена: ${errorCode(error)}`);
  process.exitCode = 1;
}
