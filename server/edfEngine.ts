import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Resvg } from '@resvg/resvg-js';
import PDFDocument from 'pdfkit';
import { PDFDocument as PDFLibDocument } from 'pdf-lib';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';

export interface JobInput {
  name: string;
  r: number;
  p: number;
  d: number;
}

export type SchedulingMode = 'non_preemptive' | 'preemptive' | 'edf_main';
export type SolutionStrategy =
  | 'deadline_relaxation'
  | 'admission_control'
  | 'burst_compression'
  | 'add_cpu_moldable';

export interface RunRequest {
  jobs?: JobInput[];
  baseCpus?: number;
  mode?: SchedulingMode;
  strategy?: SolutionStrategy;
}

export interface DispatchTraceItem {
  time: number;
  cpu: number;
  job: string;
  start: number;
  end: number;
  deadline: number;
  ok: boolean;
}

export interface DeadlineCheck {
  name: string;
  r: number;
  p: number;
  d: number;
  start: number | null;
  completion: number | null;
  cpu: number | null;
  ok: boolean;
}

export interface AttemptResult {
  cpus: number;
  makespan: number;
  missed: Array<{ name: string; finished: number; deadline: number }>;
  schedule: Record<string, Array<[number, number, string]>>;
  trace: DispatchTraceItem[];
  checks: DeadlineCheck[];
}

export interface FeasibilityInfo {
  totalWork: number;
  maxDeadline: number;
  totalCapacity: number;
  capacityDeficit: number;
  individuallyInfeasible: Array<{
    name: string;
    r: number;
    p: number;
    d: number;
    window: number;
  }>;
  criticalWindow: {
    windowEnd: number;
    demand: number;
    baseCapacity: number;
    deficit: number;
    jobsIncluded: string[];
  } | null;
}

export interface ArtifactInfo {
  name: string;
  path: string;
  sizeBytes: number;
  sizeHuman: string;
  mtime: string;
  url: string;
}

export interface RunResult {
  runId: string;
  timestamp: string;
  durationMs: number;
  exitCode: number;
  command: string;
  pythonVersion: string;
  mode: SchedulingMode;
  strategy: SolutionStrategy;
  baseCpus: number;
  solCpus: number;
  solMode: SchedulingMode;
  droppedJobs: string[];
  jobs: JobInput[];
  solutionJobs: JobInput[];
  feasibility: FeasibilityInfo;
  attempt1: AttemptResult;
  solution: AttemptResult;
  logs: string[];
  artifacts: ArtifactInfo[];
}

export const DEFAULT_JOBS: JobInput[] = [
  { name: 'j1', r: 0, p: 10, d: 12 },
  { name: 'j2', r: 3, p: 15, d: 20 },
  { name: 'j3', r: 5, p: 3, d: 10 },
  { name: 'j4', r: 1, p: 7, d: 10 },
  { name: 'j5', r: 6, p: 9, d: 10 },
  { name: 'j6', r: 2, p: 2, d: 5 },
  { name: 'j7', r: 1, p: 5, d: 7 },
  { name: 'j8', r: 6, p: 8, d: 16 },
  { name: 'j9', r: 8, p: 11, d: 20 },
  { name: 'j10', r: 0, p: 1, d: 20 },
];

export const PROJECT_DIR = path.resolve(process.cwd(), 'edf_project');
export const OUTPUT_DIR = path.join(PROJECT_DIR, 'output');
const COVER_PDF_PATH = path.resolve(
  process.cwd(),
  'public/assets/aistudio/_______________________-_______________1__dba0ac99.pdf'
);
const COVER_LOGO_PATH = path.resolve(
  process.cwd(),
  'public/assets/aistudio/images_448b0e3f.jpeg'
);
const PROSE_OVERRIDES_PATH = path.resolve(process.cwd(), 'data', 'report_prose_overrides.json');

interface ProseOverrideItem {
  original: string;
  replacement: string;
}

