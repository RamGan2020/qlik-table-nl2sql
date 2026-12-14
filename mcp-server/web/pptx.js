// Генерация презентации PPTX по ответу AI-ассистента:
// титульный слайд с иллюстрацией, тезисы ответа, KPI, рекомендации,
// нативные графики (pptxgenjs), таблицы и завершающий слайд.

import PptxGenJS from 'pptxgenjs';
import { loadScenarios } from '../src/scenarios.js';
import { renderCoverPng, renderClosingPng, renderLogoPng } from './png.js';

const W = 13.333;
const H = 7.5;
const MARGIN_X = 0.62;
const CONTENT_W = W - MARGIN_X * 2; // 12.093
const BRAND = '2F6FEB';
const INK = '101828';
const MUTED = '667085';

const numberFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

const COLUMN_LABELS = {
  channel: 'Канал',
  object: 'Объект (ЖК)',
  building: 'Корпус',
  building_full: 'Объект и корпус',
  month: 'Месяц',
  revenue_rub: 'Выручка, ₽',
  revenue_mln: 'Выручка, млн ₽',
  revenue_2025_mln: 'Выручка 2025, млн ₽',
  revenue_2026_mln: 'Выручка 2026, млн ₽',
  revenue_change_pct: 'Изменение выручки, %',
  deals: 'Сделок',
  deals_2026: 'Сделок в 2026',
  deals_count: 'Сделок',
  avg_check_mln: 'Средний чек, млн ₽',
  avg_check_2026_mln: 'Средний чек 2026, млн ₽',
  avg_days: 'Ср. срок продажи, дней',
  avg_days_to_sale: 'Ср. срок продажи, дней',
  avg_days_to_sale_2026: 'Ср. срок продажи 2026, дней',
  mortgage_pct: 'Доля ипотеки, %',
  mortgage_share_2026_pct: 'Доля ипотеки 2026, %',
  plan_mln: 'План, млн ₽',
  fact_mln: 'Факт, млн ₽',
  plan_rev: 'План',
  fact_rev: 'Факт',
  completion_pct: 'Выполнение плана, %',
  gap_mln: 'Разрыв, млн ₽',
  deviation_mln: 'Отклонение, млн ₽',
  available_units: 'Свободных квартир',
  sold_90d: 'Продано за 90 дней',
  pace_per_month: 'Темп, кв./мес',
  months_of_supply: 'Запас, мес.',
  available_share_pct: 'Доля свободных, %',
  total_units: 'Всего квартир',
  plan_units: 'План, шт.',
  fact_units: 'Факт, шт.',
  plan_area: 'План, м²',
  fact_area: 'Факт, м²',
  avg_discount_pct: 'Средняя скидка, %',
  median_days: 'Медианный срок, дней',
  avg_days_to_sale_pct: 'Ср. срок, дней',
};

let cachedLogoData = null;
let cachedClosingData = null;

function logoData() {
  if (!cachedLogoData) {
    cachedLogoData = `data:image/png;base64,${renderLogoPng(180).toString('base64')}`;
  }
  return cachedLogoData;
}

function closingData() {
  if (!cachedClosingData) {
    cachedClosingData = `data:image/png;base64,${renderClosingPng(960, 540).toString('base64')}`;
  }
  return cachedClosingData;
}

function truncate(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function cleanInline(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatCell(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Да' : 'Нет';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? numberFormatter.format(value) : '—';
  }
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s)) return s.slice(0, 10);
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return numberFormatter.format(n);
  }
  return s;
}

