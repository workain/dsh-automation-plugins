# Плагины автоматизации DeepSeek Harness

Два независимых пакета для DeepSeek Harness 0.2.2-rc.5 и Node.js ≥24.9.0:

| Пакет | Назначение |
|---|---|
| [Расширенные расписания](packages/dsh-extended-schedules/) (`@local/dsh-extended-schedules@0.6.0-dev.0`) | Задания с явно выбранным исполнителем, контролируемыми действиями и историей запусков. |
| [Обмен сообщениями между сессиями](packages/dsh-session-messenger/) (`@local/dsh-session-messenger@0.5.11`) | Сообщения между независимыми сессиями одного рабочего пространства, создание пустых сессий и архивирование неактивных. |

## Проверка и упаковка

Для нативных тестов укажите `DSH_INSTALL_DIR` — абсолютный путь **к каталогу пакета `@deepseek-ai/dsh`**, а не к профилю. Нужна совместимая установка с зависимостями. Тестам обмена сообщениями и `page-rights` расписаний нужна ещё `WORKAIN_PLUGINS_DIR` — абсолютный путь копии `workain/dsh-workain-plugins` с identity 0.3.1 или новее. Команды выполняются из корня репозитория:

```sh
export DSH_INSTALL_DIR=/path/to/node_modules/@deepseek-ai/dsh
export WORKAIN_PLUGINS_DIR=/path/to/dsh-workain-plugins
npm --prefix packages/dsh-extended-schedules test
npm --prefix packages/dsh-session-messenger test
npm pack ./packages/dsh-extended-schedules
npm pack ./packages/dsh-session-messenger
```

Архивы устанавливаются по отдельности через менеджер плагинов DSH. Перед установкой расписаний прочитайте [условия совместимости и отката](packages/dsh-extended-schedules/README.md#совместимость-установка-и-откат): пакет заменяет штатную строку провайдера расписаний. Публикация репозитория не изменяет действующий профиль DSH.

## Выпуск

Слияние в основную ветку репозитория само упаковывает пакеты и загружает их в магазин плагинов harness-control; затем администратор раскатывает версию в консоли (Plugins → «Roll out…»). Изменённый пакет без новой версии — ошибка сборки. Нужны переменная репозитория `HC_PLUGIN_STORE_URL` (https) и секрет `HC_PLUGIN_STORE_KEY` в GitHub Environment `plugin-store`, ограниченном основной веткой.