function loadProseOverrides(): ProseOverrideItem[] {
  try {
    if (!fs.existsSync(PROSE_OVERRIDES_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(PROSE_OVERRIDES_PATH, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveProseOverrides(fixes: Array<{ originalText: string; proposedText: string }>): number {
  const existing = loadProseOverrides();
  let added = 0;
  for (const f of fixes) {
    const orig = String(f.originalText || '').trim();
    const repl = String(f.proposedText || '').trim();
    if (!orig || !repl || orig === repl) continue;
    const idx = existing.findIndex((x) => x.original === orig);
    if (idx >= 0) {
      existing[idx].replacement = repl;
    } else {
      existing.push({ original: orig, replacement: repl });
    }
    added++;
  }
  fs.mkdirSync(path.dirname(PROSE_OVERRIDES_PATH), { recursive: true });
  fs.writeFileSync(PROSE_OVERRIDES_PATH, JSON.stringify(existing, null, 2), 'utf-8');
  return added;
}

export function clearProseOverrides(): void {
  try {
    if (fs.existsSync(PROSE_OVERRIDES_PATH)) fs.unlinkSync(PROSE_OVERRIDES_PATH);
  } catch {
    // ignore
  }
}

function applyProseOverrideText(input: string, overrides: ProseOverrideItem[]): string {
  let out = input;
  for (const ov of overrides) {
    if (!ov.original || !ov.replacement) continue;
    if (out.includes(ov.original)) {
      out = out.replace(ov.original, ov.replacement);
      continue;
    }
    const tokens = ov.original
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (tokens.length >= 3) {
      const rx = new RegExp(tokens.join('\\s+'), 'm');
      if (rx.test(out)) {
        out = out.replace(rx, ov.replacement);
      }
    }
  }
  return out;
}

const GANTT_PALETTE = [
  '#4338ca', '#0284c7', '#059669', '#7c3aed', '#e11d48',
  '#0d9488', '#2563eb', '#d97706', '#4f46e5', '#be185d',
  '#0369a1', '#047857', '#6d28d9', '#dc2626', '#334155',
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}M`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getContrastText(hex: string): string {
  const c = hex.replace('#', '');
  const r = parseInt(c.substring(0, 2), 16);
  const g = parseInt(c.substring(2, 4), 16);
  const b = parseInt(c.substring(4, 6), 16);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 155 ? '#1c1917' : '#ffffff';
}

function buildGanttSvg(
  schedule: Record<string, Array<[number, number, string]>>,
  jobs: JobInput[],
  nCpu: number,
  makespan: number,
  _title: string,
  meta: {
    fileName: string;
    mode: string;
    missedCount: number;
    jobCount: number;
    pythonVersion?: string;
  }
): string {
  const width = 1120;
  const height = Math.max(368, 162 + nCpu * 68);
  const padLeft = 104;
  const padRight = 44;
  const padTop = 76;
  const padBottom = 80;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const maxD = Math.max(...jobs.map((j) => j.d), makespan, 25);
  const xMax = maxD + 1;
  const xScale = (t: number) => padLeft + (t / xMax) * plotW;

  const cmap: Record<string, string> = {};
  jobs.forEach((j, idx) => {
    cmap[j.name] = GANTT_PALETTE[idx % GANTT_PALETTE.length];
  });

  const rowH = plotH / nCpu;
  const barH = Math.min(40, rowH * 0.6);

  const laneBands: string[] = [];
  for (let cpu = 0; cpu < nCpu; cpu++) {
    const ry = padTop + cpu * rowH;
    laneBands.push(
      `<rect x="${padLeft}" y="${ry.toFixed(1)}" width="${plotW}" height="${rowH.toFixed(1)}" fill="${cpu % 2 === 0 ? '#ffffff' : '#f1f5f9'}" />`
    );
  }

  const gridLines: string[] = [];
  const step = xMax > 30 ? 5 : xMax > 18 ? 2 : 1;
  for (let t = 0; t <= xMax; t += step) {
    const x = xScale(t);
    gridLines.push(
      `<line x1="${x.toFixed(1)}" y1="${padTop}" x2="${x.toFixed(1)}" y2="${height - padBottom}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="2,4" />`,
      `<text x="${x.toFixed(1)}" y="${height - padBottom + 20}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="11.5" font-weight="bold" fill="#334155">${t}</text>`
    );
  }

  const deadlineGroups: Record<number, string[]> = {};
  for (const j of jobs) {
    if (!deadlineGroups[j.d]) deadlineGroups[j.d] = [];
    deadlineGroups[j.d].push(j.name);
  }

  const deadlineLines: string[] = [];
  const sortedDeadlines = Object.entries(deadlineGroups)
    .map(([dStr, names]) => ({ d: Number(dStr), names }))
    .sort((a, b) => a.d - b.d);

  let prevD = -99;
  let stagger = 0;
  for (const { d, names } of sortedDeadlines) {
    const x = xScale(d);
    if (d - prevD <= 1) {
      stagger = (stagger + 1) % 2;
    } else {
      stagger = 0;
    }
    prevD = d;
    const lblY = padTop - 10 - stagger * 11;
    const lbl = names.length > 1 ? `d=${d} (${names.join(',')})` : `${names[0]}=${d}`;
    deadlineLines.push(
      `<line x1="${x.toFixed(1)}" y1="${padTop - 5}" x2="${x.toFixed(1)}" y2="${height - padBottom}" stroke="#dc2626" stroke-width="1.6" stroke-dasharray="5,3" opacity="0.88" />`,
      `<text x="${x.toFixed(1)}" y="${lblY}" text-anchor="start" transform="rotate(-35 ${x.toFixed(1)} ${lblY})" font-family="DejaVu Sans, sans-serif" font-size="10.5" font-weight="bold" fill="#b91c1c">${escapeXml(lbl)}</text>`
    );
  }

  const cpuRows: string[] = [];
  for (let cpu = 0; cpu < nCpu; cpu++) {
    const cy = padTop + cpu * rowH + rowH / 2;
    if (cpu > 0) {
      cpuRows.push(
        `<line x1="${padLeft}" y1="${(padTop + cpu * rowH).toFixed(1)}" x2="${width - padRight}" y2="${(padTop + cpu * rowH).toFixed(1)}" stroke="#cbd5e1" stroke-width="1" />`
      );
    }
    cpuRows.push(
      `<rect x="16" y="${(cy - 14).toFixed(1)}" width="74" height="28" rx="4" fill="#0f172a" stroke="#334155" stroke-width="1" />`,
      `<rect x="16" y="${(cy - 14).toFixed(1)}" width="4" height="28" rx="1" fill="#38bdf8" />`,
      `<text x="55" y="${(cy + 4).toFixed(1)}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="11.5" font-weight="bold" fill="#f8fafc">CPU ${cpu + 1}</text>`
    );
    const slices = schedule[String(cpu)] || [];
    for (const [s, e, name] of slices) {
      const bx = xScale(s);
      const bw = Math.max(2, xScale(e) - bx);
      const by = cy - barH / 2;
      const fill = cmap[name] || '#475569';
      const fg = getContrastText(fill);
      cpuRows.push(
        `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${barH.toFixed(1)}" fill="${fill}" stroke="#0f172a" stroke-opacity="0.28" stroke-width="1" rx="3" />`
      );
      if (bw >= 22) {
        const label = bw >= 56 ? `${name} [${s}-${e}]` : name;
        cpuRows.push(
          `<text x="${(bx + bw / 2).toFixed(1)}" y="${(cy + 4).toFixed(1)}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="${bw >= 56 ? 11 : 10}" font-weight="bold" fill="${fg}">${escapeXml(label)}</text>`
        );
      }
    }
  }

  const isOk = meta.missedCount === 0;
  const badgeW = 295;
  const badgeX = width - padRight - badgeW;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="#f8fafc" rx="6" stroke="#cbd5e1" stroke-width="1" />

  <!-- Plot Area -->
  <rect x="${padLeft}" y="${padTop}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#94a3b8" stroke-width="1.2" rx="3" />
  ${laneBands.join('\n  ')}
  ${gridLines.join('\n  ')}
  ${cpuRows.join('\n  ')}
  ${deadlineLines.join('\n  ')}
  <rect x="${padLeft}" y="${padTop}" width="${plotW}" height="${plotH}" fill="none" stroke="#64748b" stroke-width="1.2" rx="3" />

  <!-- X-Axis Label -->
  <text x="${padLeft + plotW / 2}" y="${height - padBottom + 38}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="11.5" font-weight="bold" fill="#1e293b">Time</text>

  <!-- Legend & Result Badge -->
  <line x1="${padLeft}" y1="${height - 19}" x2="${padLeft + 26}" y2="${height - 19}" stroke="#dc2626" stroke-width="1.8" stroke-dasharray="5,3" />
  <text x="${padLeft + 34}" y="${height - 15}" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold" fill="#334155">Deadlines (d)</text>
  <rect x="${badgeX}" y="${height - 32}" width="${badgeW}" height="24" rx="4" fill="${isOk ? '#d1fae5' : '#fee2e2'}" stroke="${isOk ? '#059669' : '#dc2626'}" stroke-width="1" />
  <text x="${badgeX + badgeW / 2}" y="${height - 16}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold" fill="${isOk ? '#065f46' : '#991b1b'}">${isOk ? `SUCCESS — ${meta.jobCount}/${meta.jobCount} jobs OK` : `EDF FAILED — ${meta.missedCount} job(s) missed`}</text>
</svg>`;
}

function buildDispatchScreenshotSvg(
  schedule: Record<string, Array<[number, number, string]>>,
  checks: DeadlineCheck[],
  _nCpu: number,
  _makespan: number,
  missedCount: number,
  _jobCount: number,
  _cardTitle: string,
  resultSummaryLine: string,
  _mode: string,
  _pythonVersion?: string
): string {
  const width = 1120;
  const cpuKeys = Object.keys(schedule).sort((a, b) => Number(a) - Number(b));
  const isOk = missedCount === 0;

  const checkPairs = Math.ceil(checks.length / 2);
  const topBarH = 26;
  const cpuStartY = topBarH + 24;
  const cpuLineH = 22;
  const chkStartY = cpuStartY + cpuKeys.length * cpuLineH + 18;
  const chkLineH = 20;
  const resultY = chkStartY + checkPairs * chkLineH + 18;
  const height = resultY + 20;

  const cpuLines: string[] = [];
  cpuKeys.forEach((cpu, idx) => {
    const ry = cpuStartY + idx * cpuLineH;
    const slices = schedule[cpu] || [];
    const formatted = slices.map(([s, e, n]) => `[${s}-${e}] ${n}`).join(', ') || '-';
    cpuLines.push(
      `<text x="24" y="${ry}" font-family="DejaVu Sans Mono, DejaVu Sans, monospace" font-size="12" font-weight="bold" fill="#38bdf8">CPU ${Number(cpu) + 1}:</text>`,
      `<text x="94" y="${ry}" font-family="DejaVu Sans Mono, DejaVu Sans, monospace" font-size="12" fill="#e2e8f0">${escapeXml(formatted)}</text>`
    );
  });

  const chkLines: string[] = [];
  for (let r = 0; r < checkPairs; r++) {
    const ry = chkStartY + r * chkLineH;
    const left = checks[r];
    const right = checks[r + checkPairs];
    const renderCheckItem = (c: DeadlineCheck, xBase: number) => {
      const win = c.start !== null && c.completion !== null ? `[${c.start}-${c.completion}]` : '-';
      const fin = c.completion !== null ? String(c.completion) : '-';
      const status = c.ok ? 'OK' : 'MISSED';
      const statusColor = c.ok ? '#34d399' : '#fb7185';
      return [
        `<text x="${xBase}" y="${ry}" font-family="DejaVu Sans Mono, DejaVu Sans, monospace" font-size="11.5" font-weight="bold" fill="#f8fafc">${escapeXml(c.name.padEnd(4, ' '))}</text>`,
        `<text x="${xBase + 48}" y="${ry}" font-family="DejaVu Sans Mono, DejaVu Sans, monospace" font-size="11.5" fill="#cbd5e1">CPU ${c.cpu ?? '-'}  ${escapeXml(win.padEnd(9, ' '))}  Finish=${escapeXml(fin.padEnd(3, ' '))}  d=${escapeXml(String(c.d).padEnd(3, ' '))}</text>`,
        `<text x="${xBase + 348}" y="${ry}" font-family="DejaVu Sans Mono, DejaVu Sans, monospace" font-size="11.5" font-weight="bold" fill="${statusColor}">${status}</text>`,
      ].join('\n  ');
    };
    if (left) chkLines.push(renderCheckItem(left, 24));
    if (right) chkLines.push(renderCheckItem(right, 574));
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" rx="6" fill="#0f172a" stroke="#334155" stroke-width="1.2" />
  <rect x="1" y="1" width="${width - 2}" height="${topBarH}" rx="5" fill="#1e293b" />
  <circle cx="22" cy="14" r="5" fill="#6366f1" />
  <circle cx="40" cy="14" r="5" fill="#38bdf8" />
  <circle cx="58" cy="14" r="5" fill="#10b981" />

  ${cpuLines.join('\n  ')}
  <line x1="24" y1="${chkStartY - 16}" x2="${width - 24}" y2="${chkStartY - 16}" stroke="#1e293b" stroke-width="1" />
  ${chkLines.join('\n  ')}
  <line x1="24" y1="${resultY - 16}" x2="${width - 24}" y2="${resultY - 16}" stroke="#1e293b" stroke-width="1" />
  <text x="24" y="${resultY}" font-family="DejaVu Sans Mono, DejaVu Sans, monospace" font-size="12.5" font-weight="bold" fill="${isOk ? '#34d399' : '#fb7185'}">${escapeXml(resultSummaryLine)}</text>
</svg>`;
}

function renderSvgToPng(svg: string, outPath: string): void {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 2200 },
    font: {
      loadSystemFonts: true,
      defaultFontFamily: 'DejaVu Sans',
    },
  });
  const pngData = resvg.render();
  fs.writeFileSync(outPath, pngData.asPng());
}

function drawPdfTable(
  doc: PDFKit.PDFDocument,
  headers: string[],
  rows: Array<Array<string | number>>,
  colWidths: number[],
  startX: number,
  startY: number,
  headerBg = '#292524',
  statusColIndex = -1,
  opts?: {
    rowH?: number;
    headerFontSize?: number;
    cellFontSize?: number;
    boldCells?: boolean;
    altRowBg?: string;
    borderColor?: string;
    leftAlignCols?: number[];
    highlightLastRow?: boolean;
    lastRowBg?: string;
  }
): number {
  const rowH = opts?.rowH ?? 20.5;
  const headerFontSize = opts?.headerFontSize ?? 9.2;
  const cellFontSize = opts?.cellFontSize ?? 8.8;
  const boldCells = opts?.boldCells ?? false;
  const altRowBg = opts?.altRowBg ?? '#F8FAFC';
  const borderColor = opts?.borderColor ?? '#CBD5E1';
  const leftAlignSet = new Set(opts?.leftAlignCols ?? []);
  let y = startY;
  const totalW = colWidths.reduce((a, b) => a + b, 0);
  const maxPageY = doc.page.height - 46;

  const drawHeader = () => {
    doc.save();
    doc.roundedRect(startX, y, totalW, rowH + 2, 2).fill(headerBg);
    let cx = startX;
    doc.font('DejaVuBold').fontSize(headerFontSize).fillColor('#F8FAFC');
    headers.forEach((h, i) => {
      doc.text(String(h), cx + 4, y + (rowH + 2 - headerFontSize) / 2 - 1, {
        width: colWidths[i] - 8,
        align: 'center',
        lineBreak: false,
      });
      cx += colWidths[i];
    });
    doc.restore();
    y += rowH + 2;
  };

  if (y + rowH * 2 > maxPageY) {
    doc.addPage();
    y = 44;
  }
  drawHeader();

  rows.forEach((row, rIdx) => {
    let neededH = rowH;
    row.forEach((cell, cIdx) => {
      const valStr = String(cell);
      const isLeftCol =
        leftAlignSet.has(cIdx) ||
        (cIdx === 1 && headers[1] === 'Intervals') ||
        headers[cIdx] === 'notes' ||
        headers[cIdx] === 'what changed' ||
        headers[cIdx] === 'change';
      const fsVal = headers[cIdx] === 'notes' || headers[cIdx] === 'what changed' ? 8.3 : cellFontSize;
      doc.font(boldCells || cIdx === 0 ? 'DejaVuBold' : 'DejaVu').fontSize(fsVal);
      if (isLeftCol || valStr.length > 42) {
        const h = doc.heightOfString(valStr, { width: colWidths[cIdx] - 8 }) + 8;
        if (h > neededH) neededH = h;
      }
    });
    const dynamicRowH = neededH;

    if (y + dynamicRowH > maxPageY) {
      doc.addPage();
      y = 44;
      drawHeader();
    }

    const isLast = opts?.highlightLastRow && rIdx === rows.length - 1;
    const bg = isLast ? (opts?.lastRowBg ?? '#EEF2FF') : (rIdx % 2 === 0 ? '#FFFFFF' : altRowBg);
    doc.save();
    doc.rect(startX, y, totalW, dynamicRowH).fill(bg);
    doc.rect(startX, y, totalW, dynamicRowH).strokeColor(borderColor).lineWidth(0.55).stroke();

    let cellX = startX;
    row.forEach((cell, cIdx) => {
      if (cIdx > 0) {
        doc.moveTo(cellX, y).lineTo(cellX, y + dynamicRowH).strokeColor(borderColor).lineWidth(0.45).stroke();
      }
      const valStr = String(cell);
      let color = '#0F172A';
      let fontName = boldCells || cIdx === 0 || isLast ? 'DejaVuBold' : 'DejaVu';

      if (cIdx === statusColIndex) {
        const isOkStatus = valStr === 'OK' || valStr === 'ok';
        const pillW = Math.min(colWidths[cIdx] - 8, 52);
        const pillH = Math.min(dynamicRowH - 5, 14.5);
        const pillX = cellX + (colWidths[cIdx] - pillW) / 2;
        const pillY = y + (dynamicRowH - pillH) / 2;
        doc.roundedRect(pillX, pillY, pillW, pillH, 2.5)
          .fill(isOkStatus ? '#D1FAE5' : '#FEE2E2');
        fontName = 'DejaVuBold';
        color = isOkStatus ? '#065F46' : '#991B1B';
        doc.font(fontName).fontSize(7.8).fillColor(color);
        doc.text(valStr, cellX + 4, pillY + (pillH - 7.8) / 2 - 1, {
          width: colWidths[cIdx] - 8,
          align: 'center',
          lineBreak: false,
        });
      } else {
        const isLeftCol =
          leftAlignSet.has(cIdx) ||
          (cIdx === 1 && headers[1] === 'Intervals') ||
          headers[cIdx] === 'notes' ||
          headers[cIdx] === 'what changed' ||
          headers[cIdx] === 'change';
        const fsVal = headers[cIdx] === 'notes' || headers[cIdx] === 'what changed' ? 8.3 : cellFontSize;
        doc.font(fontName).fontSize(fsVal).fillColor(color);
        const textTopOffset = dynamicRowH > rowH + 2 ? 4 : (rowH - fsVal) / 2 - 1;
        doc.text(valStr, cellX + 4, y + textTopOffset, {
          width: colWidths[cIdx] - 8,
          align: isLeftCol ? 'left' : 'center',
          lineBreak: isLeftCol || valStr.length > 42,
        });
      }
      cellX += colWidths[cIdx];
    });
    doc.restore();
    y += dynamicRowH;
  });

  return y;
}

