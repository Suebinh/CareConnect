// CSV and PDF files for report exports (sprint log #232-236).
//
// Callers pass rows that already came from the de-identified view; every row
// still goes through deidentify.stripIdentifiers first, and only the listed
// columns are written, so a stray field can never end up in a file (#235).
//
// The PDF writer is deliberately tiny (no dependency): Letter pages, built-in
// Helvetica, a title, an optional bar chart, and a table that continues onto
// new pages. Text outside Latin-1 is replaced with '?'.

const { stripIdentifiers } = require('./deidentify.service');

// ---------- CSV ----------

// Cells starting with = + - @ (or tab/CR) can run as formulas in Excel/Sheets.
// Prefix text cells like that with ' so they stay text. Numbers are left alone.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function toCsv({ columns, rows }) {
  const clean = await stripIdentifiers(rows);
  const lines = [columns.map((c) => csvCell(c.label)).join(',')];
  for (const r of clean) lines.push(columns.map((c) => csvCell(r[c.key])).join(','));
  return Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8'); // BOM so Excel reads UTF-8
}

// ---------- PDF ----------

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 50;
const ROW_H = 16;

const latin1 = (s) => String(s ?? '').replace(/[–—]/g, '-').replace(/[‘’]/g, "'").replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
const pdfText = (s) => latin1(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
// Helvetica averages ~0.5em per character; good enough to truncate cells.
const fits = (s, width, size) => {
  const text = latin1(s);
  const max = Math.floor(width / (size * 0.52));
  return text.length <= max ? text : text.slice(0, Math.max(1, max - 1)) + '.';
};

function text(x, y, s, { size = 9, bold = false, gray = 0 } = {}) {
  return `BT /${bold ? 'F2' : 'F1'} ${size} Tf ${gray} g ${x.toFixed(1)} ${y.toFixed(1)} Td (${pdfText(s)}) Tj ET\n`;
}

// Bars: [{ label, value }]. Draws inside the box (x, y = bottom-left).
function barChart({ bars, x, y, width, height, title }) {
  let out = text(x, y + height + 8, title, { size: 11, bold: true });
  const max = Math.max(1, ...bars.map((b) => b.value));
  const step = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / step) * step;
  const plotX = x + 30;
  const plotW = width - 30;
  // gridlines + y labels
  for (let i = 0; i <= 4; i++) {
    const v = (top / 4) * i;
    const gy = y + (height * i) / 4;
    out += `0.85 G 0.5 w ${plotX} ${gy.toFixed(1)} m ${plotX + plotW} ${gy.toFixed(1)} l S\n`;
    out += text(x, gy - 3, Number.isInteger(v) ? String(v) : v.toFixed(1), { size: 7, gray: 0.4 });
  }
  const slot = plotW / Math.max(1, bars.length);
  const barW = Math.max(2, slot * 0.7);
  const labelEvery = Math.ceil(bars.length / 12);
  bars.forEach((b, i) => {
    const h = (b.value / top) * height;
    const bx = plotX + i * slot + (slot - barW) / 2;
    if (h > 0) out += `0.02 0.58 0.78 rg ${bx.toFixed(1)} ${y} ${barW.toFixed(1)} ${h.toFixed(1)} re f\n`;
    if (i % labelEvery === 0) out += text(bx, y - 10, b.label, { size: 6, gray: 0.35 });
  });
  return out;
}

function buildPdf({ title, subtitle, columns, rows, chart }) {
  const pages = [];
  const usable = PAGE_W - MARGIN * 2;
  const totalWeight = columns.reduce((s, c) => s + (c.width || 1), 0);
  const colX = [];
  let cx = MARGIN;
  for (const c of columns) { colX.push(cx); cx += (usable * (c.width || 1)) / totalWeight; }
  const colW = columns.map((c) => (usable * (c.width || 1)) / totalWeight);

  let content = '';
  let y = PAGE_H - MARGIN;
  const header = () => {
    let h = '';
    columns.forEach((c, i) => { h += text(colX[i], y, fits(c.label, colW[i] - 4, 8), { size: 8, bold: true }); });
    h += `0 G 0.7 w ${MARGIN} ${(y - 5).toFixed(1)} m ${PAGE_W - MARGIN} ${(y - 5).toFixed(1)} l S\n`;
    y -= ROW_H + 2;
    return h;
  };
  const newPage = () => { pages.push(content); content = ''; y = PAGE_H - MARGIN; content += header(); };

  content += text(MARGIN, y, title, { size: 18, bold: true });
  y -= 18;
  if (subtitle) { content += text(MARGIN, y, subtitle, { size: 9, gray: 0.35 }); y -= 14; }
  content += text(MARGIN, y, 'De-identified CareConnect data. No patient names or contact details.', { size: 8, gray: 0.45 });
  y -= 24;
  if (chart && chart.bars.length) {
    const h = 150;
    content += barChart({ ...chart, x: MARGIN, y: y - h, width: usable, height: h });
    y -= h + 34;
  }
  content += header();
  if (!rows.length) content += text(MARGIN, y, 'No data for this selection.', { size: 9, gray: 0.4 });
  rows.forEach((r, idx) => {
    if (y < MARGIN + ROW_H) newPage();
    if (idx % 2 === 1) content += `0.95 g ${MARGIN} ${(y - 4).toFixed(1)} ${usable} ${ROW_H} re f\n`;
    columns.forEach((c, i) => { content += text(colX[i], y, fits(r[c.key], colW[i] - 4, 8.5), { size: 8.5 }); });
    y -= ROW_H;
  });
  pages.push(content);

  // Assemble: 1 catalog, 2 pages, 3-4 fonts, then (page, content) pairs.
  const objects = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((stream, i) => {
    const footer = text(PAGE_W - MARGIN - 50, MARGIN / 2, `Page ${i + 1} of ${pages.length}`, { size: 7, gray: 0.5 });
    const body = stream + footer;
    objects[pageIds[i]] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`;
    objects[pageIds[i] + 1] = `<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}endstream`;
  });

  let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function toPdf({ title, subtitle, columns, rows, chart }) {
  const clean = await stripIdentifiers(rows);
  return buildPdf({ title, subtitle, columns, rows: clean, chart });
}

module.exports = { toCsv, toPdf, csvCell };
