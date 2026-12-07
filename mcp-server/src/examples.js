// Few-shot примеры для системного промпта: отдельный набор prompts/few-shot.json.
// Это НЕ eval-набор: eval/questions.json остаётся holdout-тестом и в промпт не попадает.
// Автоперечитывание по mtime: аналитик добавляет пример — следующий вопрос его уже видит.
// Битый JSON не применяется: остаётся последняя рабочая версия, предупреждение в stderr.

import { existsSync, readFileSync, statSync } from 'node:fs';

export function createExamplesLoader(file) {
  let cached = null; // { list: [{question, sql, level}], raw: string }
  let mtime = 0;

  return function getExamples() {
    try {
      const ms = existsSync(file) ? statSync(file).mtimeMs : 0;
      if (cached && ms === mtime) return cached;
      const raw = existsSync(file) ? readFileSync(file, 'utf8') : '[]';
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
            .filter((c) => c && typeof c.question === 'string' && typeof c.reference_sql === 'string'
              && c.question.trim() !== '' && c.reference_sql.trim() !== '')
            .map((c) => ({ question: c.question, sql: c.reference_sql, level: c.level ?? 9 }))
        : [];
      cached = { list, raw };
      mtime = ms;
      return cached;
    } catch (e) {
      process.stderr.write(`[examples] ошибка загрузки ${file}: ${e.message} — используется последняя рабочая версия\n`);
      return cached ?? { list: [], raw: '' };
    }
  };
}

const STOP_WORDS = new Set([
  'для', 'или', 'при', 'что', 'как', 'где', 'это', 'все', 'всех', 'каждому', 'каждый',
  'каждого', 'какие', 'каких', 'какой', 'сколько', 'за', 'по', 'на', 'в', 'во', 'с',
  'со', 'из', 'от', 'до', 'и', 'а', 'о', 'об', 'у', 'к', 'не', 'ли', 'же', 'бы', 'чем',
  'то', 'та', 'the', 'and', 'for', 'with',
]);

export function tokenizeQuestion(text) {
  return String(text)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function overlapScore(questionTokens, exampleQuestion) {
  if (!questionTokens.length) return 0;
  const example = new Set(tokenizeQuestion(exampleQuestion));
  let n = 0;
  for (const t of questionTokens) if (example.has(t)) n++;
  return n;
}

/**
 * Top-k релевантных примеров по лексическому пересечению с вопросом.
 * Без пересечений — первые k по уровню сложности. Детерминировано.
 */
export function selectExamples(list, question = '', limit = 8) {
  const items = [...(list ?? [])];
  if (!Number.isFinite(limit) || limit <= 0 || items.length <= limit) {
    return items.sort((a, b) => a.level - b.level);
  }
  const qt = tokenizeQuestion(question);
  const scored = items.map((c, idx) => ({ c, idx, score: overlapScore(qt, c.question) }));
  scored.sort((a, b) => b.score - a.score || a.c.level - b.c.level || a.idx - b.idx);
  return scored.slice(0, limit).map((x) => x.c).sort((a, b) => a.level - b.level);
}

// Блок для системного промпта; '' — примеров нет или они выключены.
export function renderExamplesBlock(loaded, question = '', limit = 8) {
  if (!loaded?.list?.length) return '';
  const items = selectExamples(loaded.list, question, limit);
  const L = [];
  L.push('ПРИМЕРЫ ВОПРОСОВ И ЭТАЛОННЫЕ SQL из этого проекта. Это справка по стилю данных —');
  L.push('алиасы, форматы чисел, фильтры дат, цепочки JOIN. Формат твоего ответа — ПЛАН (IR),');
  L.push('не SQL: собери план по правилам выше, эти примеры лишь показывают, какие SQL');
  L.push('ожидаются от компилятора.');
  for (const c of items) {
    L.push('', `Вопрос: ${c.question}`, `SQL: ${c.sql}`);
  }
  return L.join('\n');
}