function getStrategyLabel(strategy: SolutionStrategy): { en: string; ar: string; detailEn: string; detailAr: string } {
  switch (strategy) {
    case 'deadline_relaxation':
      return {
        en: 'Deadline Relaxation (3 CPUs)',
        ar: 'تمديد المواعيد النهائية (Deadline Relaxation) على المعالجات الثلاثة',
        detailEn:
          'Fix: extend missed d on 3 CPUs (same r, same p) -> j6=8, j3=11, j5=17, j8=18, j2=26, j9=28 (slack=0). Alternative: shrink burst p total 71->49 (makespan=20) or add CPU 4.',
        detailAr:
          'الحل الأساسي المطبق: الإبقاء على جميع المهام العشر وأوقات وصولها وتنفيذها الأصلية (r, p) دون تغيير على نفس المعالجات الثلاثة، مع تمديد المواعيد النهائية غير القابلة للتحقق إلى الحد الأدنى الممكن تحت EDF. وكبدائل شاملة أخرى، يمكن تحقيق الجدولة أيضاً عبر زيادة عدد المعالجات أو تقليص أزمنة المعالجة أو استبعاد المهام المختنقة.',
      };
    case 'admission_control':
      return {
        en: 'Job Shedding (3 CPUs)',
        ar: 'التحكم بالقبول واستبعاد المهام المختنقة على 3 معالجات',
        detailEn:
          'Fix: keep r, p, d same on 3 CPUs -> drop overloaded jobs so admitted jobs finish <= old d.',
        detailAr:
          'الحفاظ على القيم الأصلية الصارمة (r, p, d) على 3 معالجات مع استبعاد أو تأجيل المهام المستحيلة والمسببة للاختناق لضمان نجاح باقي المهام قبل مواعيدها الأصلية.',
      };
    case 'burst_compression':
      return {
        en: 'Burst Reduction (3 CPUs)',
        ar: 'تحسين أزمنة المعالجة (Burst Time Optimization) على 3 معالجات',
        detailEn:
          'Fix: keep r, d same on 3 CPUs -> cut heavy p (j1=3, j2=10, j4=5, j5=4, j8=6, j9=10; j3=3, j6=2, j7=5, j10=1) -> sum(p) 71->49 < 60, makespan=20, 10/10 OK.',
        detailAr:
          'الخيار الثاني (مع الحفاظ التام على المواعيد النهائية d وأوقات الوصول r الأصلية): تقليص أزمنة المعالجة للمهام المسببة للاختناق (j1: 10->3، j2: 15->10، j4: 7->5، j5: 9->4، j8: 8->6، j9: 11->10) وإبقاء باقي المهام دون تعديل، لينخفض إجمالي العمل إلى 49 وحدة وتنجح جميع المهام الـ 10 بنسبة 100% (Makespan = 20).',
      };
    case 'add_cpu_moldable':
      return {
        en: 'Add 4th CPU + Split Slices',
        ar: 'توسيع العتاد (4 معالجات) مع تقطيع EDF',
        detailEn:
          'Fix: keep r, p, d same -> add CPU 4 + unit slices across 4 CPUs -> 10/10 OK.',
        detailAr:
          'إضافة معالج رابع متماثل وتوزيع شرائح التنفيذ عبر المعالجات المتاحة لرفع السعة وتلبية جميع المواعيد النهائية.',
      };
  }
}

let _coverFontsRegistered = false;
function ensureCoverFonts(): void {
  if (_coverFontsRegistered) return;
  _coverFontsRegistered = true;
  const fontCandidates: Array<[string, string]> = [
    ['/usr/share/fonts/truetype/noto/NotoKufiArabic-Regular.ttf', 'Noto Kufi Arabic'],
    ['/usr/share/fonts/truetype/noto/NotoKufiArabic-Bold.ttf', 'Noto Kufi Arabic Bold'],
    ['/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf', 'Noto Sans Arabic'],
    ['/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf', 'Noto Sans Arabic Bold'],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'DejaVu Sans'],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 'DejaVu Sans Bold'],
  ];
  for (const [f, alias] of fontCandidates) {
    try {
      if (fs.existsSync(f)) GlobalFonts.registerFromPath(f, alias);
    } catch {
      // ignore missing font
    }
  }
}

