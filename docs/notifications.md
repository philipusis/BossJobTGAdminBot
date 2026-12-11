# Контракт административных уведомлений v1

Согласованная таблица — `public.notifications`. Производитель — любой независимый бот, работающий с общей PostgreSQL. Отправляет сообщения только админский бот. Никаких общих Node.js-пакетов, импортов или доступа производителя к токену админского бота не требуется.

## Обязательные поля

| Поле | Правило |
| --- | --- |
| `bot_id` | **Telegram ID административного бота**, полученный владельцем через `getMe`, затем переданный производителю как настройка `ADMIN_TELEGRAM_BOT_ID`. Не Bothost `BOT_ID` и не ID текущего клиентского/исполнительского бота |
| `recipient_chat_id` | Положительный Telegram ID активного администратора. request_created/global_limit: admins.notify_new_requests=true, без сравнения с окружением. executor_registered: admins.notify_executor_registrations=true; получатели выбираются из БД |
| `event_key` | Уникальная строка `<bot_id>:<recipient_chat_id>:<тип>:<идентификатор-события>`, до постановки стабильна между повторами |
| `payload` | JSON-объект с `v:1` и одним из типов ниже |
| `executor_id` | Обязательный FK для `executor_registered`, иначе NULL |
| `request_id` | Обязательный FK для `request_created`, иначе NULL |

`status`, `attempts`, `next_attempt_at`, `locked_until`, `sent_at`, `telegram_message_id`, `last_error` производитель не устанавливает и не меняет: используются значения по умолчанию и состояние отправителя. `id` генерирует БД.

Получатель должен предварительно запустить бота и зарегистрироваться. Отозванные/отсутствующие права дают `failed/RECIPIENT_INACTIVE`; выключенная соответствующая подписка для request_created/global_limit или executor_registered — `failed/RECIPIENT_UNSUBSCRIBED`. Любой захват и восстановление ограничены `bot_id` самого отправителя.

## Типы payload

Регистрация исполнителя:

```json
{"v":1,"type":"executor_registered"}
```

Нужен `executor_id`. Отправитель читает актуальные `telegram_user_id`, `telegram_username` из `executors` и формирует «Исполнитель зарегистрировался», Telegram ID, username при наличии, кнопку «Выбрать виды работ» (`edit:<executor_id>`). Эта кнопка работает после перезапуска, заново проверяет права и создаёт черновик.

Создание заявки / изменение назначения:

```json
{"v":1,"type":"request_created"}
```

Нужен `request_id`. Отправитель читает актуальную заявку и связанные услугу/исполнителя. В сообщении номер заявки, клиент, контакт, услуга, исполнитель или «Исполнитель не назначен». Если нужно уведомить о последующем назначении, используйте новый `event_key`, например `request-assigned:<request_id>:<revision>`, с тем же payload. Это актуальное состояние на момент отправки, а не снимок на момент постановки.

Общий лимит заявок (также всем активным подписчикам, с дедупликацией отдельно для каждого):

```json
{"v":1,"type":"global_limit","limit":5,"window_seconds":60}
```

`limit` и `window_seconds` — положительные целые числа. `event_key` использует стабильный идентификатор периода срабатывания; для одного периода один ключ. Отклонённая заявка не создаётся. Проверка лимита и постановка предупреждения происходят под той же транзакционной блокировкой, что и принятие заявок у производителя.

Тип `reply` зарезервирован для внутреннего интерфейса админского бота. Независимые производители используют только три публичных типа выше. Произвольные методы Telegram, HTML/Markdown, raw bot token и raw invitation token не принимаются контрактом. Доступ на запись в таблицу означает доверие к производителю; пользователи Telegram не получают SQL-доступа.

## Транзакционная постановка

Параметризованный SQL внутри транзакции регистрации: `$1` — bot ID, `$2` — bigint[] Telegram ID выбранных подписчиков, `$3` — внутренний ID исполнителя. Подписчиков получают перед созданием исполнителя:

```sql
SELECT telegram_user_id FROM public.admins
WHERE active AND notify_executor_registrations ORDER BY id FOR SHARE;
-- Далее в той же транзакции: INSERT executors, использование invitations,
-- вставка события для каждого получателя из полученного массива $2.
INSERT INTO public.notifications
  (bot_id, recipient_chat_id, event_key, executor_id, payload)
SELECT $1::bigint, recipient,
       $1::text || ':' || recipient::text || ':executor-registered:' || $3::text,
       $3::bigint, '{"v":1,"type":"executor_registered"}'::jsonb
FROM unnest($2::bigint[]) AS recipient
ON CONFLICT (event_key) DO NOTHING;
```

Пример для существующей заявки внутри транзакции её создания:

```sql
-- В транзакции создания: получить список под FOR SHARE и использовать его
-- для всех событий этой попытки. $2 — bigint[] Telegram ID этих подписчиков.
SELECT telegram_user_id FROM public.admins
WHERE active AND notify_new_requests ORDER BY id FOR SHARE;
INSERT INTO public.notifications
  (bot_id, recipient_chat_id, event_key, request_id, payload)
SELECT $1::bigint, recipient,
       $1::text || ':' || recipient::text || ':request-created:' || $3::text,
       $3::bigint, '{"v":1,"type":"request_created"}'::jsonb
FROM unnest($2::bigint[]) AS recipient
ON CONFLICT (event_key) DO NOTHING;
```

Для request_created/global_limit производитель выбирает всех активных подписчиков под FOR SHARE по ID и создаёт событие каждому. Нет подписчиков — запрос сохраняется без административных событий. Ошибка вставки обязательного события выбранному подписчику откатывает запрос. Отправитель повторно проверяет права и подписку перед отправкой. Для executor_registered отдельно выбираются активные подписчики notify_executor_registrations под FOR SHARE по ID. При отсутствии подписчиков регистрация сохраняется без событий; ошибка INSERT выбранному подписчику откатывает регистрацию и использование приглашения. Не вставляйте событие после commit отдельным несогласованным запросом.

Отправитель забирает `pending` с наступившим временем, повышает `attempts`, назначает lease, отправляет после commit. Успех сохраняет `sent_at` и `telegram_message_id`. Временные ошибки возвращают `pending`; 429 учитывает `retry_after`; окончательные ошибки дают `failed`. Просроченный `sending` восстанавливается. Уникальность ключа предотвращает повторную постановку, но **не гарантирует строго однократную доставку** после неизвестного результата Telegram.

Не меняйте state чужого `bot_id`. Токены и персональные данные не включаются в `event_key` или `last_error`. SQL-производители используют обычные FK общей схемы и не импортируют код этого репозитория.

## Несколько контактов и комментарий

После миграции `sql/002_request_details.sql` запрос хранит минимум один контакт из `client_username`, `client_phone`, `client_email`; можно все три. `client_comment` необязателен, до 1500 Unicode-символов. `request_created` v1 и event_key не меняются: отправитель читает все контакты и комментарий из requests. Старые строки без комментария поддерживаются. Для администратора сохраняются номер запроса и информация об исполнителе.

Подписка сохраняется в `admins.notify_new_requests`; после миграции по умолчанию выключена. Старые payload v1 и ключи остаются совместимыми. [Кнопки, миграция 003, проверка отписки и порядок обновления процессов](request-subscriptions.md).

Регистрации исполнителей используют отдельную подписку, включаемую кнопкой админа. [Миграция 004, права и очереди](executor-registration-subscriptions.md).
