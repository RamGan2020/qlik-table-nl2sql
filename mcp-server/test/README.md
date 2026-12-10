# Когда запускать тесты

Тесты делятся на три группы: **офлайн** (без БД и LLM), **с БД** (ключ LLM не нужен) и
**только вручную** (нужны и БД, и ключ). Ниже — что чем проверяется и когда это запускать.

---

## Офлайн: БД и ключ не нужны

Эти тесты быстрые, их можно запускать после любой мелкой правки.

- **`ir.js`** — zod-схема плана: лимиты, `any`/`all`, union, having.
  Запускать после правок `src/ir.js`.

- **`parse-llm.js`** — разбор JSON от модели: fenced-блоки, двойное экранирование, план без
  обёртки. Запускать после правок `src/llm.js` или парсера ответа.

- **`prompt.js`** — подстановка `${schemaText}`, `${semanticSection}`, `${examplesSection}`
  и hot-reload промпта. Запускать после правок `prompts/system-prompt.md`.

- **`examples.js`** — загрузчик few-shot из `prompts/few-shot.json` и top-k отбор: битый JSON,
  mtime, релевантность. Запускать после правок `prompts/few-shot.json` или `src/examples.js`.

- **`validate-joins.js`** — legacy-валидатор SQL и связей (`src/validate.js`, не на IR-пути).
  Запускать только при правках этого модуля или его правил.

Быстрый прогон всей группы:

```bash
node test/ir.js
node test/parse-llm.js
node test/prompt.js
node test/examples.js
node test/validate-joins.js
```

---

## С БД: ключ LLM не нужен

Нужна запущенная PostgreSQL (`docker compose up -d` в корне проекта).

- **`compiler.js`** — базовые планы v1 на реальных моделях и выполнение SQL на БД.
  Запускать после правок компилятора или моделей.

- **`compiler-v2.js`** — CTE, join, expr, план/факт, `latest_snapshot`, фильтры
  «мера против меры». Запускать после правок v2-компиляции.

- **`compiler-universal.js`** — схема-агностичность, авто-алиасы, fanout, альтернативные пути.
  Запускать после правок алиасов, BFS или связей.

- **`compiler-extended.js`** — расширенный набор (119 проверок): фильтры, окна, union,
  роли/self-join, срезы, время продажи. **Основной прогон после любых правок компилятора.**

- **`scenario.js`** — YAML-сценарий с вопросами на естественном языке: параметры, `columns`,
  подставной NL→SQL resolver (без LLM), рекомендации, strict-проверка колонок, inline/lock
  планы и HTML-отчёт.
  Запускать после правок `scenarios/`, `src/scenarios.js`, `src/nl2sql.js` или `src/report.js`.

- **`scenario-eval.js`** — сценарный eval: запускает только утверждённые планы из lock-файла
  и сверяет KPI, строки и рекомендации с `eval/scenarios/sales-review-2026.json`. LLM не
  вызывает. Запускать после изменения сценария, lock-файла, компилятора или данных.

- **`smoke.js`** — MCP-хендшейк по stdio, `tools/list`, guard, `refresh_schema`, отказ `DELETE`.
  Запускать после правок `index.js`, `guard.js` или схем инструментов.

Всё это вместе (плюс офлайн-группа) запускает:

```bash
npm test
```

Цепочка собрана через `&&`: если один файл упал, следующие не запустятся. Упавший тест
запускай отдельно, например:

```bash
node test/compiler-extended.js
```

---

## Только вручную: БД + LLM

- **`e2e.js`** — полный путь: вопрос → LLM → SQL → выполнение, один кейс.
  Требует `.env` с `MOONSHOT_API_KEY` и запущенную БД.

```bash
node test/e2e.js "За какое среднее время продается квартиры в 2026 году. Результат выведи по проектам"
```

Запускать после правок промпта или моделей, когда нужно проверить «как пользователь».
В `npm test` не входит: дороже и медленнее юнит-тестов.

- **Живой сценарий** — `node scripts/run-scenario.js sales-review --year 2026`.
  Без lock-файла прогоняет вопросы через LLM и формирует HTML; требует ключ и БД.
  С утверждённым lock-файлом LLM не вызывает. `scenario.js` в `npm test` использует
  подставной resolver и LLM не вызывает, `scenario-eval.js` — только lock.

---

## Что запускать в зависимости от изменений

- **Правил код компилятора или IR** → `npm test`.
- **Правил YAML-модели, связи, seed или schema** →
  `npm run check-models -- --require-db`, затем `npm test`, затем `npm run eval:check-refs`.
- **Правил сценарии или HTML-шаблон** → `npm test` (`scenario.js`, `scenario-eval.js`),
  затем `run_scenario` и визуально проверить файл в `reports/`. После правок вопроса или
  `columns` переутвердить планы: `node scripts/run-scenario.js <id> --approve-plan`.
- **Правил промпт, примеры или компилятор** →
  `npm test`, затем eval в честном режиме (см. ниже).
- **Проверяешь пользовательский сценарий** → `node test/e2e.js "вопрос"`.
- **Перед PR или релизом** → `npm test`, `check-models --require-db` и полный eval.

---

## Eval после правок промпта, моделей или компилятора

```powershell
# PowerShell
$env:NL2SQL_EXAMPLES='0'; $env:NL2SQL_CACHE='0'; npm run eval -- --min-score 90
```

```bat
:: cmd
set NL2SQL_EXAMPLES=0&& set NL2SQL_CACHE=0&& npm run eval -- --min-score 90
```

- Полный eval — 49 кейсов, ~4–7 минут и вызовы LLM.
- Таймаут одного `nl_to_sql` — 60 секунд по умолчанию, переопределяется `EVAL_LLM_TIMEOUT`.
- `NL2SQL_EXAMPLES=0` обязателен для независимой оценки: иначе те же 49 вопросов
  подмешиваются в промпт как few-shot и eval частично измеряет узнавание эталонов.
- `NL2SQL_CACHE=0` гарантирует, что повторный вопрос не вернёт старый SQL из кэша.

---

## Подготовка окружения

- **БД:** `docker compose up -d` в корне проекта; проверка — `docker compose ps`.
- **LLM:** ключ и endpoint в `mcp-server/.env` — только для `e2e.js` и `eval`.
- **После DDL:** если сервер уже запущен, вызовите `refresh_schema` или переподключите MCP.
  Тесты и eval поднимают новый процесс и видят схему сразу.
- **Кэш:** для чистых прогонов выставляйте `NL2SQL_CACHE=0`.

---

## Что не лежит в `test/`, но относится к проверкам

- `../scripts/check-models.js` — линт семантического ядра без LLM.
- `../eval/run.js` — регрессионный набор качества (`npm run eval`), пишет `eval/report.json`.
- `node ../eval/run.js --check-refs` — проверка эталонных SQL без LLM.