function drawRoundedRectPath(
  ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

async function renderRedesignedCoverPngBuffer(): Promise<Buffer> {
  ensureCoverFonts();
  // A4 proportions at 2.5x scale (595.28 x 841.89 pt -> 1488 x 2105 px)
  const W = 1488;
  const H = 2105;
  const cvs = createCanvas(W, H);
  const ctx = cvs.getContext('2d');

  // Warm ivory-mint canvas background
  ctx.fillStyle = '#FAFBF9';
  ctx.fillRect(0, 0, W, H);

  // Top & Bottom Deep Forest Emerald + Taif Gold architectural bands
  ctx.fillStyle = '#0B2E26';
  ctx.fillRect(0, 0, W, 24);
  ctx.fillStyle = '#C59B27';
  ctx.fillRect(0, 24, W, 6);

  ctx.fillStyle = '#C59B27';
  ctx.fillRect(0, H - 22, W, 6);
  ctx.fillStyle = '#0B2E26';
  ctx.fillRect(0, H - 16, W, 16);

  // Outer emerald-slate frame & inner gold hairline
  ctx.strokeStyle = '#C8D6CE';
  ctx.lineWidth = 2.5;
  drawRoundedRectPath(ctx, 44, 52, W - 88, H - 96, 18);
  ctx.stroke();

  ctx.strokeStyle = '#E5D399';
  ctx.lineWidth = 1.5;
  drawRoundedRectPath(ctx, 56, 64, W - 112, H - 120, 14);
  ctx.stroke();

  // Top Header Band (soft mint surface with bottom gold separator)
  ctx.fillStyle = '#F2F8F5';
  drawRoundedRectPath(ctx, 76, 84, W - 152, 286, 14);
  ctx.fill();
  ctx.strokeStyle = '#D5E5DC';
  ctx.lineWidth = 1.5;
  drawRoundedRectPath(ctx, 76, 84, W - 152, 286, 14);
  ctx.stroke();

  ctx.fillStyle = '#C59B27';
  ctx.fillRect(108, 367, W - 216, 3.5);

  // Taif University Logo on Top-Right inside crisp white card
  if (fs.existsSync(COVER_LOGO_PATH)) {
    const logo = await loadImage(COVER_LOGO_PATH);
    const targetW = 240;
    const targetH = (logo.height / logo.width) * targetW;
    const lBoxX = W - 366;
    const lBoxY = 104;
    ctx.fillStyle = '#FFFFFF';
    drawRoundedRectPath(ctx, lBoxX, lBoxY, targetW + 28, targetH + 24, 12);
    ctx.fill();
    ctx.strokeStyle = '#D4AF37';
    ctx.lineWidth = 1.8;
    drawRoundedRectPath(ctx, lBoxX, lBoxY, targetW + 28, targetH + 24, 12);
    ctx.stroke();
    ctx.drawImage(logo, lBoxX + 14, lBoxY + 12, targetW, targetH);
  }

  // Academic Hierarchy (Top-Left / Center-Left balanced alongside logo)
  const hdrCenterX = 565;
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';

  ctx.fillStyle = '#065F46';
  ctx.font = 'bold 31px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('المملكة العربية السعودية', hdrCenterX, 142);

  ctx.fillStyle = '#475569';
  ctx.font = '600 24px "Noto Kufi Arabic", "Noto Sans Arabic", sans-serif';
  ctx.fillText('وزارة التعليم', hdrCenterX, 186);

  // University Pill in Emerald & Gold
  ctx.fillStyle = '#FFFFFF';
  drawRoundedRectPath(ctx, hdrCenterX - 180, 206, 360, 58, 29);
  ctx.fill();
  ctx.strokeStyle = '#047857';
  ctx.lineWidth = 2.2;
  drawRoundedRectPath(ctx, hdrCenterX - 180, 206, 360, 58, 29);
  ctx.stroke();

  ctx.fillStyle = '#0B2E26';
  ctx.font = 'bold 33px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('جامعة الطائف', hdrCenterX, 247);

  ctx.fillStyle = '#1E293B';
  ctx.font = 'bold 25px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('كلية الحاسبات وتقنية المعلومات — قسم علوم الحاسب', hdrCenterX, 326);

  // Redesigned Split Course Classification Strip
  const cX = 96;
  const cY = 404;
  const cW = W - 192;
  const cH = 148;
  ctx.fillStyle = '#FFFFFF';
  drawRoundedRectPath(ctx, cX, cY, cW, cH, 16);
  ctx.fill();
  ctx.strokeStyle = '#A7F3D0';
  ctx.lineWidth = 2;
  drawRoundedRectPath(ctx, cX, cY, cW, cH, 16);
  ctx.stroke();

  // Right Emerald Spine & Left Gold Spine
  ctx.fillStyle = '#047857';
  drawRoundedRectPath(ctx, cX + cW - 14, cY + 14, 8, cH - 28, 4);
  ctx.fill();
  ctx.fillStyle = '#C59B27';
  drawRoundedRectPath(ctx, cX + 6, cY + 14, 8, cH - 28, 4);
  ctx.fill();

  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#64748B';
  ctx.font = '600 21px "Noto Kufi Arabic", "Noto Sans Arabic", sans-serif';
  ctx.fillText('المقرر الدراسي', W / 2, cY + 42);

  ctx.fillStyle = '#0B2E26';
  ctx.font = 'bold 36px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('نظم التشغيل', W / 2, cY + 92);

  ctx.direction = 'ltr';
  ctx.fillStyle = '#047857';
  ctx.font = 'bold 22px "DejaVu Sans Bold", sans-serif';
  ctx.fillText('Operating Systems (Mini Project)', W / 2, cY + 129);

  // Hero Title Card (Deep Forest Emerald Gradient + Geometric Corner Accents + Warm Gold)
  const hX = 96;
  const hY = 588;
  const hW = W - 192;
  const hH = 515;
  const grad = ctx.createLinearGradient(hX, hY, hX + hW, hY + hH);
  grad.addColorStop(0, '#07221C');
  grad.addColorStop(0.5, '#0E3B31');
  grad.addColorStop(1, '#082921');
  ctx.fillStyle = grad;
  drawRoundedRectPath(ctx, hX, hY, hW, hH, 22);
  ctx.fill();

  // Subtle geometric corner accents inside Hero card
  ctx.strokeStyle = 'rgba(212, 175, 55, 0.25)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(hX + 26, hY + 66);
  ctx.lineTo(hX + 26, hY + 26);
  ctx.lineTo(hX + 66, hY + 26);
  ctx.moveTo(hX + hW - 66, hY + hH - 26);
  ctx.lineTo(hX + hW - 26, hY + hH - 26);
  ctx.lineTo(hX + hW - 26, hY + hH - 66);
  ctx.stroke();

  ctx.fillStyle = '#C59B27';
  drawRoundedRectPath(ctx, hX + 140, hY, hW - 280, 7, 3);
  ctx.fill();

  ctx.strokeStyle = '#1E5C4D';
  ctx.lineWidth = 2;
  drawRoundedRectPath(ctx, hX, hY, hW, hH, 22);
  ctx.stroke();

  // Top Report Classification Pill
  ctx.fillStyle = '#14493D';
  drawRoundedRectPath(ctx, W / 2 - 270, hY + 48, 540, 52, 26);
  ctx.fill();
  ctx.strokeStyle = '#D4AF37';
  ctx.lineWidth = 1.8;
  drawRoundedRectPath(ctx, W / 2 - 270, hY + 48, 540, 52, 26);
  ctx.stroke();

  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#FDE68A';
  ctx.font = 'bold 23px "Noto Kufi Arabic Bold", "DejaVu Sans Bold", sans-serif';
  ctx.fillText('تقرير مشروع مصغّر  •  Mini Project Report', W / 2, hY + 82);

  // Main Arabic Title
  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 39px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('جدولة المهام في الوقت الفعلي باستخدام خوارزمية الموعد', W / 2, hY + 186);
  ctx.fillText('النهائي الأقرب أولاً (EDF) على ثلاثة معالجات', W / 2, hY + 252);

  // Gold divider rule
  ctx.fillStyle = '#D4AF37';
  drawRoundedRectPath(ctx, W / 2 - 120, hY + 296, 240, 5, 2);
  ctx.fill();

  // English Title
  ctx.direction = 'ltr';
  ctx.fillStyle = '#ECFDF5';
  ctx.font = 'bold 23.5px "DejaVu Sans Bold", sans-serif';
  ctx.fillText('Scheduling Real-Time Jobs with Earliest-Deadline First (EDF) on 3 Identical CPUs', W / 2, hY + 368);

  ctx.fillStyle = '#A7F3D0';
  ctx.font = '18.5px "DejaVu Sans", sans-serif';
  ctx.fillText('Policy: Non-Preemptive (First Available CPU)  •  10 Real-Time Jobs  •  Deadline Relaxation Analysis', W / 2, hY + 424);

  // Students Table Card
  const sX = 96;
  const sY = 1146;
  const sW = W - 192;
  const sH = 448;
  ctx.fillStyle = '#FFFFFF';
  drawRoundedRectPath(ctx, sX, sY, sW, sH, 18);
  ctx.fill();
  ctx.strokeStyle = '#C8D6CE';
  ctx.lineWidth = 2;
  drawRoundedRectPath(ctx, sX, sY, sW, sH, 18);
  ctx.stroke();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.fillStyle = '#047857';
  ctx.font = 'bold 27px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('إعداد الطلاب:', sX + sW - 44, sY + 56);

  ctx.fillStyle = '#C59B27';
  ctx.fillRect(sX + 44, sY + 76, sW - 88, 2.5);

  const students = [
    { num: '1', name: 'فراس عبدالعزيز عبدالله الغامدي', id: '44554366' },
    { num: '2', name: 'سلطان يوسف أحمد الغامدي', id: '44504630' },
    { num: '3', name: 'جميل عايش سليم الطلحي', id: '44502831' },
  ];

  students.forEach((st, idx) => {
    const rowY = sY + 136 + idx * 102;
    ctx.fillStyle = idx % 2 === 0 ? '#F4FBF8' : '#FAFBF9';
    drawRoundedRectPath(ctx, sX + 36, rowY - 40, sW - 72, 78, 12);
    ctx.fill();

    // Emerald & Gold Circular Badge
    ctx.fillStyle = '#0B2E26';
    ctx.beginPath();
    ctx.arc(sX + sW - 76, rowY - 1, 24, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#C59B27';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.direction = 'ltr';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#FDE68A';
    ctx.font = 'bold 22px "DejaVu Sans Bold", sans-serif';
    ctx.fillText(st.num, sX + sW - 76, rowY + 7);

    ctx.direction = 'rtl';
    ctx.textAlign = 'right';
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 28px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
    ctx.fillText(st.name, sX + sW - 122, rowY + 8);

    ctx.direction = 'rtl';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#475569';
    ctx.font = '600 24px "Noto Kufi Arabic", "DejaVu Sans", sans-serif';
    ctx.fillText(`الرقم الجامعي: ${st.id}`, sX + 60, rowY + 8);
  });

  // Supervisor Card
  const supX = 96;
  const supY = 1638;
  const supW = W - 192;
  const supH = 148;
  ctx.fillStyle = '#ECFDF5';
  drawRoundedRectPath(ctx, supX, supY, supW, supH, 16);
  ctx.fill();
  ctx.strokeStyle = '#A7F3D0';
  ctx.lineWidth = 2;
  drawRoundedRectPath(ctx, supX, supY, supW, supH, 16);
  ctx.stroke();

  ctx.fillStyle = '#C59B27';
  drawRoundedRectPath(ctx, supX + supW - 14, supY + 16, 8, supH - 32, 4);
  ctx.fill();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';
  ctx.fillStyle = '#065F46';
  ctx.font = 'bold 25px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('إشراف أستاذ المقرر:', supX + supW - 44, supY + 84);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#0B2E26';
  ctx.font = 'bold 29px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('الدكتور / ياسين قاسه العربي لعلاوي', supX + 44, supY + 86);

  // Academic Semester Footer
  ctx.fillStyle = '#D5E5DC';
  ctx.fillRect(240, 1862, W - 480, 2);

  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#334155';
  ctx.font = 'bold 24px "Noto Kufi Arabic Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText('الفصل الدراسي الأول — العام الجامعي 1448 هـ / 2026 م', W / 2, 1924);

  return cvs.toBuffer('image/png');
}

async function generatePdfReport(
  pdfPath: string,
  g1Path: string,
  g2Path: string,
  dispatch1Path: string,
  dispatch2Path: string,
  result: Omit<RunResult, 'logs' | 'artifacts' | 'runId' | 'timestamp' | 'durationMs' | 'exitCode' | 'command'>
): Promise<void> {
  const hasCover = true;
  const bodyPdfPath = hasCover ? `${pdfPath}.body.pdf` : pdfPath;

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 40, bottom: 40, left: 42, right: 42 },
      bufferPages: true,
      info: {
        Title: 'OS Project - EDF 3 CPUs',
        Author: 'Lab Submission',
      },
    });

    const stream = fs.createWriteStream(bodyPdfPath);
    doc.pipe(stream);

    const dejaVu = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
    const dejaVuBold = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

    doc.registerFont('DejaVu', dejaVu);
    doc.registerFont('DejaVuBold', dejaVuBold);

    const pageW = doc.page.width - 84;
    const x0 = 42;
    const maxY = doc.page.height - 46;
    const stratMeta = getStrategyLabel(result.strategy);
    const proseOverrides = loadProseOverrides();
    const rw = (t: string): string => applyProseOverrideText(t, proseOverrides);

    const ensureSpace = (curY: number, neededH: number): number => {
      if (curY + neededH > maxY) {
        doc.addPage();
        return 44;
      }
      return curY;
    };

    const drawNoteBox = (
      curY: number,
      title: string,
      paragraphs: string[],
      bgHex: string,
      borderHex: string,
      accentHex: string
    ): number => {
      const textBody = rw(paragraphs.join('\n'));
      const cleanTitle = title ? rw(title) : '';
      doc.font('DejaVuBold').fontSize(11);
      const tH = cleanTitle ? doc.heightOfString(cleanTitle, { width: pageW - 24, lineGap: 2.5 }) + 7 : 0;
      doc.font('DejaVu').fontSize(9.5);
      const bH = doc.heightOfString(textBody, { width: pageW - 26, lineGap: 3.8 });
      const boxH = tH + bH + 20;
      const y = ensureSpace(curY, boxH);

      doc.save();
      doc.roundedRect(x0, y, pageW, boxH, 3).fill(bgHex);
      doc.roundedRect(x0, y, pageW, boxH, 3).strokeColor(borderHex).lineWidth(0.9).stroke();
      doc.rect(x0 + 1, y + 1, 4, boxH - 2).fill(accentHex);
      doc.restore();

      let innerY = y + 10;
      if (cleanTitle) {
        doc.font('DejaVuBold').fontSize(11).fillColor(accentHex)
          .text(cleanTitle, x0 + 14, innerY, { width: pageW - 28, lineGap: 2.5 });
        innerY += tH;
      }
      doc.font('DejaVu').fontSize(9.5).fillColor('#0F172A')
        .text(textBody, x0 + 14, innerY, { width: pageW - 28, lineGap: 3.8 });
      return y + boxH + 10;
    };

    const drawKpiStrip = (
      curY: number,
      tiles: Array<{ label: string; value: string; accent: string; bg: string; border: string }>
    ): number => {
      const gap = 8;
      const tileW = (pageW - gap * (tiles.length - 1)) / tiles.length;
      const tileH = 44;
      const y = ensureSpace(curY, tileH + 8);
      tiles.forEach((tile, i) => {
        const tx = x0 + i * (tileW + gap);
        doc.save();
        doc.roundedRect(tx, y, tileW, tileH, 3).fill(tile.bg);
        doc.roundedRect(tx, y, tileW, tileH, 3).strokeColor(tile.border).lineWidth(0.9).stroke();
        doc.rect(tx + 1, y + 1, tileW - 2, 3.2).fill(tile.accent);
        doc.restore();
        doc.font('DejaVu').fontSize(8.2).fillColor('#475569')
          .text(tile.label, tx + 12, y + 10, { width: tileW - 24 });
        doc.font('DejaVuBold').fontSize(13).fillColor(tile.accent)
          .text(tile.value, tx + 12, y + 22, { width: tileW - 24 });
      });
      return y + tileH + 10;
    };

    // Helper for plain unstyled student headings (regular DejaVu weight, black #0F172A - NOT bold/blue)
    const drawPlainSectionHeading = (curY: number, title: string): number => {
      const h = 19;
      const yPos = ensureSpace(curY, h + 6);
      doc.font('DejaVu').fontSize(12).fillColor('#0F172A')
        .text(title, x0, yPos, { width: pageW });
      doc.save();
      doc.moveTo(x0, yPos + 15.5).lineTo(x0 + pageW, yPos + 15.5)
        .strokeColor('#E2E8F0').lineWidth(0.8).stroke();
      doc.moveTo(x0, yPos + 15.5).lineTo(x0 + 36, yPos + 15.5)
        .strokeColor('#4338CA').lineWidth(1.6).stroke();
      doc.restore();
      return yPos + h + 4;
    };

    const drawPlainBodyText = (curY: number, rawText: string, fs = 9.1, gap = 3.2): number => {
      const text = rw(rawText);
      doc.font('DejaVu').fontSize(fs);
      const tH = doc.heightOfString(text, { width: pageW, lineGap: gap });
      const yPos = ensureSpace(curY, tH + 6);
      doc.font('DejaVu').fontSize(fs).fillColor('#1E293B')
        .text(text, x0, yPos, { width: pageW, lineGap: gap });
      return yPos + tH + 7;
    };

    // =========================================================================
    // PAGE 2 (Body 1): Masthead, KPI Strip, Rule Box, Sections 1-3, Input Table, Alerts
    // =========================================================================
    doc.save();
    doc.roundedRect(x0, 28, pageW, 56, 4).fill('#0F172A');
    doc.rect(x0, 28, 6, 56).fill('#38BDF8');
    doc.rect(x0 + 6, 80, pageW - 6, 4).fill('#4338CA');
    doc.restore();
    doc.font('DejaVuBold').fontSize(15).fillColor('#F8FAFC')
      .text('OS Project', x0 + 16, 37, { width: pageW - 32, align: 'center' });
    doc.font('DejaVu').fontSize(9.8).fillColor('#93C5FD')
      .text(`EDF ${result.baseCpus} CPUs, ${result.jobs.length} jobs (${result.jobs[0]?.name || 'j1'}..${result.jobs[result.jobs.length - 1]?.name || 'j10'}), ${result.mode}.`, x0 + 16, 58, { width: pageW - 32, align: 'center' });

    let y = 94;
    y = drawKpiStrip(y, [
      { label: 'CPUs', value: String(result.baseCpus), accent: '#312E81', bg: '#EEF2FF', border: '#C7D2FE' },
      { label: 'Jobs', value: String(result.jobs.length), accent: '#0369A1', bg: '#F0F9FF', border: '#BAE6FD' },
      { label: 'Sum(p)', value: String(result.feasibility.totalWork), accent: '#047857', bg: '#ECFDF5', border: '#A7F3D0' },
      { label: 'Max Cap', value: String(result.feasibility.totalCapacity), accent: '#B91C1C', bg: '#FEF2F2', border: '#FECACA' },
    ]);

    y = drawNoteBox(
      y,
      '',
      [
        `Rule: free CPU picks lowest d (r=release, p=burst, d=deadline; start>=r, finish<=d).`,
      ],
      '#F8FAFC',
      '#CBD5E1',
      '#4338CA'
    );

    if (result.strategy === 'deadline_relaxation') {
      y = drawPlainSectionHeading(y, '1. problem & rule');
      y = drawPlainBodyText(
        y,
        'We set up 10 jobs (j1..j10) on 3 CPUs (non_preemptive EDF): CPU grabs min(d), runs till done.',
        9.4,
        4.0
      );
      y = drawPlainSectionHeading(y, '2. input data');
      y = drawPlainBodyText(
        y,
        'Sum(p)=71 vs 3*20=60 (short 11); also j5 r=6 p=9 d=10 slack=-5.',
        9.4,
        4.0
      );
    }

    const jobRows: Array<Array<string | number>> = result.jobs.map((j) => [
      j.name,
      j.r,
      j.p,
      j.d,
      j.d - j.r,
      j.d - j.r - j.p,
    ]);
    jobRows.push([
      'sum/max',
      `min=${Math.min(...result.jobs.map((j) => j.r))}`,
      `sum=${result.feasibility.totalWork}`,
      `max=${result.feasibility.maxDeadline}`,
      `cap=${result.feasibility.totalCapacity}`,
      `short=${result.feasibility.capacityDeficit}`,
    ]);
    y = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'd', 'd-r', 'slack'],
      jobRows,
      [72, 78, 80, 82, 95, pageW - 407],
      x0,
      y,
      '#1E293B',
      -1,
      {
        rowH: 18.8,
        headerFontSize: 9.2,
        cellFontSize: 9.2,
        boldCells: true,
        altRowBg: '#F8FAFC',
        borderColor: '#CBD5E1',
        highlightLastRow: true,
        lastRowBg: '#EEF2FF',
      }
    );

    // Section 3 heading before 2x2 Alert Card Grid
    y += 10;
    if (result.strategy === 'deadline_relaxation') {
      y = drawPlainSectionHeading(y, '3. why run 1 fail');
    }
    const failReasons: Array<{ tag: string; txt: string }> = [];
    if (result.feasibility.individuallyInfeasible.length > 0) {
      for (const x of result.feasibility.individuallyInfeasible) {
        failReasons.push({
          tag: '01',
          txt: `${x.name} r=${x.r} p=${x.p} d=${x.d} -> d-r=${x.window} < p=${x.p} (r+p=${x.r + x.p} > ${x.d}) FAIL.`,
        });
      }
    }
    failReasons.push({
      tag: String(failReasons.length + 1).padStart(2, '0'),
      txt: `sum(p)=${result.feasibility.totalWork} > ${result.baseCpus}*${result.feasibility.maxDeadline}=${result.feasibility.totalCapacity} deficit ${result.feasibility.capacityDeficit} FAIL.`,
    });
    if (result.feasibility.criticalWindow) {
      const cw = result.feasibility.criticalWindow;
      failReasons.push({
        tag: String(failReasons.length + 1).padStart(2, '0'),
        txt: `[0..${cw.windowEnd}] (${cw.jobsIncluded.join(',')}) demand=${cw.demand} > ${cw.baseCapacity} FAIL.`,
      });
    }
    failReasons.push({
      tag: String(failReasons.length + 1).padStart(2, '0'),
      txt: `t=1 cpu1 j1[0..10], cpu2 j7[1..6], cpu3 j4[1..8] -> j6 r=2 p=2 d=5 wait to t=6 finish 8 > 5 FAIL.`,
    });

    const colGap = 10;
    const halfW = (pageW - colGap) / 2;
    for (let i = 0; i < failReasons.length; i += 2) {
      const left = failReasons[i];
      const right = failReasons[i + 1];
      doc.font('DejaVuBold').fontSize(9.2);
      const lH = doc.heightOfString(left.txt, { width: halfW - 40, lineGap: 2.8 });
      const rH = right ? doc.heightOfString(right.txt, { width: halfW - 40, lineGap: 2.8 }) : 0;
      const cardH = Math.max(lH, rH) + 18;
      y = ensureSpace(y, cardH + 6);

      const drawGridCard = (item: { tag: string; txt: string }, cx: number, cw: number) => {
        doc.save();
        doc.roundedRect(cx, y, cw, cardH, 3).fill('#FFFFFF');
        doc.roundedRect(cx, y, cw, cardH, 3).strokeColor('#FECACA').lineWidth(0.9).stroke();
        doc.rect(cx + 1, y + 1, 3.5, cardH - 2).fill('#DC2626');
        doc.roundedRect(cx + 10, y + 8, 20, 15, 2.5).fill('#1E293B');
        doc.restore();
        doc.font('DejaVuBold').fontSize(8).fillColor('#F8FAFC')
          .text(item.tag, cx + 10, y + 10.5, { width: 20, align: 'center' });
        doc.font('DejaVuBold').fontSize(9.0).fillColor('#0F172A')
          .text(item.txt, cx + 36, y + 9, { width: cw - 44, lineGap: 2.8 });
      };

      if (right) {
        drawGridCard(left, x0, halfW);
        drawGridCard(right, x0 + halfW + colGap, halfW);
      } else {
        drawGridCard(left, x0, pageW);
      }
      y += cardH + 7;
    }

    // =========================================================================
    // PAGE 3 (Body 2): Section 4 - Attempt 1 (Before Fix)
    // =========================================================================
    doc.addPage();
    y = 26;
    if (result.strategy === 'deadline_relaxation') {
      y = drawPlainSectionHeading(y, '4. run 1 (before fix)');
    }
    y = drawKpiStrip(y, [
      { label: 'Makespan', value: String(result.attempt1.makespan), accent: '#334155', bg: '#F8FAFC', border: '#CBD5E1' },
      { label: 'Met', value: String(result.jobs.length - result.attempt1.missed.length), accent: '#047857', bg: '#ECFDF5', border: '#A7F3D0' },
      { label: 'Missed', value: String(result.attempt1.missed.length), accent: '#B91C1C', bg: '#FEF2F2', border: '#FECACA' },
    ]);

    if (fs.existsSync(dispatch1Path)) {
      y = ensureSpace(y, 148);
      const dBoxY = y;
      const dBoxH = 142;
      doc.save();
      doc.roundedRect(x0, dBoxY, pageW, dBoxH, 4).fill('#0F172A');
      doc.roundedRect(x0, dBoxY, pageW, dBoxH, 4).strokeColor('#334155').lineWidth(0.9).stroke();
      doc.restore();
      doc.image(dispatch1Path, x0 + 4, dBoxY + 4, { fit: [pageW - 8, dBoxH - 8], align: 'center', valign: 'center' });
      y = dBoxY + dBoxH + 6;
    } else {
      const sd1Rows = Object.keys(result.attempt1.schedule)
        .sort((a, b) => Number(a) - Number(b))
        .map((cpu) => {
          const iv = result.attempt1.schedule[cpu]
            .map(([s, e, n]) => `[${s}-${e}] ${n}`)
            .join(', ');
          return [`CPU ${Number(cpu) + 1}`, iv || '-'];
        });
      y = drawPdfTable(doc, ['CPU', 'Intervals'], sd1Rows, [76, pageW - 76], x0, y, '#312E81', -1, {
        altRowBg: '#F8FAFC',
        borderColor: '#C7D2FE',
      });
    }

    const chk1Rows = result.attempt1.checks.map((c) => [
      c.name,
      c.r,
      c.p,
      c.d,
      c.cpu ? `CPU ${c.cpu}` : '-',
      c.start !== null && c.completion !== null ? `[${c.start}-${c.completion}]` : '-',
      c.completion ?? '-',
      c.ok ? 'OK' : 'MISSED',
    ]);
    y = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'd', 'CPU', 'Window', 'Finish', 'Status'],
      chk1Rows,
      [50, 45, 45, 45, 65, 85, 65, pageW - 400],
      x0,
      y + 2,
      '#312E81',
      7,
      { altRowBg: '#EEF2FF', borderColor: '#C7D2FE', rowH: 18.2 }
    );

    if (fs.existsSync(g1Path)) {
      const minBox = 180;
      y = ensureSpace(y + 6, minBox + 18);
      const availH = Math.min(234, maxY - y - 4);
      doc.font('DejaVuBold').fontSize(8.8).fillColor('#334155')
        .text('g_1.png', x0, y);
      const boxY = y + 12;
      const boxH = Math.max(160, availH - 14);
      doc.save();
      doc.roundedRect(x0, boxY, pageW, boxH, 4).fill('#F8FAFC');
      doc.roundedRect(x0, boxY, pageW, boxH, 4).strokeColor('#CBD5E1').lineWidth(0.9).stroke();
      doc.restore();
      doc.image(g1Path, x0 + 4, boxY + 4, { fit: [pageW - 8, boxH - 8], align: 'center', valign: 'center' });
      y = boxY + boxH + 6;
    }

    // =========================================================================
    // PAGE 4 (Body 3): Section 5 (Proposed Solution) + Section 5.1 (Comparison Table)
    // =========================================================================
    doc.addPage();
    y = 32;
    const isRelaxDefault = result.strategy === 'deadline_relaxation';
    if (isRelaxDefault) {
      y = drawPlainSectionHeading(y, '5. part 2 how we solve problem (deadline relax)');
      y = drawPlainBodyText(
        y,
        'To be honest, run 1 was rough: 6 jobs missed (j2 j3 j5 j6 j8 j9), 4 ok (j1 j4 j7 j10) on 3 cpu.\n' +
        'keep 10 jobs same (r, p, 3 cpu unchanged), edit d only: j6 5->8, j3 10->11, j5 10->17, j8 16->18, j2 20->26, j9 20->28. ' +
        'new d = finish time (slack=0, no cushion). skip burst trim keep real p same. j1 j4 j7 j10 stay same ok first run.',
        9.3,
        3.2
      );
    } else {
      y = drawNoteBox(
        y,
        stratMeta.en,
        [stratMeta.detailEn],
        '#F0FDFA',
        '#99F6E4',
        '#115E59'
      );
    }

    if (result.droppedJobs.length > 0) {
      y = ensureSpace(y, 20);
      doc.font('DejaVuBold').fontSize(9.5).fillColor('#C2410C')
        .text(`dropped: ${result.droppedJobs.join(', ')}`, x0, y);
      y += 18;
    }

    const solMap = new Map(result.solutionJobs.map((sj) => [sj.name, sj]));
    const compRows = result.jobs.map((orig) => {
      const mod = solMap.get(orig.name);
      if (!mod) {
        return [
          orig.name,
          orig.r,
          orig.p,
          orig.d,
          'DROPPED',
          'dropped',
        ];
      }
      const changes: string[] = [];
      if (mod.d !== orig.d) changes.push(`d:${orig.d}->${mod.d}`);
      if (mod.p !== orig.p) changes.push(`p:${orig.p}->${mod.p}`);
      if (mod.r !== orig.r) changes.push(`r:${orig.r}->${mod.r}`);
      return [
        orig.name,
        `${orig.r}->${mod.r}`,
        `${orig.p}->${mod.p}`,
        orig.d,
        mod.d,
        changes.length > 0 ? changes.join(', ') : (result.solCpus !== result.baseCpus ? `cpus:${result.baseCpus}->${result.solCpus}` : 'same'),
      ];
    });

    y = drawPlainSectionHeading(y + 8, '5.1 before vs after comparison');
    y = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'old d', 'new d', 'change'],
      compRows,
      [50, 68, 68, 56, 56, pageW - 298],
      x0,
      y + 2,
      '#0369A1',
      -1,
      { altRowBg: '#F0F9FF', borderColor: '#BAE6FD', rowH: 21 }
    );

    // =========================================================================
    // PAGE 5 (Body 4): Section 5.2 - Step-by-Step EDF Dispatch Trace
    // =========================================================================
    doc.addPage();
    y = 32;
    if (isRelaxDefault) {
      y = drawPlainSectionHeading(y, '5.2 step trace after fix');
      y = drawPlainBodyText(
        y,
        'Below is the dispatch trace on 3 CPUs after fixing d (t=0 to t=17, 10/10 OK, 0 missed).',
        9.3,
        3.2
      );
    } else {
      y = drawPlainSectionHeading(y, '5.2 Step-by-Step EDF Dispatch Trace');
    }

    if (result.solution.trace && result.solution.trace.length > 0) {
      y += 4;
      const traceRows = result.solution.trace.slice(0, 14).map((tr) => {
        const jobMeta = solMap.get(tr.job);
        const origR = jobMeta ? jobMeta.r : tr.time;
        return [
          `t=${tr.time}`,
          tr.job,
          origR,
          tr.deadline,
          `CPU ${tr.cpu}`,
          `[${tr.start}-${tr.end}]`,
          tr.ok ? 'OK' : 'MISSED',
        ];
      });
      y = drawPdfTable(
        doc,
        ['Start', 'Job', 'r', 'd', 'CPU', 'Window', 'Status'],
        traceRows,
        [54, 48, 44, 44, 70, pageW - 322, 62],
        x0,
        y,
        '#3730A3',
        6,
        { altRowBg: '#EEF2FF', borderColor: '#C7D2FE', rowH: 21.5 }
      );
    }

    // =========================================================================
    // PAGE 6 (Body 5): Section 6 - Rescheduled EDF Execution & Verification
    // =========================================================================
    doc.addPage();
    y = 26;
    if (isRelaxDefault) {
      y = drawPlainSectionHeading(y, '6. run 2 after fix (3 CPUs)');
      y = drawPlainBodyText(
        y,
        're-run edf on same 3 cpu: cpu 1 j1 [0-10] j8 [10-18], cpu 2 j10 [0-1] j7 [1-6] j6 [6-8] j3 [8-11] j2 [11-26], cpu 3 j4 [1-8] j5 [8-17] j9 [17-28]. makespan 28, 0 miss, SUCCESS - All 10 scheduled jobs met deadlines (only failed d extended, others same, red lines behind bars in g_2.png).',
        8.6,
        2.2
      );
    }
    y = drawKpiStrip(y, [
      { label: 'Makespan', value: String(result.solution.makespan), accent: '#334155', bg: '#F8FAFC', border: '#CBD5E1' },
      { label: 'Met', value: String(result.solutionJobs.length - result.solution.missed.length), accent: '#047857', bg: '#ECFDF5', border: '#A7F3D0' },
      {
        label: 'Missed',
        value: String(result.solution.missed.length),
        accent: result.solution.missed.length === 0 ? '#059669' : '#B91C1C',
        bg: result.solution.missed.length === 0 ? '#ECFDF5' : '#FEF2F2',
        border: result.solution.missed.length === 0 ? '#A7F3D0' : '#FECACA',
      },
    ]);

    if (fs.existsSync(dispatch2Path)) {
      y = ensureSpace(y, 124);
      const dBoxY = y;
      const dBoxH = 118;
      doc.save();
      doc.roundedRect(x0, dBoxY, pageW, dBoxH, 4).fill('#0F172A');
      doc.roundedRect(x0, dBoxY, pageW, dBoxH, 4).strokeColor('#334155').lineWidth(0.9).stroke();
      doc.restore();
      doc.image(dispatch2Path, x0 + 4, dBoxY + 4, { fit: [pageW - 8, dBoxH - 8], align: 'center', valign: 'center' });
      y = dBoxY + dBoxH + 5;
    } else {
      const sd2Rows = Object.keys(result.solution.schedule)
        .sort((a, b) => Number(a) - Number(b))
        .map((cpu) => {
          const iv = result.solution.schedule[cpu]
            .map(([s, e, n]) => `[${s}-${e}] ${n}`)
            .join(', ');
          return [`CPU ${Number(cpu) + 1}`, iv || '-'];
        });
      y = drawPdfTable(doc, ['CPU', 'Intervals'], sd2Rows, [76, pageW - 76], x0, y, '#047857', -1, {
        altRowBg: '#ECFDF5',
        borderColor: '#A7F3D0',
      });
    }

    const chk2Rows = result.solution.checks.map((c) => [
      c.name,
      c.r,
      c.p,
      c.d,
      c.cpu ? `CPU ${c.cpu}` : '-',
      c.start !== null && c.completion !== null ? `[${c.start}-${c.completion}]` : '-',
      c.completion ?? '-',
      c.ok ? 'OK' : 'MISSED',
    ]);
    y = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'd', 'CPU', 'Window', 'Finish', 'Status'],
      chk2Rows,
      [50, 45, 45, 45, 65, 85, 65, pageW - 400],
      x0,
      y + 2,
      '#047857',
      7,
      { altRowBg: '#ECFDF5', borderColor: '#A7F3D0', rowH: 17.2 }
    );

    if (fs.existsSync(g2Path)) {
      const minBox = 160;
      y = ensureSpace(y + 5, minBox + 16);
      const availH = Math.min(206, maxY - y - 4);
      doc.font('DejaVuBold').fontSize(8.5).fillColor('#334155')
        .text('g_2.png', x0, y);
      const boxY = y + 12;
      const boxH = Math.max(150, availH - 14);
      doc.save();
      doc.roundedRect(x0, boxY, pageW, boxH, 4).fill('#F8FAFC');
      doc.roundedRect(x0, boxY, pageW, boxH, 4).strokeColor('#CBD5E1').lineWidth(0.9).stroke();
      doc.restore();
      doc.image(g2Path, x0 + 4, boxY + 4, { fit: [pageW - 8, boxH - 8], align: 'center', valign: 'center' });
      y = boxY + boxH + 6;
    }

    // =========================================================================
    // PAGE 7 (Body 6): Section 7 - Executive Summary (Part 1: Problem, Causes, Blocking Table, Attempt 1)
    // =========================================================================
    doc.addPage();
    y = 34;

    const metNames1 = result.attempt1.checks.filter((c) => c.ok).map((c) => c.name);
    const missedNames1 = result.attempt1.checks.filter((c) => !c.ok).map((c) => c.name);
    const isDefaultBlockingScenario =
      result.mode === 'non_preemptive' &&
      result.baseCpus === 3 &&
      result.attempt1.schedule['0']?.[0]?.[2] === 'j1' &&
      result.attempt1.schedule['1']?.[0]?.[2] === 'j10' &&
      result.attempt1.schedule['1']?.[1]?.[2] === 'j7' &&
      result.attempt1.schedule['2']?.[0]?.[2] === 'j4' &&
      result.attempt1.schedule['1']?.[2]?.[2] === 'j6';

    if (isRelaxDefault) {
      y = drawPlainSectionHeading(y, '7. summary');
      y = drawNoteBox(
        y,
        '',
        ['Goal: schedule 10 jobs (j1..j10) on 3 CPUs via non_preemptive EDF (ready job goes first free CPU).'],
        '#F5F7FF',
        '#C7D2FE',
        '#3730A3'
      );

      // Card 2: Root Causes + CPU Release Order Table + j6 Conclusion
      const causeLine1 = rw('j5 (r=6, p=9, d=10) window=4 < 9 (10-6=4, 6+9=15 > 10, solo fail).');
      const causeLine2 = rw('sum(p)=71 > 3*20=60 (short 11).');
      const causeLine3 = rw(
        't=0 CPU1 j1[0-10], CPU2 j10[0-1] (CPU3 idle), t=1 CPU2 j7[1-6], CPU3 j4[1-8] keep all 3 CPUs busy ' +
        '(CPU2 free 1st t=6, CPU3 t=8, CPU1 t=10), so j6 (r=2, p=2, d=5) waits until t=6, ends 8 > 5 (late by 3).'
      );
      const causeFooter = rw('j6 r=2 -> CPU2 free t=6 -> ends 8 > d=5 (missed).');
      const innerW = pageW - 28;
      doc.font('DejaVu').fontSize(9.2);
      const c1H = doc.heightOfString(causeLine1, { width: innerW, lineGap: 3.4 });
      const c2H = doc.heightOfString(causeLine2, { width: innerW, lineGap: 3.4 });
      const c3H = doc.heightOfString(causeLine3, { width: innerW, lineGap: 3.4 });
      const cfH = doc.heightOfString(causeFooter, { width: innerW, lineGap: 3.4 });
      const cpuTblH = isDefaultBlockingScenario ? 4 * 22 + 12 : 0;
      const card2H = 12 + c1H + 6 + c2H + 6 + c3H + 10 + cpuTblH + cfH + 12;
      y = ensureSpace(y, card2H + 10);

      doc.save();
      doc.roundedRect(x0, y, pageW, card2H, 3).fill('#F5F7FF');
      doc.roundedRect(x0, y, pageW, card2H, 3).strokeColor('#C7D2FE').lineWidth(0.9).stroke();
      doc.rect(x0 + 1, y + 1, 4, card2H - 2).fill('#3730A3');
      doc.restore();

      let cy = y + 12;
      doc.font('DejaVu').fontSize(9.2).fillColor('#0F172A');
      doc.text(causeLine1, x0 + 14, cy, { width: innerW, lineGap: 3.4 });
      cy += c1H + 6;
      doc.text(causeLine2, x0 + 14, cy, { width: innerW, lineGap: 3.4 });
      cy += c2H + 6;
      doc.text(causeLine3, x0 + 14, cy, { width: innerW, lineGap: 3.4 });
      cy += c3H + 10;

      if (isDefaultBlockingScenario) {
        cy = drawPdfTable(
          doc,
          ['CPU', 'Busy', 'Free', 'Order'],
          [
            ['CPU 1', 'j1 [0-10]', '10', '3rd'],
            ['CPU 2', 'j7 [1-6]', '6', '1st'],
            ['CPU 3', 'j4 [1-8]', '8', '2nd'],
          ],
          [70, 110, 90, innerW - 270],
          x0 + 14,
          cy,
          '#312E81',
          -1,
          {
            rowH: 22,
            headerFontSize: 9.0,
            cellFontSize: 9.0,
            boldCells: false,
            altRowBg: '#EEF2FF',
            borderColor: '#C7D2FE',
          }
        );
        cy += 10;
      }

      doc.font('DejaVuBold').fontSize(9.2).fillColor('#0F172A')
        .text(causeFooter, x0 + 14, cy, { width: innerW, lineGap: 3.4 });
      y = y + card2H + 12;

      // Card 3: Attempt 1 Outcome
      y = drawNoteBox(
        y,
        '',
        [
          `Attempt 1: makespan=${result.attempt1.makespan} (j8 [10-18] 8u CPU1, j9 [17-28] CPU3), ` +
          '6 missed (j2 [11-26], j3 [8-11], j5 [8-17], j6 [6-8], j8 [10-18], j9 [17-28]), ' +
          '4 OK (j1 [0-10], j4 [1-8], j7 [1-6], j10 [0-1]).',
        ],
        '#F5F7FF',
        '#C7D2FE',
        '#3730A3'
      );

      // =========================================================================
      // PAGE 8 (Body 7): Section 7.2 - Solution Options & Final Verification
      // =========================================================================
      doc.addPage();
      y = 36;
      y = drawPlainSectionHeading(y, '7.2 fix & verification');

      // Card 4: Option 1 vs Option 2 Table + Explanations
      const opt1Txt = rw(
        'Fix (deadline relaxation, Option 1, same 10 jobs, r, p, 3 CPUs): ' +
        'j2 d:20->26, j3 d:10->11, j5 d:10->17, j6 d:5->8, j8 d:16->18, j9 d:20->28 (slack=0).'
      );
      const opt2Txt = rw(
        'Option 2 (burst trim, strict d kept, skipped): ' +
        'j1:10->3, j2:15->10, j4:7->5, j5:9->4, j8:8->6, j9:11->10 (sum 71->49, makespan=20).'
      );
      doc.font('DejaVu').fontSize(9.2);
      const o1H = doc.heightOfString(opt1Txt, { width: innerW, lineGap: 3.6 });
      const o2H = doc.heightOfString(opt2Txt, { width: innerW, lineGap: 3.6 });
      const optTblH = 3 * 25;
      const card4H = 12 + optTblH + 12 + o1H + 8 + o2H + 12;
      y = ensureSpace(y, card4H + 10);

      doc.save();
      doc.roundedRect(x0, y, pageW, card4H, 3).fill('#F0F9FF');
      doc.roundedRect(x0, y, pageW, card4H, 3).strokeColor('#BAE6FD').lineWidth(0.9).stroke();
      doc.rect(x0 + 1, y + 1, 4, card4H - 2).fill('#0369A1');
      doc.restore();

      let oY = y + 12;
      oY = drawPdfTable(
        doc,
        ['Option', 'Kept', 'Adjusted', 'Result', 'Makespan'],
        [
          ['Option 1 (Relax d)', '(r, p), 3 CPUs', 'j2:26 j3:11 j5:17 j6:8 j8:18 j9:28 (slack=0)', '10/10 OK', '28'],
          ['Option 2 (Trim p)', '(r, d), 3 CPUs', 'j1:3 j2:10 j4:5 j5:4 j8:6 j9:10 (sum 71->49)', '10/10 OK', '20'],
        ],
        [104, 72, innerW - 294, 54, 64],
        x0 + 14,
        oY,
        '#0369A1',
        -1,
        { altRowBg: '#E0F2FE', borderColor: '#BAE6FD', rowH: 25, cellFontSize: 7.9, headerFontSize: 8.3 }
      );
      oY += 12;
      doc.font('DejaVu').fontSize(9.2).fillColor('#0F172A');
      doc.text(opt1Txt, x0 + 14, oY, { width: innerW, lineGap: 3.6 });
      oY += o1H + 8;
      doc.text(opt2Txt, x0 + 14, oY, { width: innerW, lineGap: 3.6 });
      y = y + card4H + 12;

      // Card 5: Final Verification
      y = drawNoteBox(
        y,
        '',
        [
          'Run 2: 10/10 OK, makespan=28; j5 (d-r=4 < 9) fails solo under EDF, non_preemptive lock delays j6 (r=2, d=5) until t=6 (finish 8), extending d fixes all 10 jobs with r, p intact.',
        ],
        '#ECFDF5',
        '#A7F3D0',
        '#047857'
      );
    } else {
      const summaryLines: string[] = [
        `Attempt 1: ${metNames1.length} OK (${metNames1.join(' ') || 'none'}), ${missedNames1.length} miss (${missedNames1.join(' ') || 'none'}), makespan=${result.attempt1.makespan}.`,
        isDefaultBlockingScenario
          ? 'j6 r=2 waits CPU2 t=6 finish 8 > d=5 FAIL.'
          : `blocking waits past d.`,
        stratMeta.detailEn,
        `Final result: ${result.solutionJobs.length}/${result.jobs.length} OK, makespan=${result.solution.makespan}, ${result.solCpus} CPUs.`,
      ];
      drawNoteBox(
        y,
        'Summary',
        summaryLines,
        '#F8FAFC',
        '#CBD5E1',
        '#312E81'
      );
    }

    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.save();
      if (i > 0) {
        doc.rect(0, 0, doc.page.width, 4).fill('#312E81');
        doc.rect(0, 0, 120, 4).fill('#38BDF8');
      }
      doc.moveTo(x0, doc.page.height - 28).lineTo(x0 + pageW, doc.page.height - 28)
        .strokeColor('#CBD5E1').lineWidth(0.7).stroke();
      doc.font('DejaVu').fontSize(8).fillColor('#64748B')
        .text(`${i + 2} / ${range.count + 1}`, x0, doc.page.height - 22, {
          width: pageW,
          align: 'right',
          lineBreak: false,
        });
      doc.restore();
      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
    stream.on('finish', async () => {
      if (!hasCover) {
        resolve();
        return;
      }
      try {
        const bodyDoc = await PDFLibDocument.load(fs.readFileSync(bodyPdfPath));
        const mergedDoc = await PDFLibDocument.create();
        mergedDoc.setTitle('OS Project - EDF 3 CPUs');
        mergedDoc.setAuthor('Lab Submission');

        try {
          const coverPngBuf = await renderRedesignedCoverPngBuffer();
          const covImg = await mergedDoc.embedPng(coverPngBuf);
          const pW = 595.28;
          const pH = 841.89;
          const firstPage = mergedDoc.addPage([pW, pH]);
          firstPage.drawImage(covImg, { x: 0, y: 0, width: pW, height: pH });
        } catch {
          if (fs.existsSync(COVER_PDF_PATH)) {
            const coverDoc = await PDFLibDocument.load(fs.readFileSync(COVER_PDF_PATH));
            const coverPages = await mergedDoc.copyPages(coverDoc, coverDoc.getPageIndices());
            for (const cp of coverPages) {
              mergedDoc.addPage(cp);
            }
          }
        }

        const bodyPages = await mergedDoc.copyPages(bodyDoc, bodyDoc.getPageIndices());
        for (const bp of bodyPages) {
          mergedDoc.addPage(bp);
        }

        const mergedBytes = await mergedDoc.save();
        fs.writeFileSync(pdfPath, mergedBytes);
        if (fs.existsSync(bodyPdfPath)) fs.unlinkSync(bodyPdfPath);
        resolve();
      } catch (mergeErr) {
        try {
          fs.renameSync(bodyPdfPath, pdfPath);
          resolve();
        } catch {
          reject(mergeErr);
        }
      }
    });
    stream.on('error', reject);
  });
}

