// Генерация HTML-отчёта сценария: KPI, рекомендации, SVG-графики и таблицы.
// Без внешних CDN и клиентского JS: страница автономна, печатается и открывается офлайн.
// Все динамические значения экранируются.

const ESCAPE = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPE[c]);
}

export function formatValue(value, digits = 2) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—';
    return value.toLocaleString('ru-RU', { maximumFractionDigits: digits });
  }
  const s = String(value);
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    return Number(s).toLocaleString('ru-RU', { maximumFractionDigits: digits });
  }
  return s;
}

function truncate(text, max = 34) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function numericRows(rows, x, y) {
  return (rows ?? [])
    .map((row) => ({ x: row[x], y: Number(row[y]) }))
    .filter((r) => r.x !== null && r.x !== undefined && Number.isFinite(r.y));
}

function svgBar({ title, rows, x, y, unit = '' }) {
  const data = numericRows(rows, x, y);
  if (!data.length) return `<div class="chart"><h3>${escapeHtml(title)}</h3><p class="muted">Нет данных</p></div>`;

  const width = 760;
  const rowH = 28;
  const gap = 10;
  const top = 16;
  const left = 190;
  const right = 110;
  const height = top * 2 + data.length * (rowH + gap);
  const max = Math.max(...data.map((d) => d.y), 1e-9);
  const plotW = width - left - right;

  const bars = data.map((d, i) => {
    const yy = top + i * (rowH + gap);
    const w = Math.max(1, (d.y / max) * plotW);
    return `
      <text x="${left - 10}" y="${yy + rowH / 2 + 5}" text-anchor="end" class="axis-label">${escapeHtml(truncate(d.x))}</text>
      <rect x="${left}" y="${yy}" width="${w.toFixed(1)}" height="${rowH}" rx="4" fill="#2f6feb"></rect>
      <text x="${left + w + 8}" y="${yy + rowH / 2 + 5}" class="value-label">${escapeHtml(formatValue(d.y, 1))}${unit ? ` ${escapeHtml(unit)}` : ''}</text>`;
  }).join('');

  return `<div class="chart">
    <h3>${escapeHtml(title)}</h3>
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(title)}" preserveAspectRatio="xMinYMin meet">
      ${bars}
    </svg>
  </div>`;
}

