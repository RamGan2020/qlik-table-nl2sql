// Справочник полномочий инструмента и доступов к данным.
// Используется сервером (валидация ролей, проверка прав) и админ-интерфейсом.
// Полномочия (tool roles) описывают, какие возможности инструмента доступны
// пользователю; доступы к данным (data roles) — к каким моделям/таблицам
// аналитической БД разрешено обращаться.

export const TOOL_PERMISSIONS = [
  {
    key: 'chat.use',
    label: 'Диалог с AI-ассистентом',
    description: 'Отправлять сообщения ассистенту и получать ответы в чате',
    group: 'Ассистент',
  },
  {
    key: 'tools.list_scenarios',
    label: 'Просмотр списка сценариев',
    description: 'Видеть доступные готовые сценарии отчётов в меню и через инструмент list_scenarios',
    group: 'Инструменты',
  },
  {
    key: 'tools.run_scenario',
    label: 'Запуск сценариев и отчётов',
    description: 'Запускать готовые сценарии (run_scenario), формировать HTML-отчёты',
    group: 'Инструменты',
  },
  {
    key: 'tools.query_database',
    label: 'Произвольные запросы к БД',
    description: 'Задавать вопросы к базе через NL→SQL (инструмент query_database)',
    group: 'Инструменты',
  },
  {
    key: 'reports.view',
    label: 'Просмотр отчётов',
    description: 'Видеть список последних отчётов и открывать сформированные HTML-отчёты',
    group: 'Отчёты и файлы',
  },
  {
    key: 'reports.delete',
    label: 'Удаление отчётов',
    description: 'Удалять отдельные или все сформированные HTML-отчёты',
    group: 'Отчёты и файлы',
  },
  {
    key: 'export.xlsx',
    label: 'Выгрузка в Excel',
    description: 'Скачивать таблицы результатов в формате XLSX',
    group: 'Отчёты и файлы',
  },
  {
    key: 'export.pptx',
    label: 'Выгрузка в PowerPoint',
    description: 'Формировать и скачивать презентацию PPTX по ответу ассистента',
    group: 'Отчёты и файлы',
  },
  {
    key: 'admin.manage',
    label: 'Администрирование',
    description: 'Доступ к панели администратора: пользователи, роли инструмента и доступа к данным',
    group: 'Администрирование',
  },
];

export const DATA_SCOPES = [
  {
    key: 'sales',
    label: 'Продажи (факт)',
    description: 'Сделки, выручка, сроки продажи — таблица sales',
    table: 'sales',
    group: 'Продажи',
  },
  {
    key: 'sales_plan',
    label: 'Планы продаж',
    description: 'Плановые показатели продаж по ЖК и месяцам — таблица sales_plan',
    table: 'sales_plan',
    group: 'Продажи',
  },
  {
    key: 'units',
    label: 'Квартиры и остатки',
    description: 'Шахматка квартир, статусы, цены и остатки — таблица units',
    table: 'units',
    group: 'Продажи',
  },
  {
    key: 'buildings',
    label: 'Дома и корпуса',
    description: 'Строения/корпуса и их этажность — таблица buildings',
    table: 'buildings',
    group: 'Объекты',
  },
  {
    key: 'objects',
    label: 'Объекты строительства (ЖК)',
    description: 'Жилые комплексы и проекты — таблица objects',
    table: 'objects',
    group: 'Объекты',
  },
  {
    key: 'channels',
    label: 'Каналы продаж',
    description: 'Справочник каналов продаж — таблица channels',
    table: 'channels',
    group: 'Продажи',
  },
  {
    key: 'reservations',
    label: 'Бронирования',
    description: 'Брони и их статусы по квартирам — таблица reservations',
    table: 'reservations',
    group: 'Продажи',
  },
  {
    key: 'cashflow',
    label: 'Денежный поток',
    description: 'Поступления и выплаты по проектам, план/факт — таблица cashflow',
    table: 'cashflow',
    group: 'Финансы',
  },
  {
    key: 'construction_progress',
    label: 'Ход строительства',
    description: 'Прогресс строительства по домам и этапам — таблица construction_progress',
    table: 'construction_progress',
    group: 'Строительство',
  },
  {
    key: 'dim_date',
    label: 'Календарь',
    description: 'Справочник дат для периодов и сезонности — таблица dim_date',
    table: 'dim_date',
    group: 'Справочники',
  },
];

export const ALL_PERMISSION_KEYS = TOOL_PERMISSIONS.map((p) => p.key);
export const ALL_DATA_SCOPE_KEYS = DATA_SCOPES.map((s) => s.key);
export const PERMISSION_KEY_SET = new Set(ALL_PERMISSION_KEYS);
export const DATA_SCOPE_KEY_SET = new Set(ALL_DATA_SCOPE_KEYS);

export const PERMISSION_LABELS = Object.fromEntries(TOOL_PERMISSIONS.map((p) => [p.key, p.label]));
export const DATA_SCOPE_LABELS = Object.fromEntries(DATA_SCOPES.map((s) => [s.key, s.label]));
export const DATA_SCOPE_TABLE = Object.fromEntries(DATA_SCOPES.map((s) => [s.key, String(s.table).toLowerCase()]));

// Роли по умолчанию создаются только при первом запуске (когда таблица ролей пуста).
export const DEFAULT_TOOL_ROLES = [
  {
    name: 'Аналитик',
    description: 'Полный доступ к аналитике и отчётам без администрирования',
    permissions: ALL_PERMISSION_KEYS.filter((key) => key !== 'admin.manage'),
  },
  {
    name: 'Наблюдатель',
    description: 'Запуск готовых сценариев, просмотр и выгрузка отчётов',
    permissions: [
      'chat.use',
      'tools.list_scenarios',
      'tools.run_scenario',
      'reports.view',
      'export.xlsx',
      'export.pptx',
    ],
  },
];

export const DEFAULT_DATA_ROLES = [
  {
    name: 'Все данные',
    description: 'Доступ ко всем моделям аналитической БД',
    scopes: ALL_DATA_SCOPE_KEYS,
  },
  {
    name: 'Продажи',
    description: 'Продажи, планы, квартиры, брони, каналы, объекты, дома и календарь',
    scopes: ['sales', 'sales_plan', 'units', 'buildings', 'objects', 'channels', 'reservations', 'dim_date'],
  },
  {
    name: 'Финансы',
    description: 'Денежный поток, объекты, дома и календарь',
    scopes: ['cashflow', 'objects', 'buildings', 'dim_date'],
  },
  {
    name: 'Строительство',
    description: 'Ход строительства, объекты, дома и календарь',
    scopes: ['construction_progress', 'objects', 'buildings', 'dim_date'],
  },
];

export function normalizeKeyList(list, allowedSet, kindLabel) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error(`${kindLabel}: ожидается массив`);
  const out = [];
  for (const raw of list) {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (!key || !allowedSet.has(key)) {
      throw new Error(`${kindLabel}: неизвестное значение "${String(raw)}"`);
    }
    if (!out.includes(key)) out.push(key);
  }
  return out;
}