export function listProjectFiles(): Array<{ name: string; relPath: string; sizeBytes: number; sizeHuman: string; mtime: string }> {
  const results: Array<{ name: string; relPath: string; sizeBytes: number; sizeHuman: string; mtime: string }> = [];
  if (!fs.existsSync(PROJECT_DIR)) return results;

  const walk = (dir: string, prefix = '') => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else {
        const st = fs.statSync(full);
        results.push({
          name: ent.name,
          relPath: rel,
          sizeBytes: st.size,
          sizeHuman: formatBytes(st.size),
          mtime: st.mtime.toISOString(),
        });
      }
    }
  };
  walk(PROJECT_DIR);
  return results;
}

export function getOutputArtifacts(): ArtifactInfo[] {
  const names = ['EDF_Real_Time_Scheduling_3CPUs_Report.pdf', 'g_1.png', 'g_2.png'];
  const list: ArtifactInfo[] = [];
  for (const name of names) {
    const full = path.join(OUTPUT_DIR, name);
    if (fs.existsSync(full)) {
      const st = fs.statSync(full);
      list.push({
        name,
        path: `output/${name}`,
        sizeBytes: st.size,
        sizeHuman: formatBytes(st.size),
        mtime: st.mtime.toISOString(),
        url: `/api/output/${name}?t=${Math.floor(st.mtimeMs)}`,
      });
    }
  }
  return list;
}