function svgLine({ title, rows, x, y, unit = '' }) {
  const data = numericRows(rows, x, y);
  if (!data.length) return `<div class="chart"><h3>${escapeHtml(title)}</h3><p class="muted">Нет данных</p></div>`;

  const width = 760;
  const height = 320;
  const left = 64;
  const right = 24;
  const top = 24;
  const bottom = 64;
  const plotW = width - left - right;
  const plotH = height - top - bottom;
  const max = Math.max(...data.map((d) => d.y), 1e-9);
  const min = 0;
  const stepX = data.length > 1 ? plotW / (data.length - 1) : 0;
  const points = data.map((d, i) => {
    const px = left + (data.length > 1 ? i * stepX : plotW / 2);
    const py = top + plotH - ((d.y - min) / (max - min || 1)) * plotH;
    return { ...d, px, py };
  });

  const grid = Array.from({ length: 5 }, (_, i) => {
    const py = top + (plotH / 4) * i;
    const val = max - ((max - min) / 4) * i;
    return `<line x1="${left}" y1="${py}" x2="${width - right}" y2="${py}" stroke="#e6e9ef" stroke-width="1"/>
      <text x="${left - 8}" y="${py + 4}" text-anchor="end" class="axis-label">${escapeHtml(formatValue(val, 1))}</text>`;
  }).join('');

  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.px.toFixed(1)} ${p.py.toFixed(1)}`).join(' ');
  const dots = points.map((p) => `
    <circle cx="${p.px.toFixed(1)}" cy="${p.py.toFixed(1)}" r="4" fill="#2f6feb">
      <title>${escapeHtml(p.x)}: ${escapeHtml(formatValue(p.y, 1))}${unit ? ` ${escapeHtml(unit)}` : ''}</title>
    </circle>`).join('');
  const labels = points.map((p, i) => {
    if (data.length > 8 && i % 2 !== 0) return '';
    return `<text x="${p.px.toFixed(1)}" y="${height - bottom + 22}" text-anchor="middle" class="axis-label">${escapeHtml(p.x)}</text>`;
  }).join('');

  return `<div class="chart">
    <h3>${escapeHtml(title)}</h3>
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(title)}" preserveAspectRatio="xMinYMin meet">
      ${grid}
      <path d="${path}" fill="none" stroke="#2f6feb" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
      ${dots}
      ${labels}
    </svg>
  </div>`;
}

function renderKpis(kpis) {
  if (!kpis?.length) return '';
  return `<section class="kpis">${kpis.map((k) => `
    <div class="kpi">
      <div class="kpi-label">${escapeHtml(k.label)}</div>
      <div class="kpi-value">${escapeHtml(k.value)}</div>
    </div>`).join('')}</section>`;
}

function renderRecommendations(groups) {
  const total = (groups ?? []).reduce((n, g) => n + g.items.length, 0);
  if (!total) {
    return `<section class="recommendations">
      <h2>Рекомендации</h2>
      <div class="rec info"><div class="rec-title">Критических отклонений не найдено</div>
      <p>Показатели в пределах заданных порогов сценария.</p></div>
    </section>`;
  }
  return `<section class="recommendations">
    <h2>Рекомендации</h2>
    ${groups.map((g) => `
      <div class="rec ${escapeHtml(g.severity ?? 'medium')}">
        <div class="rec-title">${escapeHtml(g.title)}</div>
        <ul>${g.items.map((it) => `<li>${escapeHtml(it.text)}</li>`).join('')}</ul>
      </div>`).join('')}
  </section>`;
}

function renderTable({ title, result }) {
  const columns = result?.columns ?? [];
  const rows = result?.rows ?? [];
  if (!columns.length) return `<section class="table-block"><h3>${escapeHtml(title)}</h3><p class="muted">Нет данных</p></section>`;
  return `<section class="table-block">
    <h3>${escapeHtml(title)}</h3>
    <div class="table-wrap">
      <table>
        <thead><tr>${columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>
        <tbody>
          ${rows.map((row) => `<tr>${columns.map((c) => `<td>${escapeHtml(formatValue(row[c]))}</td>`).join('')}</tr>`).join('')}
        </tbody>
      </table>
    </div>
  </section>`;
}

const SQL_SOURCE_LABELS = {
  llm: 'SQL сгенерирован LLM по вопросу',
  'approved-plan': 'утверждённый план из lock-файла, без LLM',
  'inline-plan': 'план утверждён прямо в сценарии',
};

function renderSqlDetails(queries) {
  const items = Object.entries(queries ?? {});
  if (!items.length) return '';
  return `<details class="sql">
    <summary>Вопросы сценария и SQL (${items.length})</summary>
    ${items.map(([id, q]) => {
      const head = q.question ? `${id}: ${q.question}` : id;
      const meta = [];
      if (q.source) meta.push(SQL_SOURCE_LABELS[q.source] ?? q.source);
      if (q.approvedAt) meta.push(`утверждён ${q.approvedAt}`);
      if (q.fromCache) meta.push('из кэша');
      return `<h4>${escapeHtml(head)}</h4>` +
        (meta.length ? `<p class="muted">${escapeHtml(meta.join(' · '))}</p>` : '') +
        (q.explanation ? `<p class="muted">${escapeHtml(q.explanation)}</p>` : '') +
        (q.plan ? `<details class="plan"><summary>IR-план</summary><pre>${escapeHtml(JSON.stringify(q.plan, null, 2))}</pre></details>` : '') +
        `<pre>${escapeHtml(q.sql)}</pre>`;
    }).join('')}
  </details>`;
}

const CSS = `
  :root { --ink:#1c2430; --muted:#667085; --line:#e6e9ef; --brand:#2f6feb; --bg:#f6f8fb; }
  * { box-sizing: border-box; }
  body { margin:0; padding:32px; background:var(--bg); color:var(--ink);
         font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
  .page { max-width: 1120px; margin: 0 auto; }
  header { margin-bottom: 24px; }
  h1 { margin: 0 0 8px; font-size: 30px; letter-spacing: -0.02em; }
  h2 { margin: 0 0 14px; font-size: 21px; }
  h3 { margin: 0 0 12px; font-size: 17px; }
  .muted { color: var(--muted); }
  .meta { color: var(--muted); font-size: 13px; }
  section { background:#fff; border:1px solid var(--line); border-radius:14px; padding:22px; margin-bottom:18px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; background:transparent; border:0; padding:0; }
  .kpi { background:#fff; border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
  .kpi-label { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .kpi-value { font-size:24px; font-weight:650; margin-top:4px; }
  .rec { border-left:4px solid var(--brand); background:#f8faff; border-radius:8px; padding:12px 16px; margin-bottom:10px; }
  .rec.high { border-left-color:#d92d20; background:#fff5f4; }
  .rec.medium { border-left-color:#f79009; background:#fffaf0; }
  .rec.info { border-left-color:#12b76a; background:#f3fdf8; }
  .rec-title { font-weight:650; margin-bottom:6px; }
  .rec ul { margin: 0; padding-left: 20px; }
  .rec li { margin: 4px 0; }
  .chart svg { width:100%; height:auto; display:block; }
  .axis-label { fill:#667085; font-size:12px; }
  .value-label { fill:#344054; font-size:12px; font-weight:600; }
  .table-wrap { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; font-size:14px; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); white-space:nowrap; }
  th { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  tbody tr:hover { background:#f9fafb; }
  details.sql { background:#fff; border:1px solid var(--line); border-radius:14px; padding:18px 22px; }
  details.sql summary { cursor:pointer; font-weight:600; }
  details.sql pre { background:#0f172a; color:#e2e8f0; padding:14px; border-radius:8px; overflow:auto; font-size:12px; }
  details.plan { margin:6px 0 10px; }
  details.plan summary { cursor:pointer; color:var(--muted); font-size:13px; }
  details.plan pre { background:#f2f4f8; color:#1c2430; padding:12px; border-radius:8px; overflow:auto; font-size:12px; }
  footer { color:var(--muted); font-size:12px; text-align:center; margin:24px 0 8px; }
  @media print { body { background:#fff; padding:0; } section, .kpi { break-inside: avoid; } }
`;

export function renderReport({ scenario, params, generatedAt, results, kpis, recommendations, queries }) {
  const charts = scenario.charts ?? [];
  const tables = scenario.tables ?? [];
  const paramsText = Object.entries(params ?? {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(' · ');

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(scenario.title)} — ${escapeHtml(scenario.id)}</title>
<style>${CSS}</style>
</head>
<body>
<div class="page">
  <header>
    <h1>${escapeHtml(scenario.title)}</h1>
    <div class="muted">${escapeHtml(scenario.description ?? '')}</div>
    <div class="meta">Сценарий: ${escapeHtml(scenario.id)}${paramsText ? ` · ${escapeHtml(paramsText)}` : ''} · сформировано ${escapeHtml(generatedAt)}</div>
  </header>
  ${renderKpis(kpis)}
  ${renderRecommendations(recommendations)}
  ${charts.length ? `<section><h2>Графики</h2>${charts.map((c) => (
    c.type === 'line'
      ? svgLine({ title: c.title, rows: results[c.query]?.rows, x: c.x, y: c.y, unit: c.unit })
      : svgBar({ title: c.title, rows: results[c.query]?.rows, x: c.x, y: c.y, unit: c.unit })
  )).join('')}</section>` : ''}
  ${tables.length ? `<section><h2>Таблицы</h2>${tables.map((t) => renderTable({ title: t.title, result: results[t.query] })).join('')}</section>` : ''}
  ${renderSqlDetails(queries)}
  <footer>Сформировано MCP-сервером qlik-table-nl2sql · данные получены read-only запросами</footer>
</div>
</body>
</html>`;
}
