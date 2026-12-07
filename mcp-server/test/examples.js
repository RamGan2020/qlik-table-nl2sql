// Юнит-тест few-shot загрузчика и top-k отбора (src/examples.js):
// отдельный prompts/few-shot.json + поведение на временном файле
// (перечитывание по mtime, битый JSON, отсутствие файла).
// Без БД и LLM. Запуск: node test/examples.js

import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createExamplesLoader, renderExamplesBlock, selectExamples } from '../src/examples.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const realFile = join(root, 'prompts', 'few-shot.json');

let passed = 0;
const failures = [];
function expect(cond, name, detail = '') {
  if (cond) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

const countQuestions = (block) => block.split('\n').filter((l) => l.startsWith('Вопрос:')).length;

// --- реальный prompts/few-shot.json ---
{
  const get = createExamplesLoader(realFile);
  const loaded = get();
  expect(loaded.list.length >= 10, 'few-shot: не меньше 10 примеров', `получено ${loaded.list.length}`);

  const block = renderExamplesBlock(loaded, 'Выручка по каналам продаж за 2025 год', 8);
  expect(block.includes('ПРИМЕРЫ ВОПРОСОВ'), 'блок начинается с заголовка');
  expect(block.includes('Выручка по каналам продаж за 2025 год'), 'top-k выбирает релевантный пример');
  expect(block.includes('FROM sales s JOIN channels c ON c.channel_id = s.channel_id'), 'блок содержит эталонный SQL');
  expect(countQuestions(block) <= 8, 'top-k: не больше 8 примеров', `получено ${countQuestions(block)}`);

  const selected = selectExamples(loaded.list, 'медианный срок продажи по каналам', 3);
  expect(selected.length === 3, 'selectExamples: ровно k примеров', `получено ${selected.length}`);
  expect(selected.some((c) => c.question.includes('Медианный срок продажи')),
    'selectExamples: релевантный пример попал в top-k', JSON.stringify(selected.map((c) => c.question)));

  const firstFive = renderExamplesBlock(loaded, '', 5);
  expect(countQuestions(firstFive) === 5, 'пустой вопрос: первые k по уровню', `получено ${countQuestions(firstFive)}`);
  expect(renderExamplesBlock({ list: [], raw: '[]' }) === '', 'пустой список -> пустой блок');
}

// --- временный файл: перечитывание, битый JSON, отсутствие ---
{
  const dir = mkdtempSync(join(tmpdir(), 'nl2sql-examples-'));
  const file = join(dir, 'questions.json');
  try {
    writeFileSync(file, JSON.stringify([
      { id: 'a', level: 2, question: 'Вопрос один', reference_sql: 'SELECT 1' },
      { id: 'b', level: 1, question: 'Вопрос два', reference_sql: 'SELECT 2' },
      { id: 'skip', question: '', reference_sql: 'SELECT 3' }, // без question — отфильтрован
    ]));
    const get = createExamplesLoader(file);
    let loaded = get();
    expect(loaded.list.length === 2, 'загрузка: 2 валидных кейса из 3', `получено ${loaded.list.length}`);

    writeFileSync(file, JSON.stringify([{ id: 'c', level: 1, question: 'Вопрос три', reference_sql: 'SELECT 3' }]));
    const { utimesSync } = await import('node:fs');
    utimesSync(file, new Date(Date.now() + 2000), new Date(Date.now() + 2000)); // гарантированно новый mtime
    loaded = get();
    expect(loaded.list.length === 1 && loaded.list[0].question === 'Вопрос три', 'перечитывание после изменения файла');
    expect(get().raw.includes('Вопрос три'), 'raw для ключа кэша меняется вместе с файлом');

    writeFileSync(file, '{ битый json');
    utimesSync(file, new Date(Date.now() + 4000), new Date(Date.now() + 4000));
    loaded = get();
    expect(loaded.list.length === 1 && loaded.list[0].question === 'Вопрос три', 'битый JSON: остаётся последняя рабочая версия');

    const getMissing = createExamplesLoader(join(dir, 'no-such-file.json'));
    expect(getMissing().list.length === 0 && renderExamplesBlock(getMissing()) === '', 'отсутствующий файл: пустой список и пустой блок');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${passed} проверок пройдено${failures.length ? `, ${failures.length} упало` : ''}.`);
if (failures.length) process.exitCode = 1;
