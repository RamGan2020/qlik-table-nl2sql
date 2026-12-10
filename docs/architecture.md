# Архитектура MCP-сервера `qlik-table-nl2sql`

Документ описывает текущее устройство сервера: как вопрос на русском превращается в SQL,
из чего состоит семантический слой, какие гарантии даёт компилятор и как сервер ведёт себя
при сбоях. Пошаговая инструкция по переносу на новые данные — в
[`deploy-new-data.md`](deploy-new-data.md).

## 1. Назначение и границы

Сервер — MCP-инструмент над PostgreSQL с финансовой отчётностью застройщика. Задача:
вопрос на естественном языке → **план запроса (IR)** → детерминированный SQL → (опционально)
выполнение в read-only сессии.

Ключевой принцип: **LLM не пишет SQL**. Модель выбирает сущности из семантического ядра и
собирает JSON-план; SQL порождает компилятор. Поэтому один и тот же план всегда даёт один и
тот же SQL, а невыразимый вопрос получает честный отказ, а не выдуманный запрос.

Что сервер **не** делает: не пишет в БД, не строит графики, не хранит историю вопросов
(кроме файлового кэша и трассировки), не работает по HTTP — только stdio.

## 2. Верхнеуровневая схема

```
MCP-клиент (OpenCode / Kimi Code / Claude Desktop / Cursor)
        │  JSON-RPC 2.0 поверх stdio
        ▼
┌──────────────────────────── src/index.js ────────────────────────────┐
│  McpServer (name: qlik-table-nl2sql, version 1.0.0)                  │
│                                                                      │
│  nl_to_sql(question)                                                 │
│    1. schemaText        ← кэш в памяти (information_schema + counts) │
│    2. promptTemplate    ← prompts/system-prompt.md   (mtime)          │
│    3. semanticBlock     ← src/models/*.yaml + relationships.yaml      │
│    4. examplesBlock     ← prompts/few-shot.json      (mtime, top-k 8) │
│    5. cache.get(key) ──hit──► {sql, plan, explanation}               │
│    6. miss → LLM (OpenAI-compatible chat/completions)                │
│    7. JSON-разбор ответа → parsePlan (zod, ir.js)                    │
│    8. compilePlan (compiler.js, polyglot AST) → SQL                  │
│    9. ошибка плана → один исправляющий повтор LLM                    │
│   10. normalizeReadOnly (guard.js) → cache.set → ответ               │
│                                                                      │
│  execute_sql(sql)                                                    │
│    guard.js → pg.Pool (read-only, statement_timeout 15s) → строки    │
│                                                                      │
│  refresh_schema()                                                    │
│    information_schema + count(*) по таблицам → schemaText            │
└──────────────────────────────────────────────────────────────────────┘
        │ pg (pool max 3, default_transaction_read_only=on)
        ▼
   PostgreSQL 16 (Docker, порт 5433, БД qlik_table)
```

## 3. Компоненты

