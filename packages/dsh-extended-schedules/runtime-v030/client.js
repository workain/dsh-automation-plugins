/* Extended tasks: plain ModuleLoader client; React is the only dependency. */
window.__ModuleLoader__.load({
  id: '@local/dsh-extended-schedules',
  factory: (require) => {
    'use strict';
    const React = require('react');
    const E = React.createElement;
    const NS = 'extended-schedules';
    const en = {
      title: 'Extended tasks', intro: 'Recurring instructions in the current workspace. This page manages Extended tasks.',
      owner: 'Owner session', manualOwner: 'Exact owner session ID (also for sessions beyond the catalog)', choose: 'Choose…', useOwner: 'Use exact owner ID',
      refresh: 'Refresh', retry: 'Retry connection', loading: 'Loading…', empty: 'No tasks on this page.',
      catalogNote: 'Catalogs and pages may be bounded. The Host verifies every exact session ID and workspace scope.',
      newJob: 'Create task', edit: 'Edit', save: 'Save explicitly', close: 'Close form', titleField: 'Title', instruction: 'Instruction',
      rrule: 'Recurrence rule (RRULE)', inactiveNote: 'New tasks are saved inactive. Resume explicitly to enable recurrence.',
      executor: 'Executor', existing: 'Existing session', new: 'New root each run', new_once: 'Reusable new root', subagent: 'Subagent',
      sessionId: 'Executor session ID', parentSessionId: 'Parent session ID', agentPreset: 'Agent preset',
      provider: 'Provider ID', model: 'Model ID', reasoningEffort: 'Reasoning effort (optional)', models: 'Load registered providers/models',
      ownModel: 'Existing sessions retain their own model and request output controls. This task does not override either. A claimed shared turn cannot safely be force-stopped.',
      routeNote: 'Select a provider before fetching models. Choose any registered model by its exact ID; no fallback model is selected.',
      context: 'Context session IDs (whitespace or comma separated)', maxEvents: 'Maximum context events', maxChars: 'Maximum context characters',
      scope: 'Only the same workspace or verified children are allowed. Pasted IDs are verified by the Host.',
      actions: 'Allowed actions', report: 'Report', ping: 'Ping (opt in)', correct: 'Correction (opt in)',
      actionsWarning: 'Pings/corrections are controlled proposals. Session text never grants approvals or user authority.',
      reportSession: 'Report session ID (empty = history only)', wake: 'Wake report target',
      timeoutSeconds: 'Timeout (seconds)', maxSteps: 'Maximum steps', maxOutputTokens: 'Maximum output tokens per request', cooldownSeconds: 'Action cooldown (seconds)',
      limitsNote: 'Time, step and per-request output limits are not a currency or total token budget.',
      limits: 'Host limits', next: 'Next page', first: 'First page', total: 'Total', view: 'Read details', history: 'History',
      pause: 'Pause', resume: 'Resume', run: 'Run now', cancel: 'Cancel active run', delete: 'Delete inactive task',
      runNote: 'Run now may consume paid model tokens. It does not enable recurrence.',
      cancelNote: 'Cancellation of an existing shared session can remove pending work only. Claimed shared work may not be safely interrupted; a timeout does not prove all work stopped.',
      deleteNote: 'Deletion requires an inactive task without a running job. Run history is preserved.',
      confirmRun: 'Confirm run now (may consume tokens)', confirmDelete: 'Confirm deletion; preserve history', back: 'Back',
      active: 'Active', inactive: 'Inactive', revision: 'Revision', nextAt: 'Next occurrence', none: 'None',
      receipt: 'Read receipt', unknown: 'Outcome unknown. Read the receipt using the identical request before starting another write.',
      abandon: 'Abandon receipt (does not cancel or resend)', abandonConfirm: 'Confirm abandon; the original action may still have happened',
      pending: 'Awaiting Host receipt…', completed: 'Host confirmed the operation. This does not imply the run has finished.',
      conflict: 'Revision conflict. Refresh current state, inspect it and explicitly prepare a new action.',
      result: 'Host result', request: 'Exact retained request', operationId: 'Operation ID', unavailable: 'Extended schedules service is unavailable.',
      invalidResult: 'Invalid Host response; success cannot be confirmed.', error: 'Error', details: 'Authoritative details',
      historyEmpty: 'No runs on this page.', status: 'Status', startedAt: 'Started', finishedAt: 'Finished', output: 'Output', reason: 'Reason', disposition: 'Cancellation disposition',
      reserved: 'Accepted (reserved, not completed)', starting: 'Starting (not completed)', timed_out: 'Timed out', accepted: 'Accepted (not completed)', running: 'Running', timeout: 'Timed out', cancelled: 'Cancelled', failed: 'Failed',
      succeeded: 'Succeeded', completedRun: 'Completed', queued: 'Queued', unknownStatus: 'Unknown',
      validation: 'Fill required fields, select at least one action, and use whole numbers within the displayed limits (at most 32 context sessions).',
      activeEdit: 'Recurrence state is changed with Pause / Resume after saving.', readError: 'Could not refresh authoritative state.',
      resolveFirst: 'Resolve or explicitly abandon the retained write first.', operation: 'Operation',
      retained: 'Receipt is retained while this plugin is mounted, including when this settings page is closed. Keep it open across reconnects; a full app reload loses this in-memory receipt.',
      extended: 'Extended', associated: 'Associated extended tasks', manage: 'Manage owner’s tasks', dismiss: 'Close', paused: 'Paused',
      waiting: 'Due, but its session is busy with another task. It starts as soon as that run is over.',
      refused: 'Not done: the Host refused this, and nothing was changed.',
      sessionGone: 'Not done: a session that this task uses is archived or gone. That can be its own session, the one it runs in, its report session or one it reads. Bring it back or change the task.',
      startsFailed: 'The last 3 starts of this task failed. Its history says why.',
      sessionBusy: 'Not started: the session is busy with another task. Try again when that run is over.',
      denied: 'Not done: you may not do this here. Starting, changing or resuming a task needs the right to write in every session it uses.',
      restricted: 'You may not start, change or resume this task, because it uses a session that you may not use.',
      refused_setterUnknown: 'Refused: it is not known who set this task, or somebody who does not belong to the organization wrote when it was set. Create the task again.',
      refused_setterGone: 'Refused: somebody who set this task was stopped or no longer belongs to the organization. A person who may use its sessions creates the task again.',
      refused_roleUnknown: 'Refused: this Host does not know the current role of somebody who set this task. That person opens DSH once.',
      refused_noRight: 'Refused: somebody who set this task may not read a session that it uses, or may not read the session that gets the report and write in it. A person who may do all of this creates the task again.',
      refused_sessionGone: 'Refused: a session that this task uses was archived, moved or deleted. Change the sessions of the task, or delete it.',
      refused_unchecked: 'Refused: this Host could not check the rights of the people who set this task. If this happens again, tell the administrator.',
      withheld: 'Details are not shown, because this run used a session that you may not read.',
      cut_continues: 'The previous run was interrupted, because the Host or the plugin stopped. It is not repeated; the task goes on at its next due time.',
      cut_off: 'The previous run was interrupted, because the Host or the plugin stopped. It is not repeated; the task is off.',
      cut_paused: 'Paused, because the Host or the plugin stopped during three runs in a row. Check the history before you resume the task.',
      cut_older: 'Paused by an earlier version of the plugin, because the Host or the plugin stopped during a run. Check the history before you resume the task.',
      nativeUnknown: 'Native clock state is unavailable; the extended sidebar mark is hidden.',
    };
    const ru = {
      title: 'Расширенные задачи', intro: 'Повторяющиеся инструкции в текущем рабочем пространстве. Здесь управляются расширенные задачи.',
      owner: 'Сессия владельца', manualOwner: 'Точный ID сессии владельца (в том числе вне каталога)', choose: 'Выберите…', useOwner: 'Выбрать точный ID владельца',
      refresh: 'Обновить', retry: 'Повторить подключение', loading: 'Загрузка…', empty: 'На этой странице задач нет.',
      catalogNote: 'Каталоги и страницы могут быть ограничены. Host проверяет точные ID сессий и принадлежность пространству.',
      newJob: 'Создать задачу', edit: 'Редактировать', save: 'Сохранить явно', close: 'Закрыть форму', titleField: 'Название', instruction: 'Инструкция',
      rrule: 'Правило повторения (RRULE)', inactiveNote: 'Новые задачи сохраняются выключенными. Включите повторение отдельным действием.',
      executor: 'Исполнитель', existing: 'Существующая сессия', new: 'Новая корневая сессия на каждый запуск', new_once: 'Переиспользуемая новая сессия', subagent: 'Субагент',
      sessionId: 'ID сессии исполнителя', parentSessionId: 'ID родительской сессии', agentPreset: 'Пресет агента',
      provider: 'ID провайдера', model: 'ID модели', reasoningEffort: 'Уровень рассуждения (необязательно)', models: 'Загрузить доступных провайдеров / модели',
      ownModel: 'Существующая сессия сохраняет свою модель и лимит вывода на запрос: задание их не меняет. Уже начатый общий ход нельзя безопасно остановить принудительно.',
      routeNote: 'Перед загрузкой моделей выберите провайдера. Можно выбрать любую зарегистрированную модель по точному ID; модель по умолчанию не подставляется.',
      context: 'ID сессий контекста (через пробел или запятую)', maxEvents: 'Максимум событий контекста', maxChars: 'Максимум символов контекста',
      scope: 'Разрешены только текущее пространство и проверенные дочерние сессии. Host проверяет вставленные ID.',
      actions: 'Разрешённые действия', report: 'Отчёт', ping: 'Пинг (явное согласие)', correct: 'Коррекция (явное согласие)',
      actionsWarning: 'Пинги и коррекции — контролируемые предложения. Текст сессии не даёт разрешений или полномочий пользователя.',
      reportSession: 'ID сессии отчёта (пусто = только история)', wake: 'Пробуждать получателя отчёта',
      timeoutSeconds: 'Тайм-аут (секунды)', maxSteps: 'Максимум шагов', maxOutputTokens: 'Максимум выходных токенов на запрос', cooldownSeconds: 'Интервал между действиями (секунды)',
      limitsNote: 'Ограничения времени, шагов и вывода на запрос не являются лимитом денег или суммарных токенов.',
      limits: 'Ограничения Host', next: 'Следующая страница', first: 'Первая страница', total: 'Всего', view: 'Прочитать детали', history: 'История',
      pause: 'Приостановить', resume: 'Включить повторение', run: 'Запустить сейчас', cancel: 'Отменить активный запуск', delete: 'Удалить выключенную задачу',
      runNote: 'Запуск сейчас может расходовать платные токены модели. Повторение при этом не включается.',
      cancelNote: 'В общей существующей сессии отмена удаляет только ожидающую работу. Уже принятую работу не всегда можно безопасно прервать; тайм-аут не доказывает остановку всей работы.',
      deleteNote: 'Удаление доступно только выключенной задаче без активного запуска. История сохраняется.',
      confirmRun: 'Подтвердить запуск (возможен расход токенов)', confirmDelete: 'Подтвердить удаление с сохранением истории', back: 'Назад',
      active: 'Включена', inactive: 'Выключена', revision: 'Ревизия', nextAt: 'Следующий запуск', none: 'Нет',
      receipt: 'Проверить результат', unknown: 'Результат неизвестен. Проверьте результат тем же запросом перед новой записью.',
      abandon: 'Отказаться от проверки (без отмены и повтора)', abandonConfirm: 'Подтвердить отказ; исходное действие могло выполниться',
      pending: 'Ожидается подтверждение Host…', completed: 'Host подтвердил операцию. Это не означает завершение запуска.',
      conflict: 'Конфликт ревизий. Обновите состояние, проверьте его и явно подготовьте новое действие.',
      result: 'Результат Host', request: 'Точный сохранённый запрос', operationId: 'ID операции', unavailable: 'Сервис расширенных задач недоступен.',
      invalidResult: 'Некорректный ответ Host; успех не подтверждён.', error: 'Ошибка', details: 'Актуальные детали',
      historyEmpty: 'На этой странице запусков нет.', status: 'Статус', startedAt: 'Начало', finishedAt: 'Завершение', output: 'Вывод', reason: 'Причина', disposition: 'Результат отмены',
      reserved: 'Принят (зарезервирован, ещё не завершён)', starting: 'Запускается (ещё не завершён)', timed_out: 'Тайм-аут', accepted: 'Принят (ещё не завершён)', running: 'Выполняется', timeout: 'Тайм-аут', cancelled: 'Отменён', failed: 'Ошибка',
      succeeded: 'Успешно', completedRun: 'Завершён', queued: 'В очереди', unknownStatus: 'Неизвестен',
      validation: 'Заполните обязательные поля, выберите хотя бы одно действие и укажите целые числа в показанных пределах (не более 32 сессий контекста).',
      activeEdit: 'Повторение меняется кнопками «Приостановить» / «Включить» после сохранения.', readError: 'Не удалось обновить актуальное состояние.',
      resolveFirst: 'Сначала проверьте сохранённую запись или явно откажитесь от проверки.', operation: 'Операция',
      retained: 'Запрос хранится в памяти, пока плагин подключён, в том числе после закрытия настроек. Сохраняйте страницу при переподключении; полная перезагрузка приложения теряет запрос.',
      extended: 'Расширенные', associated: 'Связанные расширенные задачи', manage: 'Управлять задачами владельца', dismiss: 'Закрыть', paused: 'Приостановлена',
      waiting: 'Срок наступил, но сессия занята другой задачей. Эта запустится, как только тот запуск закончится.',
      refused: 'Не выполнено: Host отказал, ничего не изменено.',
      sessionGone: 'Не выполнено: сессия, которую использует это задание, в архиве или удалена. Это может быть его собственная сессия, сессия, где оно выполняется, сессия отчёта или та, которую оно читает. Верните её или измените задание.',
      startsFailed: 'Последние 3 запуска этого задания не удалось начать. Причина указана в его истории.',
      sessionBusy: 'Не запущено: сессия занята другой задачей. Попробуйте снова, когда тот запуск закончится.',
      denied: 'Не выполнено: здесь у вас нет на это прав. Чтобы запустить, изменить или включить задание, нужно право писать во все сессии, которые оно использует.',
      restricted: 'Вы не можете запустить, изменить или включить это задание: оно использует сессию, которая вам недоступна.',
      refused_setterUnknown: 'Отклонено: неизвестно, кто настроил задание, или при настройке писал кто-то не из организации. Создайте задание заново.',
      refused_setterGone: 'Отклонено: кто-то из настроивших задание остановлен или больше не состоит в организации. Задание заново создаёт человек, которому доступны его сессии.',
      refused_roleUnknown: 'Отклонено: хост не знает текущую роль кого-то из настроивших задание. Этому человеку нужно один раз открыть DSH.',
      refused_noRight: 'Отклонено: кому-то из настроивших задание нельзя читать сессию, которую оно использует, либо читать сессию отчёта и писать в неё. Задание заново создаёт человек, которому всё это можно.',
      refused_sessionGone: 'Отклонено: сессия, которую использует задание, архивирована, перемещена или удалена. Измените сессии задания или удалите его.',
      refused_unchecked: 'Отклонено: хост не смог проверить права людей, которые настроили задание. Если это повторится, сообщите администратору.',
      withheld: 'Подробности не показаны: этот запуск использовал сессию, которую вам нельзя читать.',
      cut_continues: 'Предыдущий запуск прерван: Host или плагин остановился. Он не повторяется; задание продолжится в следующий срок.',
      cut_off: 'Предыдущий запуск прерван: Host или плагин остановился. Он не повторяется; задание выключено.',
      cut_paused: 'Приостановлена: Host или плагин останавливался во время трёх запусков подряд. Перед включением проверьте историю.',
      cut_older: 'Приостановлена прежней версией плагина: Host или плагин остановился во время запуска. Перед включением проверьте историю.',
      nativeUnknown: 'Состояние штатных часов недоступно; расширенная отметка в дереве скрыта.',
    };
    // A Standard Schema string codec needs no schema library dependency.
    const stringSchema = { '~standard': { version: 1, vendor: NS, validate: value =>
      typeof value === 'string' ? { value } : { issues: [{ message: 'Expected string' }] } } };
    const contribution = {
      package: '@local/dsh-extended-schedules',
      descriptors: [{
        id: '@local/dsh-extended-schedules#extendedSchedules/invoke',
        service: 'extendedSchedules', namespace: 'extendedSchedules', method: 'invoke',
        invocation: { kind: 'direct' },
        parameters: [{ name: 'payload', wire: 'payload', source: 'json',
          codec: { mode: 'strict', typeSymbol: '@local/dsh-extended-schedules#Payload', create: () => stringSchema } }],
        result: { mode: 'src-json' },
      }],
    };
    const message = error => error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
    const ids = value => [...new Set(value.split(/[\s,]+/).filter(Boolean))];
    const pretty = value => JSON.stringify(value, null, 2);
    const bounds = { maxEvents: [1, 100], maxChars: [1000, 24000], timeoutSeconds: [30, 3600], maxSteps: [1, 50], maxOutputTokens: [128, 8192], cooldownSeconds: [60, 3600] };
    function fresh() {
      return { title: '', instruction: '', rrule: '', kind: 'existing', sessionId: '', parentSessionId: '',
        agentPreset: 'extended-schedule-worker', provider: '', model: '', reasoningEffort: '', contextIds: '', maxEvents: 40, maxChars: 12000,
        actions: ['report'], reportSession: '', wake: true, timeoutSeconds: 300, maxSteps: 10, maxOutputTokens: 1024, cooldownSeconds: 300 };
    }
    function fromJob(job) {
      return { title: job.title, instruction: job.instruction, rrule: job.rrule, kind: job.executor.kind,
        sessionId: job.executor.sessionId || '', parentSessionId: job.executor.parentSessionId || '',
        agentPreset: job.executor.agentPreset || '', provider: job.executor.provider || '', model: job.executor.model || '',
        reasoningEffort: job.executor.reasoningEffort || '', contextIds: job.context.sessionIds.join('\n'),
        maxEvents: job.context.maxEvents, maxChars: job.context.maxChars, actions: job.actions.slice(),
        reportSession: job.report.sessionId || '', wake: job.report.wake, ...job.limits, maxOutputTokens: job.limits.maxOutputTokens ?? 1024 };
    }
    function specOf(form) {
      const executor = form.kind === 'existing' ? { kind: form.kind, sessionId: form.sessionId.trim() }
        : { kind: form.kind, ...(form.kind === 'subagent' ? { parentSessionId: form.parentSessionId.trim() } : { agentPreset: form.agentPreset.trim() }),
          provider: form.provider.trim(), model: form.model.trim(), ...(form.reasoningEffort.trim() ? { reasoningEffort: form.reasoningEffort.trim() } : {}) };
      const limits = Object.fromEntries(['timeoutSeconds', 'maxSteps', 'maxOutputTokens', 'cooldownSeconds'].map(key => [key, Number(form[key])]));
      if (form.kind === 'existing') limits.maxOutputTokens = null;
      for (const key of Object.keys(bounds)) {
        if (key === 'maxOutputTokens' && form.kind === 'existing') continue;
        const value = Number(form[key]);
        if (!Number.isInteger(value) || value < bounds[key][0] || value > bounds[key][1]) throw new Error('validation');
      }
      if (!form.title.trim() || !form.instruction.trim() || !form.rrule.trim() || !form.actions.length || ids(form.contextIds).length > 32
        || (form.kind === 'existing' ? !executor.sessionId : !executor.provider || !executor.model
          || (form.kind === 'subagent' ? !executor.parentSessionId : !executor.agentPreset))) throw new Error('validation');
      return { title: form.title.trim(), instruction: form.instruction, rrule: form.rrule.trim(), executor,
        context: { sessionIds: ids(form.contextIds), maxEvents: Number(form.maxEvents), maxChars: Number(form.maxChars) },
        actions: form.actions, report: { ...(form.reportSession.trim() ? { sessionId: form.reportSession.trim() } : {}), wake: form.wake }, limits };
    }
    function validateRead(operation, result) {
      const job = value => value && typeof value.id === 'string' && typeof value.title === 'string'
        && typeof value.instruction === 'string' && typeof value.rrule === 'string' && typeof value.active === 'boolean'
        && Number.isInteger(value.revision) && value.executor && value.context && Array.isArray(value.context.sessionIds)
        && Array.isArray(value.actions) && value.report && value.limits;
      const pages = key => Array.isArray(result[key]) && Number.isInteger(result.total)
        && (result.nextOffset === null || result.nextOffset === undefined || Number.isInteger(result.nextOffset));
      const valid = operation === 'bootstrap' ? Array.isArray(result.workspaces) && result.workspaces.every(workspace =>
        typeof workspace.id === 'string' && Array.isArray(workspace.sessions) && workspace.sessions.every(session => typeof session.sessionId === 'string')) && result.limits && result.nativeClock && result.nativeClock.extended === true
        : operation === 'catalog' ? Array.isArray(result.items) && result.items.every(item => item
          && typeof item.id === 'string' && item.id.length > 0 && typeof item.title === 'string'
          && typeof item.ownerSessionId === 'string' && item.ownerSessionId.length > 0
          && Array.isArray(item.sessionIds) && item.sessionIds.every(id => typeof id === 'string' && id.length > 0)
          && item.sessionIds.includes(item.ownerSessionId) && typeof item.active === 'boolean'
          && (item.nextAt === null || typeof item.nextAt === 'number' && Number.isFinite(item.nextAt))
          && Number.isSafeInteger(item.revision) && item.revision > 0
          && ['existing', 'new', 'new_once', 'subagent'].includes(item.executorKind)
          && (item.provider === null || typeof item.provider === 'string') && (item.model === null || typeof item.model === 'string')
          && ['running', 'active', 'paused'].includes(item.status) && (item.lastIssue === null || typeof item.lastIssue === 'string'))
        : operation === 'list' ? pages('jobs') && result.jobs.every(job)
        : operation === 'view' ? job(result.job)
        : operation === 'history' ? pages('runs') && result.runs.every(run => run && typeof run.id === 'string' && typeof run.status === 'string')
        : operation === 'models' ? Array.isArray(result.providers) && result.providers.every(provider => typeof provider.id === 'string')
          && (result.models === undefined || Array.isArray(result.models) && result.models.every(model => typeof model.id === 'string'))
        : false;
      if (!valid) throw new Error('invalidResult');
      return result;
    }
    /** Refusals that the page words itself; any other is shown as the Host sent it. */
    const REFUSALS = Object.assign(Object.create(null), { 'access-denied': 'denied', 'job-not-found': 'denied', 'session-busy-with-another-task': 'sessionBusy',
      'owner-archived': 'sessionGone', 'session-archived': 'sessionGone', 'session-unavailable': 'sessionGone', 'session-not-in-authorized-workspace-or-tree': 'sessionGone' });
    const worded = receipt => receipt.error === 'conflict' || Object.values(REFUSALS).includes(receipt.error);
    function createBridge(ctx) {
      let state = { ready: false, connectionError: '', receipt: null, version: 0 };
      let alive = true, mountFlight = null, disposeRemote = null;
      const listeners = new Set();
      const publish = patch => { if (alive) { state = { ...state, ...patch }; listeners.forEach(fn => fn()); } };
      const invoke = async text => {
        if (!state.ready) throw new Error('unavailable');
        const service = ctx.get('remote.extendedSchedules');
        if (!service || typeof service.invoke !== 'function') throw new Error('unavailable');
        const envelope = await service.invoke(text);
        if (!envelope || envelope.ok !== true) {
          const error = new Error(message(envelope && envelope.error) || 'unavailable');
          error.code = envelope && envelope.error && envelope.error.code;
          error.hostMessage = envelope && envelope.error && envelope.error.message;
          error.refused = Boolean(envelope && envelope.error && envelope.error.details && envelope.error.details.refused === true);
          throw error;
        }
        if (typeof envelope.value !== 'string') throw new Error('invalidResult');
        const result = JSON.parse(envelope.value);
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('invalidResult');
        return result;
      };
      const bridge = {
        subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, getSnapshot: () => state,
        async connect() {
          if (!alive || state.ready) return;
          if (mountFlight) return mountFlight;
          publish({ connectionError: '' });
          mountFlight = (async () => {
            try {
              const dispose = await ctx.remote.$mount(contribution);
              if (!alive) { await dispose(); return; }
              disposeRemote = dispose;
              publish({ ready: true });
            } catch (error) { publish({ connectionError: message(error) }); }
            finally { mountFlight = null; }
          })();
          return mountFlight;
        },
        read: async (operation, ownerSessionId, args = {}) => validateRead(operation, await invoke(JSON.stringify({ operation, ...(ownerSessionId ? { ownerSessionId } : {}), args }))),
        async write(operation, ownerSessionId, args) {
          if (state.receipt && state.receipt.locked) throw new Error('resolveFirst');
          if (!globalThis.crypto || typeof globalThis.crypto.randomUUID !== 'function') throw new Error('unavailable');
          const operationId = globalThis.crypto.randomUUID();
          const request = { operation, ownerSessionId, args: { ...args, operationId } };
          // The serialized bytes are retained independently of the form/slot mount.
          publish({ receipt: { text: JSON.stringify(request), request, busy: false, locked: true, result: null, error: '' } });
          return bridge.receipt(true);
        },
        async receipt(first = false) {
          const retained = state.receipt;
          if (!retained || retained.busy || !retained.locked) return;
          publish({ receipt: { ...retained, busy: true, error: '' } });
          try {
            const result = await invoke(retained.text);
            if (result.status !== 'completed' && result.status !== 'unknown') throw new Error('invalidResult');
            publish({ receipt: { ...retained, busy: false, locked: result.status !== 'completed', result, error: '' }, version: state.version + 1 });
          } catch (error) {
            // Only an explicit revision rejection is known not to have applied.
            const conflict = ['revision-conflict-refresh-required', 'revision-conflict', 'revision_conflict'].includes(error.code)
              || error.hostMessage === 'Extended schedules: revision-conflict-refresh-required'
              || error.message === 'Extended schedules: revision-conflict-refresh-required';
            // The Host refuses before it writes. On a repeated request the first one may still have applied.
            const refused = first === true && error.refused === true;
            const known = refused && REFUSALS[String(error.hostMessage).replace('Extended schedules: ', '')];
            publish({ receipt: { ...retained, busy: false, locked: !conflict && !refused, refused, result: null,
              error: conflict ? 'conflict' : known || message(error) }, version: state.version + 1 });
          }
        },
        abandon() { if (state.receipt && !state.receipt.busy) publish({ receipt: null, version: state.version + 1 }); },
        async dispose() {
          alive = false;
          listeners.clear();
          if (mountFlight) await mountFlight;
          if (disposeRemote) { const dispose = disposeRemote; disposeRemote = null; await dispose(); }
        },
      };
      return bridge;
    }
    // One ambient source per plugin mount; no per-row requests or timers.
    function createAmbient(ctx, bridge) {
      let state = { items: [], native: null, loading: true, error: '' };
      let alive = false, flight = null, queued = false, epoch = 0;
      const listeners = new Set();
      const publish = patch => { if (alive) { state = { ...state, ...patch }; listeners.forEach(fn => fn()); } };
      const store = {
        subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, getSnapshot: () => state,
        refresh() {
          if (!alive || !bridge.getSnapshot().ready) return Promise.resolve();
          if (flight) { epoch++; queued = true; return flight; }
          const token = epoch;
          publish({ loading: true, error: '' });
          flight = (async () => {
            const results = await Promise.allSettled([bridge.read('catalog'), (async () => {
              const service = ctx.get('remote.schedule');
              if (!service || typeof service.catalog !== 'function') throw new Error('unavailable');
              const result = await service.catalog();
              if (!result || result.ok !== true || !Array.isArray(result.value) || !result.value.every(row => row && typeof row.status === 'string'
                && Array.isArray(row.involvedSessionIds) && row.involvedSessionIds.every(id => typeof id === 'string')
                && row.target && typeof row.target.kind === 'string'
                && (row.target.kind === 'new' || typeof row.target.sessionId === 'string'))) throw new Error('invalidResult');
              return result.value;
            })()]);
            if (!alive || token !== epoch) return;
            const [extended, native] = results;
            publish({ loading: false, items: extended.status === 'fulfilled' ? extended.value.items : [],
              error: extended.status === 'rejected' ? message(extended.reason) : '',
              // An unknown native catalog is NOT an authoritative empty catalog.
              native: native.status === 'fulfilled' ? native.value : null });
          })().finally(() => { flight = null; if (alive && queued) { queued = false; store.refresh(); } });
          return flight;
        },
        start() {
          alive = true;
          let seen = bridge.getSnapshot();
          const offBridge = bridge.subscribe(() => {
            const next = bridge.getSnapshot();
            if (next.ready !== seen.ready || next.version !== seen.version) { seen = next; store.refresh(); }
          });
          const offChanged = ctx.remote.$on('schedule/changed', () => store.refresh());
          const offReset = ctx.on('connection/reset', () => {
            epoch++; publish({ items: [], native: null, loading: true, error: '' }); store.refresh();
          });
          store.refresh();
          return () => { alive = false; epoch++; queued = false; offBridge(); offChanged(); offReset(); listeners.clear(); };
        },
      };
      return store;
    }
    const styles = `
.es-page{color:var(--dsw-alias-label-primary);padding:20px;max-width:1100px;margin:auto;font:inherit;overflow-wrap:anywhere}
.es-page *{box-sizing:border-box}.es-page h2,.es-page h3{margin:0 0 12px}.es-page p{line-height:1.5}
.es-page input,.es-page select,.es-page textarea,.es-page button{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);padding:8px}
.es-page textarea{min-height:90px;resize:vertical}.es-page input:not([type=checkbox]),.es-page select,.es-page textarea{width:100%}
.es-page button{cursor:pointer;min-height:36px}.es-page button:hover{background:var(--dsw-alias-interactive-bg-hover)}.es-page :disabled{opacity:.55;cursor:default}
.es-page :focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.es-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:12px}.es-field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px}
.es-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.es-card,.es-page fieldset{border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);padding:16px;margin:16px 0;min-width:0}
.es-page fieldset{margin:0 0 16px}.es-page legend{padding:0 6px}.es-page pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:360px;overflow:auto;background:var(--dsw-alias-bg-layer-2);padding:12px}
.es-muted{color:var(--dsw-alias-label-secondary)}.es-chip{padding:4px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm)}
.es-page label:has(input[type=checkbox]){display:flex;gap:8px;align-items:center}.es-page [role=alert]{border-inline-start:3px solid var(--dsw-alias-brand-primary);padding:8px}
`;
    const ambientStyles = `
.es-clock-button,.es-dialog button{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);padding:6px 8px;cursor:pointer}
.es-clock-button{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}.es-clock-button:focus-visible,.es-dialog :focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.es-dialog{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);width:min(1100px,94vw);max-height:90vh;padding:16px;overflow:auto;font:inherit;overflow-wrap:anywhere}
.es-dialog-top{display:flex;justify-content:space-between;gap:12px;align-items:center}.es-dialog h2{margin:0}.es-ambient-task{margin-block:8px;overflow-wrap:anywhere}.es-ambient-task small{display:block;color:var(--dsw-alias-label-secondary)}.es-extended-hover{font:inherit;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}.es-extended-mark{display:inline-flex;color:var(--dsw-alias-label-secondary)}
`;
    function Clock() {
      return E('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'aria-hidden': true },
        E('circle', { cx: 8, cy: 8, r: 6 }), E('path', { d: 'M8 4v4l3 2' }));
    }
    function useAmbient(store, locale) {
      React.useSyncExternalStore(React.useCallback(fn => locale.subscribe(fn), [locale]), React.useCallback(() => locale.getSnapshot(), [locale]));
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot);
    }
    const associated = (state, sessionId) => state.items.filter(item => item.sessionIds.includes(sessionId));
    const ticking = item => item.active || item.status === 'running';
    function taskSummary(item, t) {
      const next = item.nextAt === null ? t('none') : new Date(item.nextAt).toLocaleString();
      return t('status') + ': ' + t(item.status) + ' · ' + t('model') + ': '
        + (item.model ? (item.provider ? item.provider + ' / ' : '') + item.model : t('existing')) + ' · ' + t('nextAt') + ': ' + next;
    }
    /** Why the Host refused a run, in the reader's language. */
    function refused(item, t) {
      const key = 'refused_' + String(item.refusal).replace(/-./g, part => part[1].toUpperCase());
      return Object.hasOwn(en, key) ? t(key) : null;
    }
    /** A refusal or the interruption in the reader's language; any other issue as the Host worded it. */
    function issue(item, t) {
      if (refused(item, t)) return refused(item, t);
      const cut = item.interruption, key = cut && 'cut_' + cut.kind;
      if (item.lastIssue === en.startsFailed) return t('startsFailed');
      if (!cut || !Object.hasOwn(en, key)) return item.lastIssue || null;
      return t(key) + ' ' + cut.runId + ', ' + t('startedAt') + ': ' + new Date(cut.startedAt).toLocaleString();
    }
    function AmbientTasks({ items, t, onOwner, locked }) {
      return E('div', null, ...items.map(item => E('div', { className: 'es-ambient-task', key: item.id },
        E('strong', null, item.title), E('small', null, taskSummary(item, t)),
        item.waiting ? E('small', null, t('waiting')) : null,
        E('small', null, t('owner'), ': ', item.ownerSessionId),
        issue(item, t) ? E('small', null, issue(item, t)) : null,
        onOwner ? E('button', { type: 'button', disabled: locked, onClick: () => onOwner(item.ownerSessionId) }, t('manage')) : null)));
    }
    function ExtendedMark({ sessionId, ambient, locale, t: injectedT }) {
      const state = useAmbient(ambient, locale), t = injectedT || locale.bind(NS);
      const items = associated(state, sessionId).filter(ticking);
      // Native owns its clock and action shape. Hide ours until native absence is known.
      const nativePresent = state.native === null || state.native.some(task => task.status === 'active'
        && (task.involvedSessionIds.includes(sessionId) || task.target.sessionId === sessionId
          || task.target.kind === 'new' && task.lastDelivery && task.lastDelivery.targetSessionId === sessionId));
      if (!items.length || nativePresent) return null;
      return E('span', { className: 'es-extended-mark', role: 'img', 'aria-label': t('associated') + ': ' + items.length,
        title: t('associated') + ': ' + items.map(item => item.title).join(', '), onClick: event => event.stopPropagation() },
        E('style', null, ambientStyles), E(Clock));
    }
    function ExtendedHover({ sessionId, ambient, locale, t: injectedT }) {
      const state = useAmbient(ambient, locale), t = injectedT || locale.bind(NS);
      const items = associated(state, sessionId).filter(ticking);
      if (!items.length) return null;
      return E('section', { className: 'es-extended-hover', 'aria-label': t('associated') },
        E('style', null, ambientStyles), E('strong', null, t('associated')), E(AmbientTasks, { items, t }));
    }
    function ExtendedDialog({ bridge, ambient, locale, sessionId, initialOwner, onClose, onError, opener }) {
      const state = useAmbient(ambient, locale), t = locale.bind(NS);
      const b = React.useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
      const dialog = React.useRef(null), [owner, setOwner] = React.useState(initialOwner);
      const titleId = React.useId();
      React.useLayoutEffect(() => {
        const node = dialog.current;
        try { node.showModal(); } catch (err) { onError(message(err)); onClose(); }
        return () => { if (node.open) node.close(); if (opener && opener.isConnected) opener.focus(); };
      }, [opener]);
      const locked = Boolean(b.receipt && b.receipt.locked);
      const pageOwner = locked ? b.receipt.request.ownerSessionId : owner;
      return E('dialog', { ref: dialog, className: 'es-dialog', 'aria-labelledby': titleId,
        onCancel: event => event.stopPropagation(), onClose,
        onClick: event => event.stopPropagation(), onKeyDown: event => { if (event.key === 'Escape') event.stopPropagation(); } },
        E('style', null, ambientStyles), E('div', { className: 'es-dialog-top' }, E('h2', { id: titleId }, t('title')),
          E('button', { type: 'button', autoFocus: true, onClick: () => dialog.current.close() }, t('dismiss'))),
        E('h3', null, t('associated')),
        state.loading ? E('p', { role: 'status' }, t('loading')) : null,
        state.error ? E('p', { role: 'alert' }, t('readError'), ' ', state.error) : null,
        !state.loading && !state.error && !associated(state, sessionId).length ? E('p', null, t('empty')) : null,
        state.native === null ? E('p', { className: 'es-muted' }, t('nativeUnknown')) : null,
        E('button', { type: 'button', disabled: state.loading, onClick: () => { bridge.connect(); ambient.refresh(); } }, t('refresh')),
        E(AmbientTasks, { items: associated(state, sessionId), t, onOwner: setOwner, locked }),
        E(Page, { key: pageOwner, bridge, locale, initialOwner: pageOwner }));
    }
    function ExtendedHeader({ sessionId, bridge, ambient, locale, t: injectedT }) {
      const state = useAmbient(ambient, locale), t = injectedT || locale.bind(NS);
      const [opened, setOpened] = React.useState(null), [dialogError,setDialogError]=React.useState('');
      const items = associated(state, sessionId);
      return E(React.Fragment, null, E('style', null, ambientStyles),
        E('button', { type: 'button', className: 'es-clock-button', 'aria-haspopup': 'dialog',
          title: t('associated') + (items.length ? '\n' + items.map(item => item.title + ' · ' + taskSummary(item, t)).join('\n') : ''),
          onClick: event => { setDialogError('');setOpened({ opener: event.currentTarget, owner: items.length ? items[0].ownerSessionId : sessionId }); } },
          E(Clock), t('extended'), ' · ', state.loading ? '…' : state.error ? '!' : String(items.length)),
        opened ? E(ExtendedDialog, { bridge, ambient, locale, sessionId, initialOwner: opened.owner,
          opener: opened.opener, onClose: () => setOpened(null), onError:setDialogError }) : null,
        dialogError ? E('span',{role:'alert'},dialogError) : null);
    }
    // These component functions are created once by the module factory, never in apply/render.
    function Field({ label, children }) { return E('label', { className: 'es-field' }, E('span', null, label), children); }
    function Page({ bridge, locale, initialOwner = '', t: injectedT }) {
      React.useSyncExternalStore(React.useCallback(fn => locale.subscribe(fn), [locale]), React.useCallback(() => locale.getSnapshot(), [locale]));
      const t = injectedT || locale.bind(NS);
      const b = React.useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
      const [owner, setOwner] = React.useState(() => { const receipt = bridge.getSnapshot().receipt; return receipt && receipt.locked ? receipt.request.ownerSessionId : initialOwner; });
      const [ownerDraft, setOwnerDraft] = React.useState(owner);
      const listId = React.useId();
      const [bootstrap, setBootstrap] = React.useState(null);
      const [page, setPage] = React.useState(null), [offset, setOffset] = React.useState(0);
      const [detail, setDetail] = React.useState(null), [history, setHistory] = React.useState(null);
      const [form, setForm] = React.useState(null), [editing, setEditing] = React.useState(null);
      const [catalog, setCatalog] = React.useState({ providers: [], models: [] });
      const [loading, setLoading] = React.useState(false), [error, setError] = React.useState('');
      const [confirmation, setConfirmation] = React.useState(null), [abandon, setAbandon] = React.useState(false);
      const alive = React.useRef(false), generation = React.useRef(0), busyRead = React.useRef(false), queuedRead = React.useRef(null);
      const locked = Boolean(b.receipt && b.receipt.locked);
      const busy = locked || loading;
      const localError = err => { const value = message(err); return Object.hasOwn(en, value) ? t(value) : value; };
      React.useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; queuedRead.current = null; }; }, []);
      const read = React.useCallback(async function runRead(task) {
        if (busyRead.current) { queuedRead.current = task; return; }
        busyRead.current = true;
        const token = generation.current;
        setLoading(true); setError('');
        try {
          const commit = await task();
          if (alive.current && token === generation.current) commit();
        } catch (err) { if (alive.current && token === generation.current) setError(message(err)); }
        finally {
          busyRead.current = false;
          const queued = queuedRead.current; queuedRead.current = null;
          if (alive.current) { if (queued) runRead(queued); else setLoading(false); }
        }
      }, []);
      const refresh = React.useCallback(() => read(async () => {
        const retained = bridge.getSnapshot().receipt;
        const deleted = retained && !retained.locked && retained.result && retained.request.operation === 'delete' ? retained.request.args.id : null;
        const tasks = [bridge.read('bootstrap'), owner ? bridge.read('list', owner, { offset, limit: 20 }) : Promise.resolve(null),
          owner && detail && detail.job.id !== deleted ? bridge.read('view', owner, { id: detail.job.id }) : Promise.resolve(null),
          owner && history ? bridge.read('history', owner, { id: history.id, offset: history.offset, limit: 20 }) : Promise.resolve(null)];
        const results = await Promise.allSettled(tasks);
        return () => {
          const [boot, jobs, viewed, runs] = results;
          if (boot.status === 'fulfilled') setBootstrap(boot.value);
          if (jobs.status === 'fulfilled') setPage(jobs.value); else setPage(null);
          if (viewed.status === 'fulfilled') setDetail(viewed.value); else setDetail(null);
          if (runs.status === 'fulfilled' && runs.value) setHistory({ ...runs.value, id: history.id, offset: history.offset });
          else if (runs.status === 'rejected') setHistory(null);
          const failure = results.find(result => result.status === 'rejected');
          if (failure) setError(message(failure.reason));
        };
      }), [bridge, owner, offset, detail && detail.job.id, history && history.id, history && history.offset, read]);
      // No timers/subscriptions to job activity. Only initial reads and explicit action invalidation.
      React.useEffect(() => {
        if (b.ready) refresh();
        const receipt = b.receipt;
        if (receipt && !receipt.locked && (receipt.error === 'conflict' || !receipt.error && ['create', 'edit'].includes(receipt.request.operation))) {
          setForm(null); setEditing(null);
        }
      }, [b.ready, owner, offset, b.version]);
      const changeOwner = value => {
        if (busy) return;
        // The same owner again changes no state, so nothing would load the list that is emptied here.
        if (value === owner) { setOwnerDraft(value); refresh(); return; }
        generation.current++;
        setOwner(value); setOwnerDraft(value); setOffset(0); setPage(null); setDetail(null); setHistory(null); setForm(null); setEditing(null); setConfirmation(null); setError('');
      };
      const mutate = async (operation, args) => {
        if (busy) return;
        setConfirmation(null); setError('');
        try { await bridge.write(operation, owner, args); }
        catch (err) { if (alive.current) setError(message(err)); }
      };
      const show = (job, edit) => read(async () => {
        const result = await bridge.read('view', owner, { id: job.id });
        return () => { setDetail(result); if (edit) { setEditing(result.job); setForm(fromJob(result.job)); setCatalog({ providers: [], models: [] }); } };
      });
      const showHistory = (id, nextOffset = 0) => read(async () => {
        const result = await bridge.read('history', owner, { id, offset: nextOffset, limit: 20 });
        return () => setHistory({ ...result, id, offset: nextOffset });
      });
      const loadModels = () => read(async () => {
        const provider = form.provider.trim();
        const result = await bridge.read('models', owner, provider ? { provider } : {});
        return () => setCatalog({ providers: result.providers || [], models: provider ? result.models || [] : [] });
      });
      const button = (key, onClick, disabled = false) => E('button', { type: 'button', onClick, disabled }, t(key));
      const input = (key, options = {}) => E(Field, { key, label: t(key === 'contextIds' ? 'context' : key === 'title' ? 'titleField' : key) + (bounds[key] ? ' (' + bounds[key].join('–') + ')' : '') }, E(options.multiline ? 'textarea' : 'input', {
        value: form[key], required: Boolean(options.required),
        maxLength: ({ title: 120, instruction: 8000, rrule: 4096, agentPreset: 128, provider: 128, model: 256, reasoningEffort: 128, sessionId: 128, parentSessionId: 128, reportSession: 128 })[key], ...options, multiline: undefined,
        onChange: event => setForm(current => ({ ...current, [key]: event.target.value,
          ...(key === 'provider' ? { model: '' } : {}) })),
      }));
      const check = (key, checked, onChange) => E('label', { key }, E('input', { type: 'checkbox', checked, onChange: event => onChange(event.target.checked) }), t(key));
      const sessionOptions = (bootstrap && bootstrap.workspaces || []).flatMap(workspace =>
        (workspace.sessions || []).filter(session => session.status !== 'archived').map(session =>
          E('option', { key: workspace.id + ':' + session.sessionId, value: session.sessionId }, String(workspace.title) + ' / ' + String(session.title) + ' · ' + session.sessionId)));
      const timestamp = value => typeof value === 'number' && Number.isFinite(value) ? new Date(value).toLocaleString() : t('none');
      const runStatus = status => {
        const keys = { reserved: 'reserved', starting: 'starting', accepted: 'accepted', queued: 'queued', running: 'running', completed: 'completedRun',
          timeout: 'timeout', timed_out: 'timed_out', cancelled: 'cancelled', failed: 'failed', succeeded: 'succeeded', unknown: 'unknownStatus' };
        return t(Object.hasOwn(keys, status) ? keys[status] : 'unknownStatus') + ' · ' + String(status);
      };
      const runCard = run => E('article', { className: 'es-card', key: run.id },
        E('strong', null, run.id), E('p', null, t('status'), ': ', runStatus(run.status)),
        E('p', null, t('startedAt'), ': ', timestamp(run.startedAt), ' · ', t('finishedAt'), ': ', timestamp(run.finishedAt)),
        run.executorSessionId ? E('p', null, t('sessionId'), ': ', run.executorSessionId) : null,
        run.withheld === true ? E('p', { role: 'note' }, t('withheld')) : null,
        refused(run, t) || run.reason ? E('p', null, t('reason'), ': ', refused(run, t) || run.reason) : null,
        run.cancellationDisposition ? E('p', null, t('disposition'), ': ', run.cancellationDisposition) : null,
        run.output !== undefined ? E('div', null, E('strong', null, t('output')), E('pre', null, String(run.output))) : null,
        E('details', null, E('summary', null, t('details')), E('pre', null, pretty(run))));
      const jobCard = job => E('article', { className: 'es-card', key: job.id },
        E('h3', null, job.title), E('p', null, job.id, ' · ', t(job.active ? 'active' : 'inactive'), ' · ', t('revision'), ': ', String(job.revision)),
        E('p', null, t('nextAt'), ': ', timestamp(job.nextAt)), job.waiting ? E('p', null, t('waiting')) : null, E('p', null, job.rrule),
        issue(job, t) ? E('p', { role: 'note' }, issue(job, t)) : null,
        job.restricted === true ? E('p', { role: 'note' }, t('restricted')) : null,
        E('div', { className: 'es-row' },
          button('view', () => show(job, false), busy), button('edit', () => show(job, true), busy || job.restricted === true),
          button(job.active ? 'pause' : 'resume', () => mutate('edit', { id: job.id, expectedRevision: job.revision, patch: { active: !job.active } }), busy || job.restricted === true && !job.active),
          button('run', () => setConfirmation({ operation: 'run', job }), busy || job.restricted === true || Boolean(job.activeRunId)),
          button('cancel', () => mutate('cancel', { id: job.id, expectedRevision: job.revision }), busy || !job.activeRunId),
          button('history', () => showHistory(job.id), busy),
          button('delete', () => setConfirmation({ operation: 'delete', job }), busy || job.active || Boolean(job.activeRunId))));
      const receipt = b.receipt;
      return E('section', { className: 'es-page', 'aria-label': t('title'), 'aria-busy': loading || Boolean(receipt && receipt.busy) },
        E('style', null, styles), E('h2', null, t('title')), E('p', null, t('intro')),
        !b.ready ? E('div', { role: 'alert' }, t('unavailable'), b.connectionError ? E('pre', null, b.connectionError) : null,
          button('retry', () => bridge.connect())) : null,
        error ? E('p', { role: 'alert' }, localError(error)) : null,
        loading ? E('p', { role: 'status' }, t('loading')) : null,
        E('div', { className: 'es-grid' },
          E(Field, { label: t('owner') }, E('select', { value: owner, disabled: busy, onChange: event => changeOwner(event.target.value) },
            E('option', { value: '' }, t('choose')), ...sessionOptions,
            owner && !sessionOptions.some(option => option.props.value === owner) ? E('option', { value: owner }, owner) : null)),
          E(Field, { label: t('manualOwner') }, E('div', null, E('input', { value: ownerDraft, disabled: busy, onChange: event => setOwnerDraft(event.target.value) }),
            button('useOwner', () => changeOwner(ownerDraft.trim()), busy || !ownerDraft.trim())))),
        E('p', { className: 'es-muted' }, t('catalogNote')),
        E('div', { className: 'es-row' }, button('refresh', refresh, loading || !b.ready || Boolean(b.receipt && b.receipt.busy)), button('newJob', () => { setEditing(null); setForm(fresh()); setCatalog({ providers: [], models: [] }); }, busy || !owner || !b.ready)),
        receipt ? E('section', { className: 'es-card', 'aria-live': 'polite' },
          E('p', null, t(receipt.busy ? 'pending' : receipt.locked ? 'unknown' : worded(receipt) ? receipt.error : receipt.refused ? 'refused' : 'completed')),
          receipt.error && !worded(receipt) ? E('p', { role: 'alert' }, localError(receipt.error)) : null,
          E('p', null, t('operation'), ': ', receipt.request.operation, ' · ', t('operationId'), ': ', receipt.request.args.operationId),
          receipt.result ? E('div', null, E('strong', null, t('result')), E('pre', null, pretty(receipt.result))) : null,
          E('details', null, E('summary', null, t('request')), E('pre', null, receipt.text)),
          E('p', { className: 'es-muted' }, t('retained')),
          receipt.locked ? E('div', { className: 'es-row' }, button('receipt', () => bridge.receipt(), receipt.busy || loading),
            button('abandon', () => setAbandon(true), receipt.busy),
            abandon ? button('abandonConfirm', () => { bridge.abandon(); setAbandon(false); }, receipt.busy) : null) : null) : null,
        confirmation ? E('section', { className: 'es-card', role: 'group', 'aria-label': t(confirmation.operation) },
          E('h3', null, confirmation.job.title), E('p', null, t(confirmation.operation === 'run' ? 'runNote' : 'deleteNote')),
          E('p', null, t('revision'), ': ', String(confirmation.job.revision)),
          button(confirmation.operation === 'run' ? 'confirmRun' : 'confirmDelete', () => mutate(confirmation.operation, { id: confirmation.job.id, expectedRevision: confirmation.job.revision }), busy),
          button('back', () => setConfirmation(null), busy)) : null,
        form ? E('form', { className: 'es-card', onSubmit: event => {
          event.preventDefault();
          if (busy) return;
          try {
            const spec = specOf(form);
            if (editing) mutate('edit', { id: editing.id, expectedRevision: editing.revision, patch: spec });
            else mutate('create', { spec: { ...spec, active: false } });
          } catch (err) { setError(message(err)); }
        } }, E('h3', null, t(editing ? 'edit' : 'newJob')), E('p', null, t(editing ? 'activeEdit' : 'inactiveNote')),
          editing ? E('p', null, editing.id, ' · ', t('revision'), ': ', String(editing.revision)) : null,
          E('fieldset', { disabled: busy }, E('legend', null, t('details')),
            input('title', { required: true }), input('instruction', { required: true, multiline: true }), input('rrule', { required: true, multiline: true }),
            E(Field, { label: t('executor') }, E('select', { value: form.kind, onChange: event => setForm(current => ({ ...current, kind: event.target.value })) },
              ...['existing', 'new', 'new_once', 'subagent'].map(kind => E('option', { key: kind, value: kind }, t(kind))))),
            form.kind === 'existing' ? E('div', null, input('sessionId', { required: true, list: listId + '-sessions' }), E('p', null, t('ownModel')))
              : E('div', null,
                form.kind === 'subagent' ? input('parentSessionId', { required: true, list: listId + '-sessions' }) : input('agentPreset', { required: true, readOnly: true }),
                E('p', null, t('routeNote')),
                input('provider', { required: true, list: listId + '-providers', onInput: () => setCatalog(current => ({ ...current, models: [] })) }),
                input('model', { required: true, list: listId + '-models' }), input('reasoningEffort'), button('models', loadModels, loading || !b.ready),
                E('datalist', { id: listId + '-providers' }, ...catalog.providers.map(provider => E('option', { key: provider.id, value: provider.id }, provider.name))),
                E('datalist', { id: listId + '-models' }, ...catalog.models.map(model => E('option', { key: model.id, value: model.id }, model.name)))),
            E('datalist', { id: listId + '-sessions' }, ...sessionOptions),
            E('p', null, t('scope')), input('contextIds', { multiline: true, 'aria-label': t('context') }),
            E('div', { className: 'es-row', 'aria-label': t('context') }, ...ids(form.contextIds).map(id => E('span', { className: 'es-chip', key: id }, id))),
            E('div', { className: 'es-grid' }, ...['maxEvents', 'maxChars'].map(key => input(key, { type: 'number', required: true, min: bounds[key][0], max: bounds[key][1], step: 1 }))),
            E('h3', null, t('actions')), ...['report', 'ping', 'correct'].map(action => check(action, form.actions.includes(action), selected =>
              setForm(current => ({ ...current, actions: selected ? [...current.actions, action] : current.actions.filter(value => value !== action) })))),
            E('p', null, t('actionsWarning')), input('reportSession', { list: listId + '-sessions' }),
            check('wake', form.wake, wake => setForm(current => ({ ...current, wake }))),
            E('div', { className: 'es-grid' }, ...['timeoutSeconds', 'maxSteps', ...(form.kind === 'existing' ? [] : ['maxOutputTokens']), 'cooldownSeconds'].map(key => input(key, { type: 'number', required: true, min: bounds[key][0], max: bounds[key][1], step: 1 }))),
            E('p', null, t('limitsNote')), E('div', { className: 'es-row' }, E('button', { type: 'submit', disabled: !b.ready }, t('save')), button('close', () => { setForm(null); setEditing(null); })))) : null,
        E('p', { className: 'es-muted' }, t('runNote')), E('p', { className: 'es-muted' }, t('cancelNote')),
        page ? E('section', null, E('p', null, t('total'), ': ', String(page.total)),
          page.jobs.length ? page.jobs.map(jobCard) : E('p', null, t('empty')),
          E('div', { className: 'es-row' }, button('first', () => { setPage(null); setOffset(0); }, busy || offset === 0),
            button('next', () => { setPage(null); setOffset(page.nextOffset); }, busy || !Number.isInteger(page.nextOffset)))) : null,
        detail ? E('section', { className: 'es-card' }, E('h3', null, t('details')), E('pre', null, pretty(detail.job)), detail.activeRun ? runCard(detail.activeRun) : null) : null,
        history ? E('section', { className: 'es-card' }, E('h3', null, t('history')), E('p', null, history.id, ' · ', t('total'), ': ', String(history.total)),
          history.runs.length ? history.runs.map(runCard) : E('p', null, t('historyEmpty')),
          E('div', { className: 'es-row' }, button('first', () => showHistory(history.id), busy || history.offset === 0),
            button('next', () => showHistory(history.id, history.nextOffset), busy || !Number.isInteger(history.nextOffset)))) : null,
        bootstrap ? E('details', null, E('summary', null, t('limits')), E('pre', null, pretty(bootstrap.limits))) : null);
    }
    return {
      name: 'extended-schedules-client', inject: ['slots', 'remote', 'locale'],
      apply(ctx) {
        const bridge = createBridge(ctx);
        const ambient = createAmbient(ctx, bridge);
        ctx.effect(() => ambient.start(), NS + ': shared ambient catalog');
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), NS + ': dictionaries');
        ctx.effect(() => { bridge.connect(); return () => bridge.dispose(); }, NS + ': Remote contribution');
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'extended-schedules', order: 110, locale: NS,
          label: () => ctx.locale.bind(NS)('title'), inject: () => ({ bridge, locale: ctx.locale }),
        }, Page));
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'extended-schedules-clock', order: -6, locale: NS,
          inject: sessionId => ({ sessionId, bridge, ambient, locale: ctx.locale }),
        }, ExtendedHeader));
        ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
          name: 'sidebar.session.row.leading', id: 'extended-schedules-mark', order: 11, locale: NS,
          inject: () => ({ ambient, locale: ctx.locale }),
        }, ExtendedMark));
        ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
          name: 'sidebar.session.row.hover', id: 'extended-schedules-tasks', order: 11, locale: NS,
          inject: () => ({ ambient, locale: ctx.locale }),
        }, ExtendedHover));
      },
    };
  },
});