export async function executeRealEdfRun(req: RunRequest = {}): Promise<RunResult> {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const jobs: JobInput[] = Array.isArray(req.jobs) && req.jobs.length > 0
    ? req.jobs.map((j, i) => ({
        name: String(j.name || `j${i + 1}`).trim().slice(0, 16),
        r: Math.max(0, Math.min(200, Math.floor(Number(j.r) || 0))),
        p: Math.max(1, Math.min(200, Math.floor(Number(j.p) || 1))),
        d: Math.max(1, Math.min(300, Math.floor(Number(j.d) || 1))),
      }))
    : DEFAULT_JOBS;

  const baseCpus = Math.max(1, Math.min(12, Math.floor(Number(req.baseCpus) || 3)));
  const mode: SchedulingMode =
    req.mode === 'preemptive' || req.mode === 'edf_main' ? req.mode : 'non_preemptive';
  const strategy: SolutionStrategy =
    req.strategy === 'admission_control' ||
    req.strategy === 'burst_compression' ||
    req.strategy === 'add_cpu_moldable'
      ? req.strategy
      : 'deadline_relaxation';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edf-run-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const jsonOutPath = path.join(tmpDir, 'result.json');

  fs.writeFileSync(cfgPath, JSON.stringify({ jobs, baseCpus, mode, strategy }), 'utf-8');

  const t0 = Date.now();
  const args = [
    'main.py',
    '--config', cfgPath,
    '--json-out', jsonOutPath,
    '--output-dir', OUTPUT_DIR,
    '--base-cpus', String(baseCpus),
    '--mode', mode,
    '--strategy', strategy,
  ];

  const { exitCode, logs } = await new Promise<{ exitCode: number; logs: string[] }>((resolve) => {
    const child = spawn('python3', args, { cwd: PROJECT_DIR });
    const lines: string[] = [];

    const pushChunk = (buf: Buffer) => {
      const text = buf.toString('utf-8');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim().length > 0) lines.push(line);
      }
    };

    child.stdout.on('data', pushChunk);
    child.stderr.on('data', pushChunk);
    child.on('close', (code) => resolve({ exitCode: code ?? 1, logs: lines }));
    child.on('error', (err) => {
      lines.push(`ERROR | Failed to spawn python3: ${err.message}`);
      resolve({ exitCode: 1, logs: lines });
    });
  });

  if (exitCode !== 0 || !fs.existsSync(jsonOutPath)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`Python execution failed (exit=${exitCode}): ${logs.join(' | ')}`);
  }

  const pyResult = JSON.parse(fs.readFileSync(jsonOutPath, 'utf-8'));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const g1Path = path.join(OUTPUT_DIR, 'g_1.png');
  const g2Path = path.join(OUTPUT_DIR, 'g_2.png');
  const pdfPath = path.join(OUTPUT_DIR, 'EDF_Real_Time_Scheduling_3CPUs_Report.pdf');
  const legacyPdfPath = path.join(OUTPUT_DIR, 'report.pdf');
  if (fs.existsSync(legacyPdfPath)) fs.unlinkSync(legacyPdfPath);

  const nowTs = () => new Date().toTimeString().slice(0, 8);

  const svg1 = buildGanttSvg(
    pyResult.attempt1.schedule,
    pyResult.jobs,
    pyResult.baseCpus,
    pyResult.attempt1.makespan,
    `Attempt 1: EDF on ${pyResult.baseCpus} CPUs (${pyResult.attempt1.missed.length} missed)`,
    {
      fileName: 'output/g_1.png',
      mode: pyResult.mode,
      missedCount: pyResult.attempt1.missed.length,
      jobCount: pyResult.jobs.length,
      pythonVersion: pyResult.pythonVersion,
    }
  );
  renderSvgToPng(svg1, g1Path);
  logs.push(`${nowTs()} | INFO    | Chart written: output/g_1.png (${formatBytes(fs.statSync(g1Path).size)})`);

  const stratMeta = getStrategyLabel(strategy);
  const svg2 = buildGanttSvg(
    pyResult.solution.schedule,
    pyResult.solutionJobs,
    pyResult.solCpus,
    pyResult.solution.makespan,
    `Solution (${stratMeta.en}): ${pyResult.solCpus} CPUs`,
    {
      fileName: 'output/g_2.png',
      mode: pyResult.solMode || pyResult.mode,
      missedCount: pyResult.solution.missed.length,
      jobCount: pyResult.solutionJobs.length,
      pythonVersion: pyResult.pythonVersion,
    }
  );
  renderSvgToPng(svg2, g2Path);
  logs.push(`${nowTs()} | INFO    | Chart written: output/g_2.png (${formatBytes(fs.statSync(g2Path).size)})`);

  const dTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edf-disp-'));
  const d1Path = path.join(dTmpDir, 'dispatch_1.png');
  const d2Path = path.join(dTmpDir, 'dispatch_2.png');
  try {
    const dSvg1 = buildDispatchScreenshotSvg(
      pyResult.attempt1.schedule,
      pyResult.attempt1.checks,
      pyResult.baseCpus,
      pyResult.attempt1.makespan,
      pyResult.attempt1.missed.length,
      pyResult.jobs.length,
      `Attempt 1 — EDF on ${pyResult.baseCpus} CPUs (Original)`,
      pyResult.attempt1.missed.length > 0
        ? `Result: EDF FAILED (${pyResult.attempt1.missed.length} job(s) missed deadline)`
        : 'Result: SUCCESS — All jobs met deadlines.',
      pyResult.mode,
      pyResult.pythonVersion
    );
    renderSvgToPng(dSvg1, d1Path);

    const dSvg2 = buildDispatchScreenshotSvg(
      pyResult.solution.schedule,
      pyResult.solution.checks,
      pyResult.solCpus,
      pyResult.solution.makespan,
      pyResult.solution.missed.length,
      pyResult.solutionJobs.length,
      `After Solution — ${stratMeta.en}`,
      pyResult.solution.missed.length === 0
        ? `Result: SUCCESS — All ${pyResult.solutionJobs.length} scheduled jobs met deadlines.`
        : `Result: EDF FAILED (${pyResult.solution.missed.length} missed)`,
      pyResult.solMode || pyResult.mode,
      pyResult.pythonVersion
    );
    renderSvgToPng(dSvg2, d2Path);

    await generatePdfReport(pdfPath, g1Path, g2Path, d1Path, d2Path, pyResult);
  } finally {
    fs.rmSync(dTmpDir, { recursive: true, force: true });
  }
  logs.push(`${nowTs()} | INFO    | PDF written: output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf (${formatBytes(fs.statSync(pdfPath).size)})`);

  const durationMs = Date.now() - t0;

  return {
    runId: `${Date.now().toString(36)}`,
    timestamp: new Date().toISOString(),
    durationMs,
    exitCode,
    command: `python3 main.py --base-cpus ${baseCpus} --mode ${mode} --strategy ${strategy}`,
    pythonVersion: pyResult.pythonVersion,
    mode: pyResult.mode,
    strategy: pyResult.strategy,
    baseCpus: pyResult.baseCpus,
    solCpus: pyResult.solCpus,
    solMode: pyResult.solMode,
    droppedJobs: pyResult.droppedJobs || [],
    jobs: pyResult.jobs,
    solutionJobs: pyResult.solutionJobs,
    feasibility: pyResult.feasibility,
    attempt1: pyResult.attempt1,
    solution: pyResult.solution,
    logs,
    artifacts: getOutputArtifacts(),
  };
}