| Файл | Роль |
|---|---|
| `src/index.js` | MCP-сервер, три инструмента, pool, конфиг из env, оркестрация повторов |
| `src/llm.js` | Клиент OpenAI-совместимого API, системный промпт (hot reload), устойчивый разбор JSON |
| `src/nl2sql.js` | Переиспользуемый NL→SQL конвейер: вопрос → план → SQL, кэш, повторы |
| `src/ir.js` | Строгая zod-схема плана + синтаксическая валидация (v1 и v2) |
| `src/compiler.js` | Детерминированная компиляция плана в PostgreSQL-SQL через `@polyglot-sql/sdk` |
| `src/semantic.js` | Загрузка YAML-моделей и связей, рендер семантического блока для промпта |
| `src/examples.js` | Few-shot примеры из `prompts/few-shot.json`, top-k по релевантности, рендер блока |
| `src/scenarios.js` | Загрузка/валидация YAML-сценариев, параметры, выполнение запросов, рекомендации |
| `src/report.js` | Автономный HTML-отчёт: KPI, SVG-графики, таблицы, рекомендации, SQL |
| `src/schema.js` | Интроспекция схемы (`information_schema` + число строк), статичный fallback |
| `src/cache.js` | Файловый кэш «вопрос+контекст → SQL/план/пояснение» |
| `src/trace.js` | Пошаговая трассировка в файл (включается `NL2SQL_TRACE`) |
| `src/guard.js` | Read-only проверка SQL на входе `execute_sql` и на выходе `nl_to_sql` |
| `src/models/*.yaml` | Семантические модели таблиц: измерения, меры, синонимы, домены |
| `src/relationships.yaml` | Реестр связей для JOIN (направление + кардинальность) |
| `prompts/system-prompt.md` | Системный промпт с токенами `${schemaText}`, `${semanticSection}`, `${examplesSection}` |
| `prompts/few-shot.json` | Few-shot примеры «вопрос → SQL»; в промпт попадает top-k 8 |
| `eval/questions.json` | Holdout-набор эталонных вопросов и SQL для регрессионного eval; в промпт не попадает |
| `scenarios/*.yaml` | Сценарии отчётов: вопросы на естественном языке, `columns`, KPI, графики, таблицы, рекомендации |
| `scenarios/*.lock.yaml` | Утверждённые IR-планы для параметров: исполнение без LLM, с проверкой дрейфа |
| `scripts/check-models.js` | Линт семантического ядра без LLM |
| `test/*` | Юнит- и смоук-тесты, e2e |

## 4. Поток `nl_to_sql`

1. **Проверка ключа.** Без `MOONSHOT_API_KEY` — понятная ошибка, LLM не вызывается.
2. **Сборка контекста.**
   - `schemaText` — текстовая схема из `information_schema` + приблизительное число строк,
     загружается на старте и по `refresh_schema`, живёт в памяти процесса;
   - `semanticBlock` — модели, измерения, меры, синонимы, домены, связи; перечитывается при
     изменении mtime любого YAML;
   - `examplesBlock` — top-k 8 релевантных пар «вопрос → эталонный SQL» из
     `prompts/few-shot.json` (перечитывается по mtime; `NL2SQL_EXAMPLES_TOP_K`, `0` — все;
     отключается `NL2SQL_EXAMPLES=0`);
   - шаблон промпта перечитывается по mtime; в ключ кэша входит его текст.
3. **Кэш.** Ключ = SHA-256 от `[вопрос, schemaText, semanticBlock, examplesBlock, promptTemplate,
   model, baseUrl]`. Любая правка моделей/промпта/примеров/схемы инвалидирует записи. Хит
   возвращает `{sql, plan, explanation}` без вызова LLM.
4. **LLM.** POST в `${MOONSHOT_BASE_URL}/chat/completions` с `model`, `temperature`, `seed`.
   Один чистый повтор при сетевой/форматной ошибке; при `400 invalid temperature` — повтор с
   `temperature=1` (coding-endpoint Kimi).