function columnLabel(col, descriptions = {}) {
  if (COLUMN_LABELS[col]) return COLUMN_LABELS[col];
  const desc = descriptions?.[col];
  if (desc && String(desc).trim()) {
    const t = String(desc).trim();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  return String(col ?? '')
    .replace(/_/g, ' ')
    .replace(/^./, (c) => c.toUpperCase());
}

function parseMarkdownContent(text) {
  const blocks = [];
  const tables = [];
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let paragraph = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const value = cleanInline(paragraph.join(' '));
    if (value) blocks.push({ type: 'paragraph', text: value });
    paragraph = [];
  };

  const splitRow = (row) => row
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => cleanInline(c));

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trim();

    if (!line) {
      flushParagraph();
      i += 1;
      continue;
    }

    if (/^```/.test(line)) {
      flushParagraph();
      i += 1;
      const codeLines = [];
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      if (codeLines.length) {
        blocks.push({ type: 'paragraph', text: codeLines.join('\n').slice(0, 1200) });
      }
      continue;
    }

    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(lines[i + 1].trim())
    ) {
      flushParagraph();
      const headers = splitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitRow(lines[i].trim()));
        i += 1;
      }
      tables.push({ headers, rows });
      blocks.push({ type: 'table', index: tables.length - 1 });
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      blocks.push({ type: 'heading', text: cleanInline(heading[2]) });
      i += 1;
      continue;
    }

    const bullet = /^[-*•]\s+(.+)$/.exec(line);
    if (bullet) {
      flushParagraph();
      blocks.push({ type: 'bullet', text: cleanInline(bullet[1]) });
      i += 1;
      continue;
    }

    const numbered = /^\d+[.)]\s+(.+)$/.exec(line);
    if (numbered) {
      flushParagraph();
      blocks.push({ type: 'numbered', text: cleanInline(numbered[1]) });
      i += 1;
      continue;
    }

    paragraph.push(line);
    i += 1;
  }
  flushParagraph();
  return { blocks, tables };
}

function buildTextSlides(blocks) {
  const textBlocks = blocks.filter((b) => b.type !== 'table');
  if (!textBlocks.length) return [];
  const slides = [];
  let current = null;
  let currentTitle = 'Ключевые тезисы';
  let chars = 0;
  const maxChars = 720;
  const maxItems = 8;

  const newSlide = (title, continuation = false) => {
    current = {
      title: continuation ? truncate(`${title} (продолжение)`, 90) : truncate(title, 90),
      items: [],
    };
    slides.push(current);
    chars = 0;
  };

  for (const block of textBlocks) {
    if (block.type === 'heading') {
      currentTitle = block.text || currentTitle;
      if (current && current.items.length) current = null;
      continue;
    }
    if (!current) newSlide(currentTitle);
    const itemLen = block.text.length + 18;
    if (current.items.length && (current.items.length >= maxItems || chars + itemLen > maxChars)) {
      newSlide(currentTitle, true);
    }
    const bullet = block.type === 'bullet' || block.type === 'numbered';
    current.items.push({ text: block.text, bullet });
    chars += itemLen;
  }

  return slides.filter((s) => s.items.length > 0);
}

function addFooter(slide, text = 'AI-ассистент руководителя · данные из корпоративной базы (read-only)') {
  slide.addText(text, {
    x: MARGIN_X, y: 7.08, w: 9.8, h: 0.25,
    fontFace: 'Arial', fontSize: 8.5, color: '98A2B3',
  });
  slide.addText(new Date().toLocaleDateString('ru-RU'), {
    x: 11.2, y: 7.08, w: 1.5, h: 0.25,
    fontFace: 'Arial', fontSize: 8.5, color: '98A2B3', align: 'right',
  });
}

function addContentHeader(pptx, slide, title, subtitle = '') {
  slide.background = { color: 'FFFFFF' };
  slide.addShape(pptx.ShapeType.rect, {
    x: 0, y: 0, w: W, h: 0.11,
    fill: { color: BRAND }, line: { color: BRAND, width: 0 },
  });
  const titleLen = String(title || '').length;
  const titleSize = titleLen > 110 ? 18 : titleLen > 75 ? 20 : 24;
  slide.addText(String(title || ''), {
    x: MARGIN_X, y: 0.31, w: 11.25, h: 0.58,
    fontFace: 'Arial', fontSize: titleSize, bold: true, color: INK, valign: 'middle',
  });
  if (subtitle) {
    slide.addText(String(subtitle), {
      x: MARGIN_X, y: 0.87, w: 11.25, h: 0.32,
      fontFace: 'Arial', fontSize: 11.5, color: MUTED, valign: 'middle',
    });
  }
  slide.addImage({ data: logoData(), x: 12.2, y: 0.28, w: 0.58, h: 0.58 });
}

function addTitleSlide(pptx, { title, subtitle, dateLine }) {
  const slide = pptx.addSlide();
  slide.background = { color: '0B1B4D' };
  slide.addImage({
    data: `data:image/png;base64,${renderCoverPng(pptx.__coverValues || []).toString('base64')}`,
    x: 0, y: 0, w: W, h: H,
  });
  slide.addText('AI-АНАЛИТИКА ДЛЯ РУКОВОДИТЕЛЯ', {
    x: 0.72, y: 0.78, w: 6.3, h: 0.3,
    fontFace: 'Arial', fontSize: 11, bold: true, color: 'C7D7FE',
  });
  const titleText = String(title || 'Аналитический отчёт');
  const titleSize = titleText.length > 110 ? 26 : titleText.length > 65 ? 30 : 34;
  slide.addText(titleText, {
    x: 0.72, y: 1.28, w: 6.15, h: 2.2,
    fontFace: 'Arial', fontSize: titleSize, bold: true, color: 'FFFFFF', valign: 'top',
  });
  if (subtitle) {
    slide.addText(subtitle, {
      x: 0.72, y: 3.55, w: 6.0, h: 1.65,
      fontFace: 'Arial', fontSize: subtitle.length > 230 ? 12.5 : 15, color: 'DCE7FF', valign: 'top',
    });
  }
  slide.addText(dateLine, {
    x: 0.72, y: 6.55, w: 6.0, h: 0.35,
    fontFace: 'Arial', fontSize: 11, color: 'AEBFEA',
  });
  return slide;
}

function addTextSlide(pptx, textSlide) {
  const slide = pptx.addSlide();
  addContentHeader(pptx, slide, textSlide.title);
  const totalChars = textSlide.items.reduce((sum, it) => sum + it.text.length, 0);
  const fontSize = totalChars > 950 ? 12 : totalChars > 650 ? 13.5 : 15.5;
  const runs = [];
  textSlide.items.forEach((item) => {
    runs.push({
      text: item.text,
      options: {
        bullet: item.bullet ? { code: '2022' } : false,
        breakLine: true,
        paraSpaceAfter: 8,
        color: '1D2939',
        fontSize,
        fontFace: 'Arial',
      },
    });
  });
  slide.addText(runs, {
    x: MARGIN_X, y: 1.42, w: CONTENT_W, h: 5.45,
    valign: 'top', fontFace: 'Arial', color: '1D2939',
  });
  addFooter(slide);
  return slide;
}

function addTableSlides(pptx, { title, subtitle = '', columns = [], rows = [], descriptions = {}, maxRowsPerSlide = 10 }) {
  if (!columns.length) return 0;
  const allRows = rows.slice(0, 40);
  const chunks = [];
  for (let i = 0; i < allRows.length; i += maxRowsPerSlide) {
    chunks.push(allRows.slice(i, i + maxRowsPerSlide));
  }
  if (!chunks.length) chunks.push([]);
  const headerLabels = columns.map((c) => columnLabel(c, descriptions));
  const fontSize = columns.length > 7 ? 8.5 : columns.length > 5 ? 9.5 : 10.5;

  const rawWidths = columns.map((c, ci) => {
    const headerLen = String(headerLabels[ci]).length;
    const maxCellLen = chunks.flat().reduce((max, row) => Math.max(max, String(formatCell(row?.[c])).length), 0);
    return Math.max(headerLen, Math.min(maxCellLen, 26), 6);
  });
  const sum = rawWidths.reduce((a, b) => a + b, 0) || 1;
  const colW = rawWidths.map((v) => Math.max(0.85, (v / sum) * CONTENT_W));
  const colWSum = colW.reduce((a, b) => a + b, 0);
  if (colWSum > CONTENT_W) {
    const k = CONTENT_W / colWSum;
    for (let i = 0; i < colW.length; i++) colW[i] = Math.max(0.7, colW[i] * k);
  }

  chunks.forEach((chunk, chunkIndex) => {
    const slide = pptx.addSlide();
    addContentHeader(
      pptx,
      slide,
      chunkIndex === 0 ? title : `${title} (продолжение)`,
      subtitle,
    );
    const tableRows = [headerLabels.map((label) => ({
      text: label,
      options: {
        bold: true,
        color: 'FFFFFF',
        fill: { color: BRAND },
        fontSize,
        fontFace: 'Arial',
        align: 'left',
        valign: 'middle',
      },
    }))];
    chunk.forEach((row, rowIndex) => {
      tableRows.push(columns.map((c) => ({
        text: formatCell(row?.[c]),
        options: {
          color: '1D2939',
          fill: { color: rowIndex % 2 === 0 ? 'FFFFFF' : 'F7F9FC' },
          fontSize,
          fontFace: 'Arial',
          align: 'left',
          valign: 'middle',
        },
      })));
    });
    const rowCount = chunk.length + 1;
    const rowHeight = rowCount > 10 ? 0.42 : 0.46;
    slide.addTable(tableRows, {
      x: MARGIN_X,
      y: 1.45,
      w: CONTENT_W,
      colW,
      rowH: rowHeight,
      border: { type: 'solid', pt: 0.5, color: 'E4E7EC' },
      margin: 0.05,
      valign: 'middle',
      fontFace: 'Arial',
    });
    addFooter(slide);
  });
  return chunks.length;
}

function addKpiSlide(pptx, { title, subtitle = '', kpis = [] }) {
  const items = kpis.filter((k) => k && (k.label || k.value !== undefined)).slice(0, 8);
  if (!items.length) return null;
  const slide = pptx.addSlide();
  addContentHeader(pptx, slide, title, subtitle);
  const cols = items.length <= 4 ? 2 : items.length <= 6 ? 3 : 4;
  const rows = Math.ceil(items.length / cols);
  const gap = 0.26;
  const tileW = (CONTENT_W - gap * (cols - 1)) / cols;
  const maxTileH = 2.15;
  const availableH = 5.35;
  const tileH = Math.min(maxTileH, (availableH - gap * (rows - 1)) / Math.max(1, rows));
  const totalH = rows * tileH + (rows - 1) * gap;
  const startY = 1.5 + Math.max(0, (5.45 - totalH) / 2);

  items.forEach((k, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = MARGIN_X + col * (tileW + gap);
    const y = startY + row * (tileH + gap);
    slide.addShape(pptx.ShapeType.roundRect, {
      x, y, w: tileW, h: tileH, rectRadius: 0.1,
      fill: { color: 'F4F7FE' },
      line: { color: 'D6E2FA', width: 1 },
    });
    slide.addText(String(k.label ?? '').toUpperCase(), {
      x: x + 0.22, y: y + 0.16, w: tileW - 0.44, h: Math.min(0.55, tileH * 0.32),
      fontFace: 'Arial', fontSize: items.length > 6 ? 9 : 10, bold: true, color: MUTED, valign: 'top',
    });
    const value = String(k.value ?? '—');
    slide.addText(value, {
      x: x + 0.22, y: y + tileH * 0.34, w: tileW - 0.44, h: tileH * 0.56,
      fontFace: 'Arial', fontSize: value.length > 12 ? 20 : 28, bold: true, color: '1D4ED8', valign: 'middle',
    });
  });
  addFooter(slide);
  return slide;
}

const SEVERITY_STYLES = {
  high: { color: 'D92D20', bg: 'FFF5F4', label: 'Высокий приоритет' },
  medium: { color: 'F79009', bg: 'FFFAF0', label: 'Средний приоритет' },
  info: { color: '12B76A', bg: 'F3FDF8', label: 'Информация' },
};

function addRecommendationsSlides(pptx, { title, subtitle = '', recommendations = [] }) {
  const groups = recommendations.filter((g) => g && (g.title || g.items?.length));
  if (!groups.length) return 0;
  let slidesCount = 0;
  let slide = null;
  let y = 0;

  const openSlide = (continuation = false) => {
    slide = pptx.addSlide();
    addContentHeader(
      pptx,
      slide,
      continuation ? `${title} (продолжение)` : title,
      continuation ? '' : subtitle,
    );
    y = 1.45;
    slidesCount += 1;
  };

  openSlide(false);
  for (const group of groups) {
    const style = SEVERITY_STYLES[group.severity] || SEVERITY_STYLES.medium;
    const items = (group.items || []).map((it) => String(it?.text ?? it ?? '')).filter(Boolean);
    if (!items.length) continue;
    const lines = items.reduce((sum, text) => sum + Math.max(1, Math.ceil(text.length / 105)), 0);
    const blockH = 0.52 + lines * 0.3 + items.length * 0.06;
    if (y + blockH > 6.92) openSlide(true);

    slide.addShape(pptx.ShapeType.roundRect, {
      x: MARGIN_X, y, w: CONTENT_W, h: blockH, rectRadius: 0.08,
      fill: { color: style.bg }, line: { color: style.bg, width: 0 },
    });
    slide.addShape(pptx.ShapeType.rect, {
      x: MARGIN_X, y: y + 0.06, w: 0.08, h: blockH - 0.12,
      fill: { color: style.color }, line: { color: style.color, width: 0 },
    });
    slide.addText(String(group.title || 'Рекомендация'), {
      x: MARGIN_X + 0.28, y: y + 0.1, w: CONTENT_W - 0.5, h: 0.32,
      fontFace: 'Arial', fontSize: 13.5, bold: true, color: '1D2939', valign: 'middle',
    });
    slide.addText(String(style.label), {
      x: MARGIN_X + CONTENT_W - 2.1, y: y + 0.1, w: 1.8, h: 0.32,
      fontFace: 'Arial', fontSize: 9.5, bold: true, color: style.color, align: 'right', valign: 'middle',
    });
    const bulletRuns = items.map((text) => ({
      text,
      options: {
        bullet: { code: '2022' },
        breakLine: true,
        paraSpaceAfter: 4,
        fontFace: 'Arial',
        fontSize: 11.5,
        color: '344054',
      },
    }));
    slide.addText(bulletRuns, {
      x: MARGIN_X + 0.3, y: y + 0.45, w: CONTENT_W - 0.55, h: blockH - 0.52,
      fontFace: 'Arial', valign: 'top',
    });
    y += blockH + 0.18;
  }
  if (slide) addFooter(slide);
  return slidesCount;
}

function addChartSlide(pptx, {
  title,
  subtitle = '',
  type = 'bar',
  labels = [],
  values = [],
  seriesName = 'Значение',
  unit = '',
  horizontal = false,
}) {
  const points = labels.map((label, i) => ({ label: String(label ?? ''), value: Number(values[i]) }))
    .filter((p) => p.label && Number.isFinite(p.value));
  if (points.length < 2) return null;

  const dataPoints = points.slice(0, 14);
  const slide = pptx.addSlide();
  addContentHeader(pptx, slide, title, subtitle);

  const chartType = type === 'line' ? pptx.ChartType.line : pptx.ChartType.bar;
  const opts = {
    x: MARGIN_X,
    y: 1.42,
    w: CONTENT_W,
    h: 5.35,
    showLegend: false,
    showTitle: false,
    chartColors: ['2F6FEB', '6D5EFC'],
    catAxisLabelFontFace: 'Arial',
    catAxisLabelFontSize: dataPoints.length > 10 ? 9 : 11,
    catAxisLabelColor: '475467',
    valAxisLabelFontFace: 'Arial',
    valAxisLabelFontSize: 10,
    valAxisLabelColor: '667085',
    valGridLine: { style: 'solid', color: 'E4E7EC' },
    catGridLine: { style: 'none' },
    showValue: type !== 'line',
    dataLabelFontFace: 'Arial',
    dataLabelFontSize: 9.5,
    dataLabelColor: '344054',
  };
  if (type === 'line') {
    opts.lineSize = 3;
    opts.lineDataSymbolSize = 8;
  } else {
    opts.barDir = horizontal ? 'bar' : 'col';
    opts.barGapWidthPct = 55;
  }
  slide.addChart(chartType, [{
    name: seriesName,
    labels: dataPoints.map((p) => p.label),
    values: dataPoints.map((p) => p.value),
  }], opts);

  if (unit) {
    slide.addText(`Единицы измерения: ${unit}`, {
      x: MARGIN_X, y: 6.78, w: CONTENT_W, h: 0.25,
      fontFace: 'Arial', fontSize: 9.5, color: MUTED,
    });
  }
  addFooter(slide);
  return slide;
}

function isNumericValue(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  return /^-?\d+(\.\d+)?$/.test(value.trim());
}

function isMostlyNumeric(rows, col) {
  const values = rows.map((r) => r?.[col]).filter((v) => v !== null && v !== undefined && v !== '');
  if (!values.length) return false;
  return values.filter(isNumericValue).length / values.length >= 0.8;
}

function numericScore(name) {
  const s = String(name).toLowerCase();
  let score = 0;
  if (/revenue|выручк|amount|sum|price|факт|fact/.test(s)) score += 5;
  if (/plan|план/.test(s)) score += 2;
  if (/deals|count|qty|units|сдел/.test(s)) score += 1;
  if (/avg|средн|days|pct|share|%/.test(s)) score -= 2;
  return score;
}

function unitForColumn(col) {
  const s = String(col).toLowerCase();
  if (/mln|млн/.test(s)) return 'млн ₽';
  if (/rub|price|revenue(?!_mln)|выручк/.test(s) && !/pct|share|%/.test(s)) return '₽';
  if (/pct|share|percent|доля|%/.test(s)) return '%';
  if (/days|дней/.test(s)) return 'дней';
  if (/area/.test(s)) return 'м²';
  if (/units|deals|count|сдел/.test(s)) return 'шт.';
  return '';
}

function findChartData(columns, rows) {
  if (!Array.isArray(rows) || rows.length < 2 || !Array.isArray(columns) || columns.length < 2) return null;
  const nonNumeric = columns.filter((c) => !isMostlyNumeric(rows, c));
  const labelCol = nonNumeric[0] || columns[0];
  const numericCols = columns.filter((c) => c !== labelCol && isMostlyNumeric(rows, c));
  if (!numericCols.length) return null;
  const sortedNumeric = [...numericCols].sort((a, b) => numericScore(b) - numericScore(a));
  const valueCol = sortedNumeric[0];
  let labels = [];
  let values = [];
  for (const row of rows) {
    const rawLabel = row?.[labelCol];
    const value = Number(row?.[valueCol]);
    if (rawLabel === null || rawLabel === undefined || rawLabel === '') continue;
    if (!Number.isFinite(value)) continue;
    labels.push(String(rawLabel));
    values.push(value);
  }
  if (labels.length < 2) return null;

  const looksTime = labels.every((l) => /^\d{4}[-/]\d{1,2}/.test(l) || /^\d{4}$/.test(l) || /^\d{2}\.\d{4}$/.test(l));
  if (!looksTime) {
    const paired = labels.map((label, i) => ({ label, value: values[i] }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 12);
    labels = paired.map((p) => p.label);
    values = paired.map((p) => p.value);
  } else if (labels.length > 24) {
    labels = labels.slice(0, 24);
    values = values.slice(0, 24);
  }

  return {
    type: looksTime ? 'line' : 'bar',
    labels,
    values,
    labelCol,
    valueCol,
    seriesName: columnLabel(valueCol),
    labelName: columnLabel(labelCol),
    unit: unitForColumn(valueCol),
    horizontal: !looksTime && (labels.length > 5 || labels.some((l) => l.length > 14)),
  };
}

function scenarioDescriptions(def, queryId) {
  const query = def?.queries?.find((q) => q.id === queryId);
  const out = {};
  for (const col of query?.columns ?? []) {
    if (col?.name && col.description) out[col.name] = col.description;
  }
  return out;
}

function scenarioParamsText(params) {
  const entries = Object.entries(params || {});
  if (!entries.length) return '';
  return entries.map(([k, v]) => `${k}: ${v}`).join(' · ');
}

function addScenarioSlides(pptx, payload, def, meta) {
  const title = payload.scenario?.title || 'Обзор продаж и рекомендации';
  const scenarioId = payload.scenario?.id || def?.id || 'scenario';
  const paramsText = scenarioParamsText(payload.params);
  meta.reportUrl = payload.reportUrl || meta.reportUrl;

  if (Array.isArray(payload.kpis) && payload.kpis.length) {
    addKpiSlide(pptx, {
      title,
      subtitle: paramsText || payload.scenario?.description || '',
      kpis: payload.kpis,
    });
  }

  if (Array.isArray(payload.recommendations) && payload.recommendations.length) {
    addRecommendationsSlides(pptx, {
      title: 'Рекомендации по результатам анализа',
      subtitle: `${title}${paramsText ? ` · ${paramsText}` : ''}`,
      recommendations: payload.recommendations,
    });
  }

  const results = payload.results || {};
  const charts = Array.isArray(def?.charts) ? def.charts : [];
  for (const spec of charts) {
    const result = results[spec.query];
    const rows = result?.rows;
    if (!Array.isArray(rows) || rows.length < 2) continue;
    const series = findChartData([spec.x, spec.y], rows);
    const labels = rows.map((r) => r?.[spec.x]);
    const values = rows.map((r) => Number(r?.[spec.y]));
    if (series || labels.length >= 2) {
      const plannedBar = spec.type !== 'line';
      const horizontal = plannedBar && (labels.length > 5 || labels.some((l) => String(l ?? '').length > 14));
      addChartSlide(pptx, {
        title: spec.title || 'График',
        subtitle: `${title}${paramsText ? ` · ${paramsText}` : ''}`,
        type: spec.type === 'line' ? 'line' : 'bar',
        labels,
        values,
        seriesName: columnLabel(spec.y),
        unit: spec.unit || unitForColumn(spec.y),
        horizontal,
      });
    }
  }

  const tables = Array.isArray(def?.tables) && def.tables.length
    ? def.tables
    : Object.entries(results)
      .filter(([, r]) => Array.isArray(r?.rows) && r.rows.length > 0)
      .slice(0, 3)
      .map(([key]) => ({ title: key, query: key }));

  for (const spec of tables) {
    const result = results[spec.query];
    if (!result || !Array.isArray(result.columns) || !Array.isArray(result.rows)) continue;
    addTableSlides(pptx, {
      title: spec.title || 'Данные',
      subtitle: `${title}${paramsText ? ` · ${paramsText}` : ''}`,
      columns: result.columns,
      rows: result.rows,
      descriptions: scenarioDescriptions(def, spec.query),
      maxRowsPerSlide: 10,
    });
  }
  return scenarioId;
}

function addQueryToolSlides(pptx, payload) {
  const columns = Array.isArray(payload.columns)
    ? payload.columns
    : (Array.isArray(payload.rows) && payload.rows[0] ? Object.keys(payload.rows[0]) : []);
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  if (!columns.length || !rows.length) return 0;
  const questionRaw = cleanInline(payload.question || 'Результат запроса');
  const questionTitle = truncate(questionRaw, 95);
  let added = 0;

  if (rows.length === 1) {
    const kpis = columns.slice(0, 8).map((c) => ({
      label: columnLabel(c),
      value: formatCell(rows[0]?.[c]),
    }));
    if (addKpiSlide(pptx, { title: 'Результат запроса', subtitle: questionTitle, kpis })) added += 1;
    return added;
  }

  const chart = findChartData(columns, rows);
  if (chart) {
    const chartTitle = truncate(`${chart.seriesName} по «${chart.labelName}»`, 90);
    if (addChartSlide(pptx, {
      title: chartTitle,
      subtitle: questionTitle,
      type: chart.type,
      labels: chart.labels,
      values: chart.values,
      seriesName: chart.seriesName,
      unit: chart.unit,
      horizontal: chart.horizontal,
    })) added += 1;
  }

  const maxRows = 30;
  const shownRows = rows.slice(0, maxRows);
  const total = payload.rowCount ?? rows.length;
  added += addTableSlides(pptx, {
    title: 'Результат запроса',
    subtitle: `${questionTitle}${total > shownRows.length ? ` · показаны первые ${shownRows.length} из ${total}` : ` · строк: ${total}`}`,
    columns,
    rows: shownRows,
    maxRowsPerSlide: 10,
  });
  return added;
}

function extractCoverValues(tools, scenarioDefs) {
  for (const tool of tools) {
    if (tool.name === 'run_scenario' && tool.payload?.results) {
      const payload = tool.payload;
      const def = scenarioDefs.find((s) => s.id === payload.scenario?.id);
      if (def?.charts?.length) {
        for (const spec of def.charts) {
          const rows = payload.results[spec.query]?.rows;
          if (Array.isArray(rows) && rows.length >= 2) {
            const vals = rows.map((r) => Number(r?.[spec.y])).filter((v) => Number.isFinite(v));
            if (vals.length >= 2) return vals;
          }
        }
      }
      for (const result of Object.values(payload.results)) {
        if (!Array.isArray(result?.rows) || !Array.isArray(result?.columns)) continue;
        const data = findChartData(result.columns, result.rows);
        if (data?.values?.length >= 2) return data.values;
      }
    }
    if (tool.name === 'query_database' && Array.isArray(tool.payload?.rows)) {
      const payload = tool.payload;
      const columns = payload.columns || Object.keys(payload.rows[0] || {});
      const data = findChartData(columns, payload.rows);
      if (data?.values?.length >= 2) return data.values;
    }
  }
  return [];
}

export async function buildPresentation({ question = '', content = '', tools = [], scenariosDir } = {}) {
  const toolList = Array.isArray(tools)
    ? tools.filter((t) => t && t.ok !== false && t.payload && typeof t.payload === 'object')
    : [];

  let scenarioDefs = [];
  try {
    scenarioDefs = loadScenarios(scenariosDir);
  } catch {
    scenarioDefs = [];
  }

  const { blocks, tables: answerTables } = parseMarkdownContent(String(content ?? '').slice(0, 60000));
  const textSlides = buildTextSlides(blocks);

  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'AI-ассистент руководителя';
  pptx.company = 'qlik-table-agent';
  pptx.lang = 'ru-RU';
  pptx.theme = { headFontFace: 'Arial', bodyFontFace: 'Arial', lang: 'ru-RU' };

  const firstParagraph = blocks.find((b) => b.type === 'paragraph' || b.type === 'bullet' || b.type === 'numbered');
  const scenarioPayload = toolList.find((t) => t.name === 'run_scenario')?.payload;
  const coverTitle = truncate(
    cleanInline(question) || scenarioPayload?.scenario?.title || textSlides[0]?.title || 'Аналитический отчёт',
    115,
  );
  const coverSubtitle = truncate(
    firstParagraph?.text || scenarioPayload?.scenario?.description || '',
    240,
  );
  pptx.__coverValues = extractCoverValues(toolList, scenarioDefs);

  const dateLine = `Сформировано ${new Date().toLocaleString('ru-RU', {
    day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })}`;

  pptx.title = coverTitle;
  pptx.subject = coverSubtitle;

  addTitleSlide(pptx, { title: coverTitle, subtitle: coverSubtitle, dateLine });

  for (const textSlide of textSlides.slice(0, 6)) {
    addTextSlide(pptx, textSlide);
  }

  for (const table of answerTables.slice(0, 3)) {
    addTableSlides(pptx, {
      title: 'Таблица из ответа',
      subtitle: '',
      columns: table.headers,
      rows: table.rows.map((row) => Object.fromEntries(table.headers.map((h, i) => [h, row[i] ?? '']))),
      maxRowsPerSlide: 10,
    });
  }

  const meta = { reportUrl: null };
  for (const tool of toolList) {
    if (tool.name === 'run_scenario') {
      const def = scenarioDefs.find((s) => s.id === tool.payload?.scenario?.id);
      addScenarioSlides(pptx, tool.payload, def, meta);
    } else if (tool.name === 'query_database') {
      addQueryToolSlides(pptx, tool.payload);
    }
  }

  // Завершающий слайд
  const closing = pptx.addSlide();
  closing.background = { color: '081A45' };
  closing.addImage({ data: closingData(), x: 0, y: 0, w: W, h: H });
  closing.addText('Сводка сформирована AI-ассистентом', {
    x: 0.72, y: 2.25, w: 7.2, h: 0.65,
    fontFace: 'Arial', fontSize: 28, bold: true, color: 'FFFFFF',
  });
  closing.addText('Данные получены из корпоративной базы в режиме только чтения', {
    x: 0.72, y: 3.05, w: 7.2, h: 0.5,
    fontFace: 'Arial', fontSize: 14, color: 'DCE7FF',
  });
  closing.addText(meta.reportUrl ? 'Полный отчёт доступен в интерфейсе ассистента' : dateLine, {
    x: 0.72, y: 6.3, w: 7.5, h: 0.4,
    fontFace: 'Arial', fontSize: 11, color: 'AEBFEA',
  });

  const buffer = await pptx.write({ outputType: 'nodebuffer' });
  return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
}
