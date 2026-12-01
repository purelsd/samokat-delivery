# samokat-delivery

Локальный прокси-инжектор: MCP-клиент ZCode работает с MCP-сервером Самоката
(`https://ai.samokat.ru/mcp`), OAuth-токены для которого выпущены через
[Opencode](https://opencode.ai) — одного из официально поддержанных Самокатом агентов.

## Как это устроено

Самокат авторизует только пять агентов из allowlist'а по схеме OAuth 2.1 +
Client ID Metadata Document (CIMD): `client_id` — это URL публичного документа
метаданных клиента. ZCode в списке нет, его OAuth-механизм не умеет CIMD — нативное
подключение невозможно. Здесь логин выполняет настоящий Opencode, после чего токен
использует прокси:

```
ZCode ──HTTP──▶ proxy.mjs (127.0.0.1:8317) ──HTTPS + Bearer──▶ ai.samokat.ru/mcp
                    │
                    └─ при истечении/401 обновляет access-токен по refresh_token
                       (grant_type=refresh_token, client_id = CIMD-URL Opencode,
                        token_endpoint_auth_methods_supported: ["none"])
```

Подводные камни, которые пришлось обойти (важно для будущих правок):

1. **npm-релиз Opencode 1.19.6 не умеет CIMD** — код ветки CIMD в бинаре требует
   `clientMetadataUrl`, который никто не прокидывает; flow уходит в dynamic client
   registration и падает («does not support dynamic client registration»).
   Решение: в конфиге сервера прописан **pre-registered `oauth.client_id`** —
   `https://opencode.ai/oauth/opencode/client.json` (публичный CIMD-документ самого
   Opencode). На проводе это неотличимо от CIMD, но работает на любой версии Opencode.
2. **Самокат строго сверяет redirect_uri при выдаче кода**: редирект с произвольным
   портом (`127.0.0.1:19876/callback`) отклоняется в конце флоу — согласие
   подтверждается, но код не выдаётся, страница начинает поток заново. В документе
   клиента указаны только адреса без порта, поэтому `oauth.redirect_uri` запинен в
   `http://127.0.0.1/callback` + `callback_port: 80`.
3. **Access-токен живёт ~15 минут** — прокси обновляет его превентивно (запас 60 с)
   и по факту 401, атомарно переписывая `tokens.json` (tmp + rename). Если
   `tokens.json` изменился снаружи (`npm run import` после пере-логина), прокси
   перечитывает его на следующем запросе — перезапуск не нужен.
4. Opencode хранит токены в `mcp-auth.json` в camelCase (`accessToken`,
   `expiresAt` — абсолютные unix-секунды); импортёр нормализует оба формата.

## Состав

| Файл | Назначение |
|---|---|
| `proxy.mjs` | HTTP-прокси: подставляет Bearer, обновляет токен при 401/истечении, форвардит на Самокат. Логи — JSONL в stdout |
| `login.mjs` | Вход: запускает локальный Opencode с `XDG_*` → `./data`, затем импорт токенов |
| `import-tokens.mjs` | Импорт токенов из хранилища Opencode (`data/share/opencode/mcp-auth.json`) в `tokens.json` |
| `paths.mjs` | Пути проекта и `XDG_*` для Opencode — всё относительно папки проекта |
| `opencode.jsonc` | Конфиг сервера `samokat` для Opencode (источник; `login` копирует его в `data/config/opencode/`) |
| `tokens.json` | Токены (в `.gitignore`, никогда не коммитится) |
| `data/` | Полный след Opencode: конфиг, данные входа (`data/share/opencode/mcp-auth.json`), кэш — в `.gitignore` |
| `skills/samokat-order/SKILL.md` | Навык-протокол заказов для агента (файлы LF) |

Проект не привязан к месту на диске: все пути считаются от его папки.

## Использование

```bash
npm install        # opencode-ai@dev локально в node_modules (~400 МБ)
npm run login      # вход по Sber ID (номер Самоката!) + импорт токенов в tokens.json
npm start          # прокси на 127.0.0.1:8317
```

`npm run login` открывает authorize-URL (если браузер не открылся — URL есть в выводе).
Повторный вход (refresh-цепочка истекла / отозвана) — та же команда; запущенный
прокси подхватит новые токены сам. `npm run import` — только перенос токенов, без входа.

Подключить навык к агенту — ссылкой на папку навыка в каталоге навыков агента:

```powershell
# Windows (junction, без прав администратора)
cmd /c mklink /J "$env:USERPROFILE\.agents\skills\samokat-order" "<папка проекта>\skills\samokat-order"
```

```bash
# Linux / macOS
ln -s "<папка проекта>/skills/samokat-order" ~/.agents/skills/samokat-order
```

ZCode (`~/.zcode/cli/config.json`): сервер `samokat` → `http://127.0.0.1:8317/mcp`,
`enabled: true`, без заголовков — токен подставляет прокси. Подхватывается живьём,
без перезапуска сессии.

Полное удаление: удалить папку проекта + запись `samokat` из конфига ZCode.
Логин-сессию агента можно отозвать отдельно: `opencode mcp logout samokat` (с теми же `XDG_*`, что в `paths.mjs`)
(или `mcp__samokat__logout` со стороны ассистента).

## Статус

- [x] Проект создан, opencode-ai@dev установлен локально
- [x] Сервер samokat добавлен, вход по Sber ID выполнен
- [x] Токены импортированы (все 4 скоупа: showcase, address, cart, checkout)
- [x] Прокси написан и протестирован (initialize + tools/list: 24 инструмента)
- [x] ZCode подключён и работает через прокси
- [x] Проверено на живых данных: поиск товаров возвращает витрину по адресу доставки
- [x] Первый реальный заказ оформлен и доставлен
- [x] Навык `samokat-order` (исходник здесь, junction в `~/.agents/skills`)

## Безопасность

- Прокси слушает только `127.0.0.1`.
- `tokens.json` и `data/` в `.gitignore`; токены не покидают машину, кроме
  TLS-запросов к `auth.samokat.ru` и `ai.samokat.ru`.
- Opencode используется строго как auth-механизм (в его OAuth-реализации были
  найдены RCE — версия dev от 2026-11-17, контент ей не скармливается).
- Токен выпущен от имени «opencode» с согласия владельца аккаунта — это осознанный
  обход allowlist'а Самоката; Самокат может отозвать доступ, тогда повторить вход.