5. **Разбор.** Ответ должен быть JSON `{"plan": {...}, "explanation": "..."}` либо
   `{"unanswerable": "причина"}`. Разбор устойчивый: снимает ```json-обёртки, двойное
   экранирование, вытаскивает объект балансировкой скобок; план без обёртки тоже принимается.
6. **Валидация.** `parsePlan` (zod) проверяет структуру, лимиты (≤5 CTE, ≤20 select, ≤30 where,
   глубина выражений ≤10) и взаимоисключения (`from` vs `with+join`).
7. **Компиляция.** `compilePlan` разрешает refs по модели, строит JOIN-пути BFS, проверяет типы
   и домены значений, экранирует литералы, собирает SQL и прогоняет `parse + generate`
   (PostgreSQL-диалект). Некорректный SQL наружу не выходит.
8. **Исправляющий повтор.** Если план отклонён — один повтор LLM с перечнем проблем и
   предыдущим планом. Если и он не компилируется — ошибка с причиной.
9. **Guard + кэш.** Сгенерированный SQL проходит `normalizeReadOnly`; план, SQL и пояснение
   кладутся в кэш; ответ `{sql, plan, explanation}`.

## 5. Поток `execute_sql` и `refresh_schema`

- `execute_sql(sql)`: guard (одиночный SELECT/WITH/EXPLAIN/VALUES/TABLE, без запрещённых
  конструкций) → `pool.query` в сессии с `default_transaction_read_only=on` и
  `statement_timeout=15s` → `{columns, rows, rowCount, truncated}` (`rows` обрезаются до
  `MAX_ROWS`, по умолчанию 1000).
- `refresh_schema()`: перечитывает `information_schema.columns` и `count(*)` по каждой таблице,
  обновляет `schemaText` в памяти. Нужен после DDL; модели и промпт перезагружаются сами.

### 5.1. Сценарии и HTML-отчёты

- `list_scenarios` читает `scenarios/*.yaml`, валидирует и возвращает id, название, описание,
  параметры и `lockedParams` — для каких наборов параметров есть утверждённые планы.
- Сценарий хранит вопросы на естественном языке и `columns` — контракт алиасов результата.
  SQL в YAML запрещён.
- `run_scenario(id, params)`:
  1. подставляет типизированные параметры в **вопросы** (`{{year}}`), проверяет типы и диапазоны;
  2. если для параметров есть lock-файл `scenarios/<id>.lock.yaml` и он не устарел, компилирует
     утверждённый IR-план без LLM; иначе вызывает общий NL→SQL сервис (`src/nl2sql.js`):
     промпт + семантика + top-k примеры → LLM → IR-план → компилятор → guard;
  3. проверяет, что результат содержит ровно колонки из `columns`, и упорядочивает их;
  4. выполняет запросы по очереди в read-only сессии;
  5. считает KPI, детерминированные рекомендации по правилам YAML;
  6. рендерит автономный HTML (inline CSS, SVG-графики, таблицы, вопросы, источник SQL,
     IR-план и SQL под спойлером);
  7. пишет файл в `mcp-server/reports/` и возвращает путь, KPI, рекомендации, вопросы и SQL.
- Lock-файл привязан к параметрам, версии компилятора, отпечатку семантики и отпечаткам
  вопросов. При расхождении запуск падает с требованием `--approve-plan`, а не отдаёт
  молча другой отчёт.
- `--dry-run` показывает планы и SQL без выполнения, `--approve-plan` сохраняет планы в lock.
- Рекомендации не генерируются LLM: это правила YAML по числам из запросов.
- Сценарии без lock требуют `MOONSHOT_API_KEY`; сгенерированный SQL кэшируется, как в `nl_to_sql`.
- Сценарный eval (`test/scenario-eval.js`) запускает только утверждённые планы и сверяет
  цифры с `eval/scenarios/*.json`.
- Формат сценария — `scenarios/README.md`.

## 6. Семантическое ядро

### Модель таблицы (`src/models/<table>.yaml`)

```yaml
name: sales                 # имя модели = from в плане
label: "Продажи (факт)"
description: "..."          # попадает в промпт
physical:
  table: sales              # физическая таблица
  primary_key: sale_id
  alias: s                  # опционально; иначе выводится автоматически
dimensions:
  - name: channel
    label: "Канал продаж"
    type: string            # string | integer | decimal | number | boolean | date
    sql: "channels.name"    # фрагмент SQL, таблицы — именами (не алиасами)
    requires_join: ["channels"]
    synonyms: ["канал", "источник продаж"]
    domain: ["Сайт застройщика", "..."]   # допустимые значения
measures:
  - name: revenue
    label: "Выручка"
    type: simple            # simple | ratio | derived | latest_snapshot
    sql: "SUM(sales.price)"
    synonyms: ["выручка", "продажи"]
    notes: "..."            # важные оговорки для модели
```

Правила ядра:

- измерение без `sql` — колонка своей таблицы (`table.name`);
- SQL-фрагменты пишутся с именами таблиц; компилятор заменяет их на алиасы через AST;
- `ratio` — `numerator_sql` / `denominator_sql`; `derived` — обычный SQL;
  `latest_snapshot` — `DISTINCT ON (snapshot_key)` с `order_by`, несовместим с агрегатами и
  `group_by`;
- `requires_join` перечисляет таблицы, которые нужны фрагменту;
- имена измерений и мер — общее пространство имён внутри модели; синонимы уникальны без учёта
  регистра;
- `domain` сверяется с фактическими значениями в БД линтером.

### Связи (`src/relationships.yaml`)

```yaml
relationships:
  - from: sales.channel_id
    to: channels.channel_id
    type: many_to_one        # обязательно: many_to_one | one_to_many
    label: "Сделка совершена по каналу"
  - on:                      # составной ключ (обе пары — между одной парой таблиц)
      - [order_lines.order_id, orders.order_id]
      - [order_lines.region, orders.region]
    type: many_to_one
    join: left               # left — сохранять строки факта без совпадения
    label: "Строка заказа"
  - id: manager              # роль: на одну таблицу можно сослаться дважды
    from: employees.manager_id
    to: employees.employee_id
    type: many_to_one
    label: "Руководитель"
```

- Направление `from` → `to`; `many_to_one` — «много строк слева на одну справа».
- Составной ключ задаётся через `on: [[...], ...]` вместо `from`/`to`.
- `join: left` включает `LEFT JOIN` при обходе связи в объявленном направлении (иначе `JOIN`).
- `id` задаёт роль связи; в модели `requires_join: ["employees@manager"]` выбирает именно её.
  Так выражаются self-join (`manager_name`) и несколько FK на одну таблицу (`creator`/`owner`).
  Алиас роли — `<алиас>_<id>`, например `e_manager`.
- Компилятор ищет кратчайший **безопасный** путь BFS от модели-факта к требуемым таблицам:
  fanout-рёбра не проходятся, поэтому при наличии обходного пути он будет найден.
- Промежуточные таблицы пути включаются автоматически.
- JOIN «от одного ко многим» относительно факта запрещён (fanout): агрегаты задвоятся, сервер
  честно отказывает и просит сменить факт-модель.
- Если между одной парой таблиц несколько **разных** связей (роли: `created_by`/`updated_by`),
  компилятор откажет: выбор неоднозначен. Решение — вьюха, одна связь или разнесение ролей по
  разным таблицам.
- `role: calendar` сейчас **пропускается** при построении путей: `dim_date` как источник
  группировки по году/кварталу не используется, эти измерения дублируются в факт-моделях.

## 7. IR v1 и v2 (+ гарантии компилятора)

**v1 — одна модель-факт:**

```json
{"from": "sales",
 "select": [{"ref": "channel", "alias": "channel"},
            {"ref": "revenue", "alias": "revenue_mln", "scale": 1000000, "round": 1}],
 "where": [{"ref": "sale_date", "op": ">=", "value": "2026-01-01"},
           {"ref": "sale_date", "op": "<", "value": "2027-01-01"}],
 "order_by": [{"alias": "revenue_mln", "dir": "desc"}],
 "limit": 10}
```

- фильтр по измерению → WHERE, по агрегирующей мере → HAVING;
- `group_by` можно опустить — группировка по всем измерениям select; если указан явно, он
  обязан покрывать все измерения select (иначе компилятор откажет);
- `scale`/`round` — только для мер и выражений;
- `latest_snapshot` оборачивается в подзапрос, если есть WHERE; при `partition_by` срез
  строится по `DISTINCT ON (разрез..., snapshot_key)`.

**Расширенные фильтры и оформление (v1 и v2):**

- операторы: `= != > >= < <= in not_in between like ilike is_null is_not_null`;
- `in`/`not_in` — непустой массив; `between` — ровно два значения, **обе границы включительно**
  (для полуоткрытого диапазона — `all` с `>=` и `<`);
- `like`/`ilike` — только для строковых измерений, шаблон с `%` и `_`;
- группы: `{"any": [...]}` — OR, `{"all": [...]}` — AND, вкладываются друг в друга; внутри групп
  допустимы только условия по измерениям (меры — нет);
- относительные периоды — `{"period": "<токен>"}` у измерений типа `date`: `today`, `yesterday`,
  `tomorrow`, `start_of_week|month|quarter|year`, `end_of_month|quarter|year`,
  `last_7_days|30_days|90_days|365_days` (рендерятся через `CURRENT_DATE`/`date_trunc`);
- `distinct: true` — `SELECT DISTINCT` (не сочетается с `latest_snapshot`);
- `order_by`: `dir` + необязательный `nulls: "first"|"last"`;
- `expr` fn: `coalesce`, `nullif`, `greatest`, `least`, `abs`, `round`, `power`, `sqrt`, `ceil`,
  `floor` (плюс арифметика `+ - * /`, деление защищено `NULLIF`);
- агрегаты в `expr`: `sum/avg/min/max/count/count_distinct/percentile_cont/percentile_disc`;
  во внешнем v2 `group_by` задаётся алиасами select, `having` — фильтры по алиасам агрегатов
  (компилятор подставляет их выражения, а не голые алиасы);
- оконные функции: `row_number/rank/dense_rank` и `sum/avg/min/max/count` с
  `over: {partition_by: [{ref|cte,col}], order_by: [{expr, dir, nulls}]}`;
- `union`: `{op, branches: [{from, select, where, group_by}]}` — ветки v1 с одинаковым набором и
  порядком алиасов; не сочетается с `from/with/join/select/where/group_by/having/distinct`;
- периоды смещаются: `today-90d`, `start_of_year-1y`, `end_of_month+1m`.

**v2 — подпланы:**

```json
{"with": [{"name": "plan", "from": "sales_plan",
           "select": [{"ref": "object", "alias": "object"},
                      {"ref": "planned_revenue", "alias": "plan_rev"}],
           "where": [{"ref": "month", "op": ">=", "value": "2026-01-01"}],
           "group_by": ["object"]},
          {"name": "fact", "from": "sales", "select": [...]}],
 "join": [{"cte": "plan"}, {"cte": "fact", "type": "left", "on": [["object", "object"]]}],
 "select": [{"cte": "plan", "col": "object", "alias": "object"},
            {"expr": {"op": "/", "a": {"cte": "fact", "col": "fact_rev"},
                      "b": {"cte": "plan", "col": "plan_rev"}}, "alias": "pct", "round": 1}],
 "order_by": [{"alias": "object", "dir": "asc"}]}
```

- каждый CTE — запрос по одной модели; `join[0]` — FROM;
- `on` использует **алиасы колонок** подпланов; колонку можно квалифицировать подпланом:
  `["objs.object", "fact.object"]` — обязательно, если одинаковый алиас есть в нескольких CTE;
- внешний select — `{cte,col}` или `{expr}` (числа, `+ - * /`, `coalesce`);
- внешний `where` — `"cte.col"`; `group_by` во внешнем запросе не поддержан;
- `type`: left/right/full/inner/cross; деление защищено `NULLIF`.

**Гарантии компилятора:**

- SQL строится только из сущностей ядра — неизвестные refs/домены/пути → отказ;
- алиасы таблиц берутся из `physical.alias` или выводятся детерминированно; один план → один
  SQL;
- литералы экранируются, даты проверяются как `YYYY-MM-DD`, числа — как числа;
- результат проходит `parse` + `generate` (PostgreSQL): синтаксически битый SQL не выходит;
- свободный SQL в `nl_to_sql` невозможен: невыразимое → `unanswerable`.

## 8. Конфигурация

Все параметры — переменные окружения (`.env` сервера).

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `MOONSHOT_API_KEY` | — | ключ; без него `nl_to_sql` отвечает ошибкой |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5433/qlik_table` | подключение к БД |
| `MOONSHOT_BASE_URL` | `https://api.moonshot.ai/v1` | OpenAI-совместимый endpoint |
| `MOONSHOT_MODEL` | `kimi-k3` | имя модели |
| `MOONSHOT_TEMPERATURE` | `0` | температура; coding-endpoint допускает только `1` (авто-повтор) |
| `MOONSHOT_SEED` | `42` | seed, если endpoint поддерживает |
| `MAX_ROWS` | `1000` | лимит строк в `execute_sql` |
| `NL2SQL_TRACE` | выкл. | путь к файлу трассировки |
| `NL2SQL_CACHE` | `mcp-server/nl2sql-cache.json` | путь к кэшу; `0` — выключить |
| `NL2SQL_EXAMPLES` | вкл. | few-shot примеры из `prompts/few-shot.json`; `0` — выключить |
| `NL2SQL_EXAMPLES_TOP_K` | `8` | сколько примеров брать top-k; `0` — все |

## 9. Горячая перезагрузка и кэш

| Что меняется | Как подхватывается |
|---|---|
| `src/models/*.yaml`, `relationships.yaml` | при следующем вопросе (отпечаток mtime/имён) |
| `prompts/system-prompt.md` | при следующем вопросе (mtime) |
| `prompts/few-shot.json` | при следующем вопросе (mtime) |
| схема БД (DDL) | только `refresh_schema` или перезапуск |
| `.env`, код `index.js`/`guard.js`/`compiler.js` | перезапуск процесса сервера |
| MCP-конфиг клиента | OpenCode V2 переподключает на лету; Kimi Code — новая сессия |

Кэш — файл JSON `[[sha256, {sql, plan, explanation}], ...]`, атомарная запись через `.tmp` +
rename. Кэшируется SQL, а не результат: `CURRENT_DATE` в запросе остаётся актуальным. Смена
моделей/промпта/примеров/схемы/endpoint автоматически инвалидирует записи.

## 10. Отказоустойчивость и деградация

| Сбой | Поведение |
|---|---|
| БД недоступна на старте | сервер всё равно стартует, схема берётся из `FALLBACK_SCHEMA`; `execute_sql` вернёт ошибку подключения |
| Битый YAML модели | остаётся последняя рабочая версия, предупреждение в stderr |
| Битый `questions.json` | остаются последние примеры, предупреждение в stderr |
| Сетевая/форматная ошибка LLM | один чистый повтор |
| План не прошёл валидацию | один исправляющий повтор с перечнем проблем |
| Модель ответила `unanswerable` | честный отказ с причиной (isError) |
| Повтор не помог | ошибка с причиной, без выдуманного SQL |
| Обрыв соединения с БД | `pool.on('error')` не роняет процесс |

## 11. Безопасность

Сейчас:

- два слоя: guard (regex, только SELECT-подобные запросы) и read-only транзакция +
  `statement_timeout=15s`;
- `nl_to_sql` тоже прогоняет сгенерированный SQL через guard.

Ограничения текущей реализации (важно для продакшена):

- подключение идёт пользователем `postgres` (superuser); read-only транзакция не мешает
  серверным функциям чтения файлов (`pg_read_file` проверен — работает). Для боевого
  развёртывания нужен отдельный пользователь только с `SELECT`;
- guard на регулярках даёт ложные срабатывания (`;` внутри строкового литерала) и не
  ограничивает вызовы функций; надёжнее — AST-allowlist;
- `execute_sql` сначала загружает весь результат, потом обрезает до `MAX_ROWS` (риск памяти
  на больших выборках);
- `FALLBACK_SCHEMA` в `src/schema.js` зашит под текущую схему и при недоступной БД может
  ввести модель в заблуждение на другом датасете.

## 12. Транспорт и интеграция

- Транспорт — **stdio**, один процесс на клиента; HTTP-сервера нет.
- Инструменты: `nl_to_sql(question)`, `execute_sql(sql)`, `refresh_schema()`,
  `list_scenarios()`, `run_scenario(id, params)`.
- Регистрация в OpenCode V2 (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "mcp": {
    "servers": {
      "qlik-table-nl2sql": {
        "type": "local",
        "command": ["node", "D:/Работа/js/qlik_table/mcp-server/src/index.js"],
        "cwd": "D:/Работа/js/qlik_table/mcp-server",
        "protocol": "legacy"
      }
    }
  }
}
```

- Kimi Code: `.kimi-code/mcp.json` с тем же `command`/`args`/`cwd`.
- `cwd` важен: `NL2SQL_TRACE` и `NL2SQL_CACHE` с относительными путями считаются от него.
- `protocol: "legacy"` — сервер на SDK 1.32 говорит по протоколу 2025-06-18; так клиент не
  тратит время на пробу ревизии 2026-07-28.

## 13. Измеренные характеристики (текущий датасет и endpoint)

- `nl_to_sql`: 3–7 с на вопрос (routerai + `deepseek/deepseek-v4.1-flash-1017`), с кэшем —
  мгновенно.
- Статическая часть промпта: примеры ~4 КБ (top-k 8 из `prompts/few-shot.json`) +
  семантика ~17,7 КБ + схема; ориентировочно ~8–9 тыс. токенов на вызов.
- `eval/questions.json` (49 кейсов) — holdout; в промпт не подмешивается.
- Трассировка: ~124 КБ на вопрос, файл уже ~33 МБ без ротации.
- `npm test`: зелёный (юнит-тесты IR, парсера, промпта, компилятора v1/v2, универсальности,
  примеров, валидации джойнов, расширенный набор компилятора — 139 проверок, сценарии —
  36 проверок, сценарный eval по lock — 40 проверок, смоук по stdio).
- `eval`: 49 кейсов; последний честный прогон (`NL2SQL_EXAMPLES=0`, `NL2SQL_CACHE=0`,
  таймаут 60 с на вопрос) — **49/49 L2 (100%)**, L0 нет. Уровни: L1 10/10, L2 16/16,
  L3 23/23. Все пять новых управленческих кейсов проходят на L2.
  `eval/report.json` хранит последний прогон. Few-shot (`prompts/few-shot.json`, top-k 8)
  и eval (`eval/questions.json`) разделены: holdout не попадает в промпт.

## 14. Известные ограничения

- Нет вложенных CTE (глубина 1), DISTINCT ON произвольных выражений и фильтра по алиасу окна
  (окно можно вывести, но не отфильтровать по нему).
- Несколько FK на одну таблицу и self-join выражаются только через роли
  (`requires_join: "table@id"`); без роли — явный отказ.
- `dim_date` не участвует в JOIN-путях (`role: calendar` пропускается).
- Вложенность выражений ≤10; CTE ≤5; ветки `union` — только v1-запросы.
- Медианы/перцентили и `row_count` не заданы готовыми мерами — добавляются в YAML
  (`percentile_cont(...)`, `COUNT(*)`); в `expr` перцентиль тоже доступен.
- Только PostgreSQL: диалект компилятора, интроспекция и pool завязаны на него.
- `nl_to_sql` не выполняет SQL; клиенту нужен второй вызов `execute_sql`.
- Нет HTTP-транспорта и multi-tenant: один процесс = один `DATABASE_URL` и один кэш.
- `limit` в IR до 10000, а `execute_sql` обрезает до `MAX_ROWS` (1000) — результат может
  молча усечься.
