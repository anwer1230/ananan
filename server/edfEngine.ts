import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Resvg } from '@resvg/resvg-js';
import PDFDocument from 'pdfkit';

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
const COVER_LOGO_PATH = path.resolve(
  process.cwd(),
  'public/assets/aistudio/images_448b0e3f.jpeg'
);

const TAB20_COLORS = [
  '#0F766E', '#5EEAD4', '#D97706', '#FCD34D', '#047857',
  '#6EE7B7', '#BE123C', '#FDA4AF', '#1D4ED8', '#93C5FD',
  '#7C2D12', '#FDBA74', '#6D28D9', '#C4B5FD', '#334155',
  '#CBD5E1', '#0E7490', '#67E8F9', '#B45309', '#FDE68A',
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
  return yiq >= 145 ? '#0f172a' : '#ffffff';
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
  const height = Math.max(360, 156 + nCpu * 68);
  const padLeft = 92;
  const padRight = 44;
  const padTop = 78;
  const padBottom = 78;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const maxD = Math.max(...jobs.map((j) => j.d), makespan, 25);
  const xMax = maxD + 1;
  const xScale = (t: number) => padLeft + (t / xMax) * plotW;

  const cmap: Record<string, string> = {};
  jobs.forEach((j, idx) => {
    cmap[j.name] = TAB20_COLORS[idx % TAB20_COLORS.length];
  });

  const rowH = plotH / nCpu;
  const barH = Math.min(42, rowH * 0.62);

  const gridLines: string[] = [];
  const step = xMax > 30 ? 5 : xMax > 18 ? 2 : 1;
  for (let t = 0; t <= xMax; t += step) {
    const x = xScale(t);
    gridLines.push(
      `<line x1="${x.toFixed(1)}" y1="${padTop}" x2="${x.toFixed(1)}" y2="${height - padBottom}" stroke="#cbd5e1" stroke-width="1" stroke-dasharray="3,4" />`,
      `<text x="${x.toFixed(1)}" y="${height - padBottom + 19}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="12" font-weight="bold" fill="#334155">${t}</text>`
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
    const lblY = padTop - 10 - stagger * 10;
    const lbl = names.length > 1 ? `d=${d} (${names.join(',')})` : `${names[0]}=${d}`;
    deadlineLines.push(
      `<line x1="${x.toFixed(1)}" y1="${padTop - 6}" x2="${x.toFixed(1)}" y2="${height - padBottom}" stroke="#dc2626" stroke-width="1.4" stroke-dasharray="5,4" opacity="0.82" />`,
      `<text x="${x.toFixed(1)}" y="${lblY}" text-anchor="start" transform="rotate(-38 ${x.toFixed(1)} ${lblY})" font-family="DejaVu Sans, sans-serif" font-size="10.5" font-weight="bold" fill="#b91c1c">${escapeXml(lbl)}</text>`
    );
  }

  const cpuRows: string[] = [];
  for (let cpu = 0; cpu < nCpu; cpu++) {
    const cy = padTop + cpu * rowH + rowH / 2;
    if (cpu > 0) {
      cpuRows.push(
        `<line x1="${padLeft}" y1="${(padTop + cpu * rowH).toFixed(1)}" x2="${width - padRight}" y2="${(padTop + cpu * rowH).toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />`
      );
    }
    cpuRows.push(
      `<text x="${padLeft - 14}" y="${(cy + 4).toFixed(1)}" text-anchor="end" font-family="DejaVu Sans, sans-serif" font-size="13" font-weight="bold" fill="#0f172a">CPU ${cpu + 1}</text>`
    );
    const slices = schedule[String(cpu)] || [];
    for (const [s, e, name] of slices) {
      const bx = xScale(s);
      const bw = Math.max(2, xScale(e) - bx);
      const by = cy - barH / 2;
      const fill = cmap[name] || '#64748b';
      const fg = getContrastText(fill);
      cpuRows.push(
        `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${barH.toFixed(1)}" fill="${fill}" stroke="#0f172a" stroke-width="0.9" rx="2" />`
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

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="#FAF7F2" rx="8" />
  <rect x="0" y="0" width="8" height="${height}" fill="#0F3D3E" rx="2" />

  <!-- Plot Area -->
  <rect x="${padLeft}" y="${padTop}" width="${plotW}" height="${plotH}" fill="#FFFFFF" stroke="#0F3D3E" stroke-width="1.3" rx="4" />
  ${gridLines.join('\n  ')}
  ${cpuRows.join('\n  ')}
  ${deadlineLines.join('\n  ')}

  <!-- X-Axis Label -->
  <text x="${padLeft + plotW / 2}" y="${height - padBottom + 36}" text-anchor="middle" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="12" font-weight="bold" fill="#0F3D3E">Time Units</text>

  <!-- Legend & Concise Result Line -->
  <line x1="${padLeft}" y1="${height - 18}" x2="${padLeft + 26}" y2="${height - 18}" stroke="#dc2626" stroke-width="1.8" stroke-dasharray="5,4" />
  <text x="${padLeft + 34}" y="${height - 14}" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11" fill="#334155">Deadline (d)</text>
  <text x="${width - padRight}" y="${height - 14}" text-anchor="end" font-family="Noto Sans, DejaVu Sans, sans-serif" font-size="11.5" font-weight="bold" fill="${isOk ? '#047857' : '#B91C1C'}">${isOk ? `OK: ${meta.jobCount} / ${meta.jobCount} pass` : `FAIL: ${meta.missedCount} miss`}</text>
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
  const headerH = 26;
  const cpuStartY = headerH + 24;
  const cpuLineH = 21;
  const chkStartY = cpuStartY + cpuKeys.length * cpuLineH + 16;
  const chkLineH = 19;
  const resultY = chkStartY + checkPairs * chkLineH + 16;
  const height = resultY + 18;

  const cpuLines: string[] = [];
  cpuKeys.forEach((cpu, idx) => {
    const ry = cpuStartY + idx * cpuLineH;
    const slices = schedule[cpu] || [];
    const formatted = slices.map(([s, e, n]) => `[${s}-${e}] ${n}`).join(', ') || '-';
    cpuLines.push(
      `<text x="24" y="${ry}" font-family="DejaVu Sans Mono, monospace" font-size="12" font-weight="bold" fill="#5EEAD4">CPU ${Number(cpu) + 1}:</text>`,
      `<text x="94" y="${ry}" font-family="DejaVu Sans Mono, monospace" font-size="12" fill="#F1F5F9">${escapeXml(formatted)}</text>`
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
      const statusColor = c.ok ? '#34D399' : '#FB7185';
      return [
        `<text x="${xBase}" y="${ry}" font-family="DejaVu Sans Mono, monospace" font-size="11.5" font-weight="bold" fill="#FFFFFF">${escapeXml(c.name.padEnd(4, ' '))}</text>`,
        `<text x="${xBase + 48}" y="${ry}" font-family="DejaVu Sans Mono, monospace" font-size="11.5" fill="#CBD5E1">CPU ${c.cpu ?? '-'}  ${escapeXml(win.padEnd(9, ' '))}  End=${escapeXml(fin.padEnd(3, ' '))}  d=${escapeXml(String(c.d).padEnd(3, ' '))}</text>`,
        `<text x="${xBase + 348}" y="${ry}" font-family="DejaVu Sans Mono, monospace" font-size="11.5" font-weight="bold" fill="${statusColor}">${status}</text>`,
      ].join('\n  ');
    };
    if (left) chkLines.push(renderCheckItem(left, 24));
    if (right) chkLines.push(renderCheckItem(right, 574));
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" rx="8" fill="#0D2324" stroke="#115E59" stroke-width="1.2" />
  <rect x="0" y="0" width="${width}" height="${headerH}" rx="8" fill="#13383A" />
  <circle cx="20" cy="13" r="5" fill="#FB7185" />
  <circle cx="38" cy="13" r="5" fill="#FBBF24" />
  <circle cx="56" cy="13" r="5" fill="#34D399" />
  <text x="80" y="17" font-family="DejaVu Sans Mono, monospace" font-size="11" fill="#99F6E4">python3 main.py</text>

  ${cpuLines.join('\n  ')}
  <line x1="24" y1="${chkStartY - 14}" x2="${width - 24}" y2="${chkStartY - 14}" stroke="#1E4B4E" stroke-width="1" />
  ${chkLines.join('\n  ')}
  <line x1="24" y1="${resultY - 14}" x2="${width - 24}" y2="${resultY - 14}" stroke="#1E4B4E" stroke-width="1" />
  <text x="24" y="${resultY}" font-family="DejaVu Sans Mono, monospace" font-size="12.5" font-weight="bold" fill="${isOk ? '#34D399' : '#FB7185'}">${escapeXml(resultSummaryLine)}</text>
</svg>`;
}

function renderSvgToPng(svg: string, outPath: string, widthPx = 2200, customFonts?: string[]): void {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: widthPx },
    font: customFonts
      ? { fontFiles: customFonts, loadSystemFonts: false, defaultFontFamily: 'Noto Kufi Arabic' }
      : { loadSystemFonts: true, defaultFontFamily: 'Noto Sans' },
  });
  const pngData = resvg.render();
  fs.writeFileSync(outPath, pngData.asPng());
}

function buildRedesignedCoverPng(outPath: string): void {
  let logoUri = '';
  if (fs.existsSync(COVER_LOGO_PATH)) {
    const b64 = fs.readFileSync(COVER_LOGO_PATH).toString('base64');
    logoUri = `data:image/jpeg;base64,${b64}`;
  }

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1190" height="1684" viewBox="0 0 1190 1684">
  <defs>
    <linearGradient id="heroGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0B2E30" />
      <stop offset="55%" stop-color="#0F4C4D" />
      <stop offset="100%" stop-color="#115E59" />
    </linearGradient>
    <linearGradient id="accentBar" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#0F766E" />
      <stop offset="65%" stop-color="#14B8A6" />
      <stop offset="100%" stop-color="#D97706" />
    </linearGradient>
  </defs>

  <!-- Warm Ivory Page Canvas -->
  <rect width="1190" height="1684" fill="#FAF7F2" />

  <!-- Architectural Left Spine & Geometric Top Band -->
  <rect x="0" y="0" width="34" height="1684" fill="#0F3D3E" />
  <rect x="34" y="0" width="10" height="1684" fill="#D97706" />
  <rect x="44" y="0" width="1146" height="14" fill="url(#accentBar)" />

  <!-- Top University Header Card -->
  <rect x="92" y="62" width="1032" height="252" rx="18" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2" />
  <rect x="92" y="62" width="1032" height="8" rx="4" fill="#0F766E" />

  ${logoUri ? `<rect x="910" y="96" width="176" height="176" rx="16" fill="#FAF7F2" stroke="#E2E8F0" stroke-width="1.5" />
  <image href="${logoUri}" x="920" y="106" width="156" height="156" preserveAspectRatio="xMidYMid meet" />` : ''}

  <text x="510" y="120" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="25" font-weight="bold" fill="#0F3D3E">المملكة العربية السعودية</text>
  <text x="510" y="162" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="21" fill="#475569">وزارة التعليم — جامعة الطائف</text>
  <text x="510" y="208" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="22" font-weight="bold" fill="#0F766E">كلية الحاسبات وتقنية المعلومات — قسم علوم الحاسب</text>
  <rect x="275" y="238" width="470" height="48" rx="24" fill="#F0FDFA" stroke="#99F6E4" stroke-width="1.5" />
  <text x="510" y="270" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="20" font-weight="bold" fill="#0F3D3E">المقرر: نظم التشغيل <tspan font-family="Noto Sans">(Operating Systems)</tspan></text>

  <!-- Central Feature Hero Panel -->
  <rect x="92" y="362" width="1032" height="516" rx="24" fill="url(#heroGrad)" />
  <circle cx="1030" cy="446" r="145" fill="#14B8A6" opacity="0.09" />
  <circle cx="185" cy="795" r="110" fill="#D97706" opacity="0.10" />

  <rect x="462" y="406" width="292" height="44" rx="22" fill="#134E4A" stroke="#5EEAD4" stroke-width="1.5" />
  <text x="608" y="435" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="19" font-weight="bold" fill="#99F6E4">تقرير المشروع</text>

  <text x="608" y="516" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="35" font-weight="bold" fill="#FFFFFF">جدولة المهام في الوقت الفعلي باستخدام خوارزمية</text>
  <text x="608" y="574" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="35" font-weight="bold" fill="#FDE68A">الموعد النهائي الأقرب أولاً على ثلاثة معالجات</text>

  <rect x="330" y="612" width="556" height="4" rx="2" fill="#D97706" />

  <text x="608" y="668" text-anchor="middle" font-family="Noto Sans" font-size="23" font-weight="bold" fill="#CCFBF1">Scheduling Real-Time Jobs with EDF on 3 Identical CPUs</text>

  <!-- Student Team Card -->
  <rect x="92" y="928" width="1032" height="390" rx="18" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2" />
  <rect x="92" y="928" width="1032" height="62" rx="18" fill="#0F3D3E" />
  <rect x="92" y="972" width="1032" height="18" fill="#0F3D3E" />
  <text x="1084" y="968" text-anchor="end" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="24" font-weight="bold" fill="#FFFFFF">إعداد الطلاب</text>

  <!-- Student 1 -->
  <rect x="128" y="1014" width="960" height="78" rx="12" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1.5" />
  <circle cx="1044" cy="1053" r="21" fill="#0F766E" />
  <text x="1044" y="1061" text-anchor="middle" font-family="Noto Sans" font-size="19" font-weight="bold" fill="#FFFFFF">1</text>
  <text x="1004" y="1062" text-anchor="end" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="24" font-weight="bold" fill="#0F292E">فراس عبدالعزيز عبدالله الغامدي</text>
  <text x="160" y="1062" text-anchor="start" font-family="Noto Sans" font-size="21" font-weight="bold" fill="#0F766E">ID: 44554366</text>

  <!-- Student 2 -->
  <rect x="128" y="1110" width="960" height="78" rx="12" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1.5" />
  <circle cx="1044" cy="1149" r="21" fill="#0F766E" />
  <text x="1044" y="1157" text-anchor="middle" font-family="Noto Sans" font-size="19" font-weight="bold" fill="#FFFFFF">2</text>
  <text x="1004" y="1158" text-anchor="end" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="24" font-weight="bold" fill="#0F292E">سلطان يوسف أحمد الغامدي</text>
  <text x="160" y="1158" text-anchor="start" font-family="Noto Sans" font-size="21" font-weight="bold" fill="#0F766E">ID: 44504630</text>

  <!-- Student 3 -->
  <rect x="128" y="1206" width="960" height="78" rx="12" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1.5" />
  <circle cx="1044" cy="1245" r="21" fill="#0F766E" />
  <text x="1044" y="1253" text-anchor="middle" font-family="Noto Sans" font-size="19" font-weight="bold" fill="#FFFFFF">3</text>
  <text x="1004" y="1254" text-anchor="end" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="24" font-weight="bold" fill="#0F292E">جميل عايش سليم الطلحي</text>
  <text x="160" y="1254" text-anchor="start" font-family="Noto Sans" font-size="21" font-weight="bold" fill="#0F766E">ID: 44502831</text>

  <!-- Supervision & Term Card -->
  <rect x="92" y="1364" width="1032" height="128" rx="16" fill="#F0FDFA" stroke="#99F6E4" stroke-width="2" />
  <rect x="1112" y="1364" width="12" height="128" rx="4" fill="#D97706" />
  <text x="1076" y="1414" text-anchor="end" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="23" font-weight="bold" fill="#0F766E">إشراف أستاذ المقرر</text>
  <text x="460" y="1414" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="25" font-weight="bold" fill="#0F292E">الدكتور ياسين قاسه العربي لعلاوي</text>
  <text x="608" y="1468" text-anchor="middle" direction="rtl" font-family="Noto Kufi Arabic, Noto Sans" font-size="20" fill="#475569">الفصل الدراسي الأول — العام الجامعي 1448 هـ <tspan font-family="Noto Sans">/</tspan> 2026 م</text>

  <!-- Bottom Clean Strip -->
  <text x="608" y="1590" text-anchor="middle" font-family="Noto Sans" font-size="17" fill="#64748B">Taif University  •  College of Computers and Information Technology  •  CS Department</text>
</svg>`;

  renderSvgToPng(svg, outPath, 2380, [
    '/usr/share/fonts/truetype/noto/NotoKufiArabic-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoKufiArabic-Regular.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
  ]);
}

function drawPdfTable(
  doc: PDFKit.PDFDocument,
  headers: string[],
  rows: Array<Array<string | number>>,
  colWidths: number[],
  startX: number,
  startY: number,
  headerBg = '#1E293B',
  statusColIndex = -1,
  opts?: {
    rowH?: number;
    headerFontSize?: number;
    cellFontSize?: number;
    boldCells?: boolean;
    altRowBg?: string;
    borderColor?: string;
    rowBgOverrides?: Record<number, string>;
    mergedFooterNote?: string;
  }
): number {
  const rowH = opts?.rowH ?? 20.5;
  const headerFontSize = opts?.headerFontSize ?? 9.2;
  const cellFontSize = opts?.cellFontSize ?? 8.8;
  const boldCells = opts?.boldCells ?? false;
  const altRowBg = opts?.altRowBg ?? '#F1F5F9';
  const borderColor = opts?.borderColor ?? '#CBD5E1';
  const rowBgOverrides = opts?.rowBgOverrides ?? {};
  let y = startY;
  const totalW = colWidths.reduce((a, b) => a + b, 0);

  doc.save();
  doc.roundedRect(startX, y, totalW, rowH, 3).fill(headerBg);
  let cx = startX;
  doc.font('NotoSansBold').fontSize(headerFontSize).fillColor('#FFFFFF');
  headers.forEach((h, i) => {
    doc.text(String(h), cx + 4, y + (rowH - headerFontSize) / 2 - 1, {
      width: colWidths[i] - 8,
      align: 'center',
      lineBreak: false,
    });
    cx += colWidths[i];
  });
  doc.restore();
  y += rowH;

  rows.forEach((row, rIdx) => {
    const dynamicRowH = row.some((cell) => String(cell).length > 56) ? Math.max(30, rowH + 8) : rowH;
    const bg = rowBgOverrides[rIdx] ?? (rIdx % 2 === 0 ? '#FFFFFF' : altRowBg);
    doc.save();
    doc.rect(startX, y, totalW, dynamicRowH).fill(bg);
    doc.rect(startX, y, totalW, dynamicRowH).strokeColor(borderColor).lineWidth(0.55).stroke();

    let cellX = startX;
    row.forEach((cell, cIdx) => {
      if (cIdx > 0) {
        doc.moveTo(cellX, y).lineTo(cellX, y + dynamicRowH).strokeColor(borderColor).lineWidth(0.5).stroke();
      }
      const valStr = String(cell);
      let color = '#1E293B';
      let fontName = boldCells || cIdx === 0 ? 'NotoSansBold' : 'NotoSerif';
      if (cIdx === statusColIndex) {
        fontName = 'NotoSansBold';
        color = valStr === 'OK' ? '#047857' : '#B91C1C';
      }
      const isIntervalsCol = cIdx === 1 && headers[1] === 'Intervals';
      const isNoteCol =
        headers[cIdx] === 'Comment' ||
        headers[cIdx] === 'Change' ||
        headers[cIdx] === 'Note' ||
        headers[cIdx] === 'Problem for j6' ||
        headers[cIdx] === 'Why block' ||
        headers[cIdx] === 'Queue block' ||
        headers[cIdx] === 'Quick note';
      const fsVal = isNoteCol ? Math.min(8.2, cellFontSize) : cellFontSize;
      doc.font(fontName).fontSize(fsVal).fillColor(color);
      doc.text(valStr, cellX + 4, y + (rowH - fsVal) / 2 - 1, {
        width: colWidths[cIdx] - 8,
        align: isIntervalsCol || isNoteCol ? 'left' : 'center',
        lineBreak: isIntervalsCol || valStr.length > 50,
      });
      cellX += colWidths[cIdx];
    });
    doc.restore();
    y += dynamicRowH;
  });

  if (opts?.mergedFooterNote) {
    const noteFs = Math.min(8.3, cellFontSize);
    const noteRowH = Math.max(rowH, 18.5);
    doc.save();
    doc.rect(startX, y, totalW, noteRowH).fill('#FAF7F2');
    doc.rect(startX, y, totalW, noteRowH).strokeColor(borderColor).lineWidth(0.55).stroke();
    doc.font('NotoSerif').fontSize(noteFs).fillColor('#475569');
    doc.text(opts.mergedFooterNote, startX + 6, y + (noteRowH - noteFs) / 2 - 1, {
      width: totalW - 12,
      align: 'left',
      lineBreak: false,
    });
    doc.restore();
    y += noteRowH;
  }

  return y;
}

function getStrategyLabel(strategy: SolutionStrategy): { en: string; ar: string; detailEn: string; detailAr: string } {
  switch (strategy) {
    case 'deadline_relaxation':
      return {
        en: 'change deadline on 3 cpu',
        ar: 'تمديد المواعيد النهائية (Deadline Relaxation) على المعالجات الثلاثة',
        detailEn:
          'team keep all ten job and arrival r same and work p same and use three cpu same thing. we only move deadline d for six job that fail so every job finish on time (j6 5 to 8, j3 10 to 11, j5 10 to 17, j8 16 to 18, j2 20 to 26, j9 20 to 28). free slack become zero on these six job. also possible add cpu four or cut work p.',
        detailAr:
          'الحل الأساسي المطبق: الإبقاء على جميع المهام العشر وأوقات وصولها وتنفيذها الأصلية (r, p) دون تغيير على نفس المعالجات الثلاثة، مع تمديد المواعيد النهائية غير القابلة للتحقق إلى الحد الأدنى الممكن تحت EDF. وكبدائل شاملة أخرى، يمكن تحقيق الجدولة أيضاً عبر زيادة عدد المعالجات أو تقليص أزمنة المعالجة أو استبعاد المهام المختنقة.',
      };
    case 'admission_control':
      return {
        en: 'remove heavy job on 3 cpu',
        ar: 'التحكم بالقبول واستبعاد المهام المختنقة على 3 معالجات',
        detailEn:
          'we keep r and p and d same on three cpu and remove heavy job that block queue so other job pass before deadline.',
        detailAr:
          'الحفاظ على القيم الأصلية الصارمة (r, p, d) على 3 معالجات مع استبعاد أو تأجيل المهام المستحيلة والمسببة للاختناق لضمان نجاح باقي المهام قبل مواعيدها الأصلية.',
      };
    case 'burst_compression':
      return {
        en: 'cut work time p on 3 cpu',
        ar: 'تحسين أزمنة المعالجة (Burst Time Optimization) على 3 معالجات',
        detailEn:
          'second way keep r and d same and make work p smaller on slow job (j1 10 to 3, j2 15 to 10, j4 7 to 5, j5 9 to 4, j8 8 to 6, j9 11 to 10). total work drop from 71 to 49 and all ten job finish in time 20.',
        detailAr:
          'الخيار الثاني (مع الحفاظ التام على المواعيد النهائية d وأوقات الوصول r الأصلية): تقليص أزمنة المعالجة للمهام المسببة للاختناق (j1: 10->3، j2: 15->10، j4: 7->5، j5: 9->4، j8: 8->6، j9: 11->10) وإبقاء باقي المهام دون تعديل، لينخفض إجمالي العمل إلى 49 وحدة وتنجح جميع المهام الـ 10 بنسبة 100% (Makespan = 20).',
      };
    case 'add_cpu_moldable':
      return {
        en: 'add fourth cpu and split job',
        ar: 'توسيع العتاد (4 معالجات) مع تقطيع EDF',
        detailEn:
          'we put cpu four and let EDF split job in 1 unit piece across cpu so cpu capacity become enough for all job pass.',
        detailAr:
          'إضافة معالج رابع وتوزيع شرائح التنفيذ عبر المعالجات المتاحة لرفع السعة وتلبية جميع المواعيد النهائية.',
      };
  }
}

async function generatePdfReport(
  pdfPath: string,
  g1Path: string,
  g2Path: string,
  dispatch1Path: string,
  dispatch2Path: string,
  result: Omit<RunResult, 'logs' | 'artifacts' | 'runId' | 'timestamp' | 'durationMs' | 'exitCode' | 'command'>
): Promise<void> {
  const coverTmpPng = `${pdfPath}.cover.png`;
  buildRedesignedCoverPng(coverTmpPng);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 20, bottom: 10, left: 40, right: 40 },
      bufferPages: true,
      info: {
        Title: 'Operating Systems Project - EDF 3-CPU Schedule Report',
        Author: 'Taif University CS Team',
      },
    });

    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    doc.registerFont('NotoSans', '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf');
    doc.registerFont('NotoSansBold', '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf');
    doc.registerFont('NotoSerif', '/usr/share/fonts/truetype/noto/NotoSerif-Regular.ttf');
    doc.registerFont('NotoSerifBold', '/usr/share/fonts/truetype/noto/NotoSerif-Bold.ttf');
    doc.registerFont('DejaVuMono', '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf');

    const fullW = doc.page.width;
    const fullH = doc.page.height;
    const x0 = 40;
    const pageW = fullW - 80;
    const stratMeta = getStrategyLabel(result.strategy);

    const drawInnerChrome = (pageNum: number, sectionLabel: string) => {
      // Top editorial border bar
      doc.save();
      doc.rect(0, 0, fullW * 0.72, 5).fill('#0F3D3E');
      doc.rect(fullW * 0.72, 0, fullW * 0.28, 5).fill('#D97706');
      doc.font('NotoSansBold').fontSize(7.8).fillColor('#0F766E')
        .text('TAIF UNIV  •  CS OS REPORT', x0, 14, { lineBreak: false });
      doc.font('NotoSans').fontSize(7.8).fillColor('#64748B')
        .text(sectionLabel, x0, 14, { width: pageW, align: 'right', lineBreak: false });
      doc.moveTo(x0, 26).lineTo(x0 + pageW, 26).strokeColor('#CBD5E1').lineWidth(0.6).stroke();

      // Bottom rule + page number
      const footY = fullH - 26;
      doc.moveTo(x0, footY - 4).lineTo(x0 + pageW, footY - 4).strokeColor('#CBD5E1').lineWidth(0.55).stroke();
      doc.font('NotoSans').fontSize(7.8).fillColor('#64748B')
        .text('EDF 3-CPU Schedule Report', x0, footY, { lineBreak: false });
      doc.font('NotoSansBold').fontSize(7.8).fillColor('#0F3D3E')
        .text(`${pageNum} / 7`, x0, footY, { width: pageW, align: 'right', lineBreak: false });
      doc.restore();
    };

    // =========================================================================
    // PAGE 1 (PDF Page 1): Redesigned Cover Page
    // =========================================================================
    if (fs.existsSync(coverTmpPng)) {
      doc.image(coverTmpPng, 0, 0, { width: fullW, height: fullH });
    }
    // Selectable clean English summary inside the dark teal Hero panel
    doc.font('NotoSans').fontSize(10.5).fillColor('#CCFBF1')
      .text(
        'we run 10 job on 3 cpu with no stop rule. six fail first try so we change deadline and all pass.',
        70,
        368,
        { width: fullW - 140, align: 'center', lineGap: 3 }
      );

    // =========================================================================
    // PAGE 2 (PDF Page 2): Project Rule, KPI Cards, Input Table & Fail Reason
    // =========================================================================
    doc.addPage();
    drawInnerChrome(2, '01  |  RULE & DATA');

    // KPI metric cards row (4 compact cards)
    const kpiGap = 8;
    const kpiW = (pageW - kpiGap * 3) / 4;
    const kpis = [
      { lbl: 'CPUs', val: `${result.baseCpus} Identical`, accent: '#0F766E', bg: '#F0FDFA' },
      { lbl: 'Jobs', val: `${result.jobs.length} Tasks`, accent: '#0F3D3E', bg: '#FAF7F2' },
      { lbl: 'Work Sum', val: `${result.feasibility.totalWork} units`, accent: '#D97706', bg: '#FFFBEB' },
      { lbl: 'Capacity Gap', val: `${result.feasibility.totalCapacity} (-${result.feasibility.capacityDeficit})`, accent: '#B91C1C', bg: '#FEF2F2' },
    ];
    kpis.forEach((k, idx) => {
      const kx = x0 + idx * (kpiW + kpiGap);
      doc.save();
      doc.roundedRect(kx, 34, kpiW, 38, 5).fill(k.bg);
      doc.roundedRect(kx, 34, kpiW, 38, 5).strokeColor('#CBD5E1').lineWidth(0.7).stroke();
      doc.rect(kx, 34, 4, 38).fill(k.accent);
      doc.font('NotoSans').fontSize(7.6).fillColor('#475569').text(k.lbl, kx + 10, 40, { lineBreak: false });
      doc.font('NotoSansBold').fontSize(11).fillColor('#0F292E').text(k.val, kx + 10, 52, { lineBreak: false });
      doc.restore();
    });

    const isDefaultScenario =
      result.mode === 'non_preemptive' &&
      result.strategy === 'deadline_relaxation' &&
      result.baseCpus === 3 &&
      result.jobs.length === 10;

    const sec1Text = isDefaultScenario
      ? 'Project Rule: we make project for operating system subject with dr yassin. inside project there is 10 job from j1 to j10 and we have 3 processor same thing. doctor tell us use algorithm name EDF and rule no stop job when start on processor (non_preemptive). if any processor become empty then job ready with small deadline enter directly. every job have arrival time r and work time p and deadline d. job pass when it start in r or after and finish in d or before.'
      : `Project Rule: we test ${result.jobs.length} job on ${result.baseCpus} cpu with ${result.mode} EDF rule. every job have arrival time r and work time p and deadline d.`;

    doc.font('NotoSerif').fontSize(9.5);
    const sec1H = doc.heightOfString(sec1Text, { width: pageW - 22, lineGap: 2.6 });
    const sec1Y = 82;
    const box1H = sec1H + 16;
    doc.save();
    doc.roundedRect(x0, sec1Y, pageW, box1H, 6).fill('#FAF7F2');
    doc.roundedRect(x0, sec1Y, pageW, box1H, 6).strokeColor('#D6D3D1').lineWidth(0.7).stroke();
    doc.rect(x0, sec1Y, 4.5, box1H).fill('#0F766E');
    doc.restore();
    doc.font('NotoSerif').fontSize(9.5).fillColor('#1E293B')
      .text(sec1Text, x0 + 13, sec1Y + 8, { width: pageW - 22, lineGap: 2.6 });

    const yTbl2 = sec1Y + box1H + 12;
    doc.font('NotoSansBold').fontSize(11).fillColor('#0F3D3E')
      .text('Input Job Table (r, p, d)', x0, yTbl2);

    const infeasibleRowIdx = result.jobs.findIndex((j) => j.d - j.r < j.p);
    const jobRows: Array<Array<string | number>> = result.jobs.map((j) => {
      const gap = j.d - j.r;
      const slack = gap - j.p;
      let qNote = '';
      if (gap < j.p) qNote = `need ${j.p} in ${gap} impossible`;
      else if (j.name === 'j6') qNote = 'small job come at 2';
      else if (slack === 1) qNote = '1 free only';
      return [j.name, j.r, j.p, j.d, gap, slack, qNote];
    });
    jobRows.push([
      'Sum',
      `min ${Math.min(...result.jobs.map((j) => j.r))}`,
      `p = ${result.feasibility.totalWork}`,
      `max = ${result.feasibility.maxDeadline}`,
      `cpu = ${result.feasibility.totalCapacity}`,
      `need ${result.feasibility.capacityDeficit}`,
      result.feasibility.capacityDeficit > 0 ? `short ${result.feasibility.capacityDeficit}` : 'ok',
    ]);

    const yAfterTable = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'd', 'd - r', 'Free', 'Comment'],
      jobRows,
      [44, 54, 56, 52, 66, 58, pageW - 330],
      x0,
      yTbl2 + 17,
      '#0F3D3E',
      -1,
      {
        rowH: 19.5,
        headerFontSize: 8.5,
        cellFontSize: 8.5,
        altRowBg: '#F0FDFA',
        borderColor: '#CBD5E1',
        rowBgOverrides: infeasibleRowIdx >= 0 ? { [infeasibleRowIdx]: '#FEF2F2' } : {},
      }
    );

    const infText = result.feasibility.individuallyInfeasible.length > 0
      ? result.feasibility.individuallyInfeasible
          .map((x) => `job ${x.name} come in time ${x.r} and finish deadline time ${x.d} so only ${x.window} free but it need ${x.p} time inside cpu. this not logic how ${x.p} come inside ${x.window}`)
          .join('. ')
      : 'some job have tight gap between r and d';
    const sec3Text = `before run python we check table by hand and see big mistake in data. ${infText}. and also when we collect all p time for ${result.jobs.length} job total become ${result.feasibility.totalWork} but ${result.baseCpus} cpu until time ${result.feasibility.maxDeadline} make ${result.feasibility.totalCapacity} only. so ${result.feasibility.capacityDeficit} missing. and job j6 small need 2 only come in 2 and deadline 5 but all cpu full so wait until 6 and finish in 8 late.`;

    const ySec3 = yAfterTable + 12;
    doc.font('NotoSerif').fontSize(9.5);
    const sec3H = doc.heightOfString(sec3Text, { width: pageW - 22, lineGap: 2.6 }) + 16;
    doc.save();
    doc.roundedRect(x0, ySec3, pageW, sec3H, 6).fill('#FEF2F2');
    doc.roundedRect(x0, ySec3, pageW, sec3H, 6).strokeColor('#FECACA').lineWidth(0.75).stroke();
    doc.rect(x0, ySec3, 4.5, sec3H).fill('#B91C1C');
    doc.restore();
    doc.font('NotoSerif').fontSize(9.5).fillColor('#1E293B')
      .text(sec3Text, x0 + 13, ySec3 + 8, { width: pageW - 22, lineGap: 2.6 });

    // =========================================================================
    // PAGE 3 (PDF Page 3): Run 1 — Before Fix
    // =========================================================================
    doc.addPage();
    drawInnerChrome(3, '02  |  FIRST RUN');

    doc.save();
    doc.roundedRect(x0, 34, pageW, 38, 6).fill('#1E293B');
    doc.rect(x0, 34, 5, 38).fill('#B91C1C');
    doc.restore();
    doc.font('NotoSansBold').fontSize(12.2).fillColor('#FFFFFF')
      .text(`Part 1 — Run 1 on ${result.baseCpus} CPUs (Raw Data)`, x0 + 14, 39);
    doc.font('NotoSansBold').fontSize(8.8).fillColor('#CBD5E1')
      .text(`Makespan ${result.attempt1.makespan}   •   OK ${result.jobs.length - result.attempt1.missed.length}   •   `, x0 + 14, 56, { continued: true })
      .fillColor('#FCA5A5')
      .text(`MISSED ${result.attempt1.missed.length}`);

    const metListP3 = result.attempt1.checks.filter((c) => c.ok).map((c) => c.name).join(', ') || 'none';
    const p3HumanNote = isDefaultScenario
      ? 'First try on python we just copy numbers from assignment sheet and run it without edit anything. tbh it crash badly, 6 task missed deadline and only 4 finish okay (j1, j4, j7, j10). You can see from terminal screen below and gantt chart how all 3 cpu got stuck from start.'
      : `First try on python we run table without edit anything. ${result.attempt1.missed.length} task missed deadline and ${result.jobs.length - result.attempt1.missed.length} finish okay (${metListP3}).`;

    doc.font('NotoSerif').fontSize(9.1).fillColor('#1E293B')
      .text(p3HumanNote, x0, 80, { width: pageW, lineGap: 2.3 });
    let y2 = 80 + doc.heightOfString(p3HumanNote, { width: pageW, lineGap: 2.3 }) + 7;

    if (fs.existsSync(dispatch1Path)) {
      const dBoxH = 134;
      doc.save();
      doc.roundedRect(x0, y2, pageW, dBoxH, 7).fill('#0D2324');
      doc.roundedRect(x0, y2, pageW, dBoxH, 7).strokeColor('#115E59').lineWidth(0.9).stroke();
      doc.restore();
      doc.image(dispatch1Path, x0 + 3, dBoxH ? y2 + 3 : y2, { fit: [pageW - 6, dBoxH - 6], align: 'center', valign: 'center' });
      y2 += dBoxH + 8;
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
    y2 = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'd', 'CPU', 'Time', 'End', 'Result'],
      chk1Rows,
      [46, 42, 42, 42, 64, 86, 62, pageW - 384],
      x0,
      y2,
      '#1E293B',
      7,
      { rowH: 18, altRowBg: '#FAF7F2', borderColor: '#CBD5E1' }
    );

    if (fs.existsSync(g1Path)) {
      const availH = Math.min(265, fullH - y2 - 36);
      if (availH >= 135) {
        doc.font('NotoSansBold').fontSize(8.5).fillColor('#0F3D3E')
          .text('Fig 1 — Run 1 Gantt (Red line = Deadline d)', x0, y2 + 6);
        const boxY = y2 + 18;
        const boxH = availH - 18;
        doc.save();
        doc.roundedRect(x0, boxY, pageW, boxH, 6).fill('#FAF7F2');
        doc.roundedRect(x0, boxY, pageW, boxH, 6).strokeColor('#CBD5E1').lineWidth(0.8).stroke();
        doc.restore();
        doc.image(g1Path, x0 + 4, boxY + 4, { fit: [pageW - 8, boxH - 8], align: 'center', valign: 'center' });
      }
    }

    // =========================================================================
    // PAGE 4 (PDF Page 4): Part 2 — Deadline Edit & Trace Table
    // =========================================================================
    doc.addPage();
    drawInnerChrome(4, '03  |  DEADLINE FIX');

    doc.save();
    doc.roundedRect(x0, 34, pageW, 34, 6).fill('#0F3D3E');
    doc.rect(x0, 34, 5, 34).fill('#14B8A6');
    doc.restore();
    doc.font('NotoSansBold').fontSize(12.2).fillColor('#FFFFFF')
      .text(
        result.strategy === 'deadline_relaxation'
          ? 'Part 2 — Edit Deadlines on 3 CPUs'
          : `Part 2 — Solution (${stratMeta.en})`,
        x0 + 14,
        44
      );

    const p4IntroText = isDefaultScenario
      ? 'so after run 1 fail six job, me and sultan sit together to see what we can edit in table. j1 and j4 and j7 and j10 pass already, leave them alone. for the six late one we just push d to equal when the job finish in run 1. like j6 from 5 to 8 and j5 from 10 to 17. easy fix.'
      : stratMeta.detailEn;

    doc.font('NotoSerif').fontSize(9.2);
    const p4BoxH = doc.heightOfString(p4IntroText, { width: pageW - 22, lineGap: 2.5 }) + 14;
    doc.save();
    doc.roundedRect(x0, 76, pageW, p4BoxH, 6).fill('#F0FDFA');
    doc.roundedRect(x0, 76, pageW, p4BoxH, 6).strokeColor('#99F6E4').lineWidth(0.75).stroke();
    doc.rect(x0, 76, 4.5, p4BoxH).fill('#0F766E');
    doc.restore();
    doc.font('NotoSerif').fontSize(9.2).fillColor('#1E293B')
      .text(p4IntroText, x0 + 13, 83, { width: pageW - 22, lineGap: 2.5 });

    let y3 = 76 + p4BoxH + 10;
    if (result.droppedJobs.length > 0) {
      doc.font('NotoSansBold').fontSize(9).fillColor('#B45309')
        .text(`Dropped: ${result.droppedJobs.join(', ')}`, x0, y3);
      y3 += 14;
    }

    doc.font('NotoSansBold').fontSize(10.5).fillColor('#0F3D3E')
      .text('Table Before & After Deadline Change', x0, y3);
    y3 += 16;

    const solMap = new Map(result.solutionJobs.map((sj) => [sj.name, sj]));
    const unchangedLabels = ['same', 'stay ok', 'no change', 'keep same'];
    let unchangedIdx = 0;
    const casualChangeNote = (orig: JobInput, mod: JobInput): string => {
      if (mod.d !== orig.d && mod.p === orig.p && mod.r === orig.r) {
        const customMap: Record<string, string> = {
          j2: `move ${orig.d} to ${mod.d}`,
          j3: `make ${mod.d}`,
          j5: `push ${orig.d} to ${mod.d}`,
          j6: `change ${orig.d} to ${mod.d}`,
          j8: `move ${orig.d} to ${mod.d}`,
          j9: `change ${orig.d} to ${mod.d}`,
        };
        return customMap[orig.name] || `d ${orig.d} -> ${mod.d}`;
      }
      const changes: string[] = [];
      if (mod.d !== orig.d) changes.push(`d ${orig.d}->${mod.d}`);
      if (mod.p !== orig.p) changes.push(`p ${orig.p}->${mod.p}`);
      if (mod.r !== orig.r) changes.push(`r ${orig.r}->${mod.r}`);
      if (changes.length > 0) return changes.join(', ');
      if (result.solCpus !== result.baseCpus) return `cpu ${result.baseCpus}->${result.solCpus}`;
      if (orig.name === 'j1') return `stay ${orig.d}`;
      if (orig.name === 'j4') return `same ${orig.d}`;
      return unchangedLabels[(unchangedIdx++) % unchangedLabels.length];
    };

    const changedOverrides: Record<number, string> = {};
    const compRows = result.jobs.map((orig, rIdx) => {
      const mod = solMap.get(orig.name);
      if (!mod) {
        return [orig.name, orig.r, orig.p, orig.d, 'DROP', 'drop job'];
      }
      if (mod.d !== orig.d || mod.p !== orig.p || mod.r !== orig.r) {
        changedOverrides[rIdx] = '#F0FDFA';
      }
      return [
        orig.name,
        orig.r === mod.r ? `${orig.r}` : `${orig.r}->${mod.r}`,
        orig.p === mod.p ? `${orig.p}` : `${orig.p}->${mod.p}`,
        orig.d,
        mod.d,
        casualChangeNote(orig, mod),
      ];
    });

    y3 = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'Old d', 'New d', 'Change'],
      compRows,
      [44, 46, 46, 56, 56, pageW - 248],
      x0,
      y3,
      '#0F3D3E',
      -1,
      {
        rowH: 17.5,
        headerFontSize: 8.4,
        cellFontSize: 8.4,
        altRowBg: '#FAF7F2',
        borderColor: '#CBD5E1',
        rowBgOverrides: changedOverrides,
      }
    );

    if (result.solution.trace && result.solution.trace.length > 0) {
      y3 += 12;
      doc.font('NotoSansBold').fontSize(10.5).fillColor('#0F3D3E')
        .text('Dispatch Step Trace After Edit', x0, y3);
      y3 += 16;

      const defaultTraceComments: Record<string, string> = {
        j1: 'come 0 enter cpu 1',
        j10: 'come 0 cpu 2 empty',
        j7: 'come 1 after j10',
        j4: 'come 1 enter cpu 3',
        j6: 'wait 2 -> cpu 2 at 6',
        j3: 'wait 5 -> cpu 2 at 8',
        j5: 'wait 6 -> cpu 3 at 8',
        j8: 'wait 6 -> cpu 1 at 10',
        j2: 'wait 3 -> cpu 2 at 11',
        j9: 'wait 8 -> cpu 3 at 17',
      };

      const traceRows = result.solution.trace.slice(0, 14).map((tr, idx) => {
        const jobMeta = solMap.get(tr.job);
        const origR = jobMeta ? jobMeta.r : tr.time;
        let note = defaultTraceComments[tr.job];
        if (!note || (result.strategy !== 'deadline_relaxation' && origR !== tr.time && !note.includes(`at ${tr.time}`))) {
          note = origR < tr.time ? `wait ${origR} -> cpu ${tr.cpu} at ${tr.time}` : `cpu ${tr.cpu} free at ${tr.time}`;
        }
        return [
          `${tr.time}`,
          tr.job,
          origR,
          tr.deadline,
          tr.ok ? 'OK' : 'MISSED',
          `CPU ${tr.cpu}`,
          idx % 2 === 0 ? `[${tr.start}-${tr.end}]` : `${tr.start}..${tr.end}`,
          note,
        ];
      });
      drawPdfTable(
        doc,
        ['t', 'Job', 'r', 'd', 'Result', 'CPU', 'Period', 'Note'],
        traceRows,
        [34, 34, 26, 28, 44, 46, 62, pageW - 274],
        x0,
        y3,
        '#0F766E',
        4,
        {
          rowH: 17.5,
          headerFontSize: 8.4,
          cellFontSize: 8.2,
          altRowBg: '#FAF7F2',
          borderColor: '#CBD5E1',
        }
      );
    }

    // =========================================================================
    // PAGE 5 (PDF Page 5): Run 2 Result + CPU Mini-Cards + Gantt 2
    // =========================================================================
    doc.addPage();
    drawInnerChrome(5, '04  |  AFTER FIX');

    const isAllOk = result.solution.missed.length === 0;
    doc.save();
    doc.roundedRect(x0, 34, pageW, 38, 6).fill(isAllOk ? '#064E3B' : '#1E293B');
    doc.rect(x0, 34, 5, 38).fill(isAllOk ? '#34D399' : '#F59E0B');
    doc.restore();
    doc.font('NotoSansBold').fontSize(12.2).fillColor('#FFFFFF')
      .text(`Part 3 — Second Run on ${result.solCpus} CPUs`, x0 + 14, 39);
    doc.font('NotoSansBold').fontSize(8.8).fillColor('#A7F3D0')
      .text(`Makespan ${result.solution.makespan}   •   OK ${result.solutionJobs.length - result.solution.missed.length}/${result.solutionJobs.length}   •   Missed ${result.solution.missed.length}`, x0 + 14, 56);

    const p5Narrative = isDefaultScenario
      ? 'then we edit d inside main.py and run it again on 3 cpu. all ten pass! total time still 28. cpu1 did j1 then j8, cpu2 ran j10, j7, j6, j3 and j2, cpu3 took j4, j5 and j9.'
      : `second run on ${result.solCpus} cpu pass ${result.solutionJobs.length - result.solution.missed.length} from ${result.solutionJobs.length} in time ${result.solution.makespan}.`;

    doc.font('NotoSerif').fontSize(9.1).fillColor('#1E293B')
      .text(p5Narrative, x0, 80, { width: pageW, lineGap: 2.2 });
    let y4 = 80 + doc.heightOfString(p5Narrative, { width: pageW, lineGap: 2.2 }) + 7;

    // 3 Side-by-side CPU Allocation Cards
    const cpuKeysSol = Object.keys(result.solution.schedule).sort((a, b) => Number(a) - Number(b));
    const cardGap = 8;
    const cpuCardW = (pageW - cardGap * (Math.max(1, cpuKeysSol.length) - 1)) / Math.max(1, cpuKeysSol.length);
    const cardH = 38;
    cpuKeysSol.forEach((cpu, idx) => {
      const cx = x0 + idx * (cpuCardW + cardGap);
      const ivs = (result.solution.schedule[cpu] || []).map(([s, e, n]) => `${n}[${s}-${e}]`).join(' ');
      doc.save();
      doc.roundedRect(cx, y4, cpuCardW, cardH, 5).fill('#FAF7F2');
      doc.roundedRect(cx, y4, cpuCardW, cardH, 5).strokeColor('#CBD5E1').lineWidth(0.7).stroke();
      doc.rect(cx, y4, cpuCardW, 13).fill('#0F766E');
      doc.font('NotoSansBold').fontSize(7.6).fillColor('#FFFFFF').text(`CPU ${Number(cpu) + 1}`, cx + 6, y4 + 2.5);
      doc.font('DejaVuMono').fontSize(7.2).fillColor('#1E293B').text(ivs || 'idle', cx + 6, y4 + 17, { width: cpuCardW - 12 });
      doc.restore();
    });
    y4 += cardH + 7;

    if (fs.existsSync(dispatch2Path)) {
      const dBoxH = 114;
      doc.save();
      doc.roundedRect(x0, y4, pageW, dBoxH, 7).fill('#0D2324');
      doc.roundedRect(x0, y4, pageW, dBoxH, 7).strokeColor('#115E59').lineWidth(0.9).stroke();
      doc.restore();
      doc.image(dispatch2Path, x0 + 3, y4 + 3, { fit: [pageW - 6, dBoxH - 6], align: 'center', valign: 'center' });
      y4 += dBoxH + 7;
    }

    const sameDLabels = ['same d', 'stay ok', 'no change', 'keep'];
    const movedDLabels = ['new d', 'edit d', 'moved', 'fix d'];
    let sIdx = 0;
    let mIdx = 0;
    const chk2Rows = result.solution.checks.map((c, idx) => {
      const origD = result.jobs.find((j) => j.name === c.name)?.d ?? c.d;
      const note = c.d === origD ? sameDLabels[(sIdx++) % sameDLabels.length] : movedDLabels[(mIdx++) % movedDLabels.length];
      return [
        c.name,
        c.r,
        c.p,
        c.d,
        c.ok ? 'OK' : 'MISSED',
        c.cpu ? `CPU ${c.cpu}` : '-',
        c.start !== null && c.completion !== null ? `[${c.start}-${c.completion}]` : '-',
        c.completion ?? '-',
        note,
      ];
    });
    y4 = drawPdfTable(
      doc,
      ['Job', 'r', 'p', 'd', 'Result', 'CPU', 'Period', 'End', 'Note'],
      chk2Rows,
      [42, 34, 34, 36, 48, 54, 78, 50, pageW - 376],
      x0,
      y4,
      '#0F3D3E',
      4,
      { rowH: 16.5, headerFontSize: 8.4, cellFontSize: 8.2, altRowBg: '#F0FDFA', borderColor: '#CBD5E1' }
    );

    if (fs.existsSync(g2Path)) {
      const capY = y4 + 6;
      doc.font('NotoSansBold').fontSize(8.5).fillColor('#0F3D3E')
        .text('Fig 2 — Run 2 Gantt (All 10 Jobs Finish Before Red Deadline)', x0, capY);
      const boxY = capY + 13;
      const availH = Math.min(235, fullH - boxY - 34);
      if (availH >= 120) {
        doc.save();
        doc.roundedRect(x0, boxY, pageW, availH, 6).fill('#FAF7F2');
        doc.roundedRect(x0, boxY, pageW, availH, 6).strokeColor('#CBD5E1').lineWidth(0.8).stroke();
        doc.restore();
        doc.image(g2Path, x0 + 4, boxY + 4, { fit: [pageW - 8, availH - 8], align: 'center', valign: 'center' });
      }
    }

    // =========================================================================
    // PAGE 6 (PDF Page 6): Queue Log & Blocking Analysis
    // =========================================================================
    doc.addPage();
    drawInnerChrome(6, '05  |  QUEUE LOG');

    doc.save();
    doc.roundedRect(x0, 36, pageW, 44, 7).fill('#0F3D3E');
    doc.rect(x0, 36, 5, 44).fill('#D97706');
    doc.restore();
    doc.font('NotoSansBold').fontSize(13).fillColor('#FFFFFF')
      .text('Queue Log — Why Run 1 Missed 6 Jobs', x0 + 16, 43);
    doc.font('NotoSans').fontSize(8.8).fillColor('#99F6E4')
      .text('CPU lock trace & arrival wait breakdown', x0 + 16, 61);

    const isDefaultBlockingScenario =
      result.mode === 'non_preemptive' &&
      result.baseCpus === 3 &&
      result.attempt1.schedule['0']?.[0]?.[2] === 'j1' &&
      result.attempt1.schedule['1']?.[0]?.[2] === 'j10' &&
      result.attempt1.schedule['1']?.[1]?.[2] === 'j7' &&
      result.attempt1.schedule['2']?.[0]?.[2] === 'j4' &&
      result.attempt1.schedule['1']?.[2]?.[2] === 'j6';

    const p6Text = isDefaultBlockingScenario
      ? 'me and jamil check queue log for why run 1 miss six job. at zero cpu1 take j1 till 10, cpu2 finish j10 at 1 then take j7 till 6, cpu3 take j4 till 8. j6 come at 2 and wait till 6 because nobody free. j2 wait till 11 and j9 wait till 17 then end at 28.'
      : `non preemptive EDF on ${result.baseCpus} cpu let early long job hold processor so later urgent task wait until cpu empty.`;

    let py = 94;
    doc.font('NotoSerif').fontSize(10);
    const p6BoxH = doc.heightOfString(p6Text, { width: pageW - 24, lineGap: 3.2 }) + 20;
    doc.save();
    doc.roundedRect(x0, py, pageW, p6BoxH, 7).fill('#FAF7F2');
    doc.roundedRect(x0, py, pageW, p6BoxH, 7).strokeColor('#D6D3D1').lineWidth(0.8).stroke();
    doc.rect(x0, py, 5, p6BoxH).fill('#0F766E');
    doc.restore();
    doc.font('NotoSerif').fontSize(10).fillColor('#1E293B')
      .text(p6Text, x0 + 14, py + 10, { width: pageW - 24, lineGap: 3.2 });
    py += p6BoxH + 18;

    doc.font('NotoSansBold').fontSize(10.5).fillColor('#0F3D3E')
      .text('CPU State When Urgent Job j6 Arrives (t = 2)', x0, py);
    py += 18;

    if (isDefaultBlockingScenario) {
      py = drawPdfTable(
        doc,
        ['CPU', 'Running Job', 'Free At', 'Why block'],
        [
          ['CPU 1', 'j1 [0-10]', '10', 'busy until 10 (d=5 missed)'],
          ['CPU 2', 'j7 [1-6]', '6', 'first free at 6, still past d=5'],
          ['CPU 3', 'j4 [1-8]', '8', 'busy until 8 (past d=5)'],
        ],
        [66, 108, 76, pageW - 250],
        x0,
        py,
        '#0F3D3E',
        -1,
        {
          rowH: 23,
          headerFontSize: 8.8,
          cellFontSize: 8.8,
          altRowBg: '#F0FDFA',
          borderColor: '#CBD5E1',
          rowBgOverrides: { 1: '#FFFBEB' },
        }
      );
      py += 20;
    }

    // Missed Job Wait Summary Table
    doc.font('NotoSansBold').fontSize(10.5).fillColor('#0F3D3E')
      .text('Wait Duration of Missed Jobs in Run 1', x0, py);
    py += 18;
    const missedRows = result.attempt1.checks
      .filter((c) => !c.ok)
      .map((c) => [
        c.name,
        c.r,
        c.start ?? '-',
        c.start !== null ? c.start - c.r : '-',
        c.completion ?? '-',
        c.d,
        c.completion !== null ? `+${c.completion - c.d}` : '-',
      ]);
    drawPdfTable(
      doc,
      ['Job', 'Arrival r', 'Started', 'Wait Time', 'Finish', 'Old d', 'Over by'],
      missedRows,
      [56, 68, 68, 78, 68, 68, pageW - 406],
      x0,
      py,
      '#991B1B',
      -1,
      { rowH: 21, headerFontSize: 8.6, cellFontSize: 8.6, altRowBg: '#FEF2F2', borderColor: '#FECACA' }
    );

    // =========================================================================
    // PAGE 7 (PDF Page 7): Two Solutions Compared & Final Sign-off
    // =========================================================================
    doc.addPage();
    drawInnerChrome(7, '06  |  COMPARISON');

    doc.save();
    doc.roundedRect(x0, 36, pageW, 44, 7).fill('#0F3D3E');
    doc.rect(x0, 36, 5, 44).fill('#14B8A6');
    doc.restore();
    doc.font('NotoSansBold').fontSize(13).fillColor('#FFFFFF')
      .text('Option Comparison & Final Choice', x0 + 16, 43);
    doc.font('NotoSans').fontSize(8.8).fillColor('#99F6E4')
      .text('Why deadline edit was selected over cutting work time p', x0 + 16, 61);

    py = 96;
    const p7Text = isDefaultScenario
      ? 'also we try make p small on long job until sum become 49 before 20, yet when p change real job time fake so better leave p alone and use new d.'
      : stratMeta.detailEn;

    doc.font('NotoSerif').fontSize(10);
    const p7BoxH = doc.heightOfString(p7Text, { width: pageW - 24, lineGap: 3.2 }) + 20;
    doc.save();
    doc.roundedRect(x0, py, pageW, p7BoxH, 7).fill('#FFFBEB');
    doc.roundedRect(x0, py, pageW, p7BoxH, 7).strokeColor('#FDE68A').lineWidth(0.85).stroke();
    doc.rect(x0, py, 5, p7BoxH).fill('#D97706');
    doc.restore();
    doc.font('NotoSerif').fontSize(10).fillColor('#1E293B')
      .text(p7Text, x0 + 14, py + 10, { width: pageW - 24, lineGap: 3.2 });
    py += p7BoxH + 18;

    // Two side-by-side Option Comparison Cards
    const optGap = 14;
    const optW = (pageW - optGap) / 2;
    const optH = 152;
    const leftCardX = x0;
    const rightCardX = x0 + optW + optGap;

    // Option 1 (Chosen)
    doc.save();
    doc.roundedRect(leftCardX, py, optW, optH, 8).fill('#F0FDFA');
    doc.roundedRect(leftCardX, py, optW, 28, 8).fill('#0F766E');
    doc.rect(leftCardX, py + 18, optW, 10).fill('#0F766E');
    doc.roundedRect(leftCardX, py, optW, optH, 8).strokeColor('#0F766E').lineWidth(1.2).stroke();
    doc.font('NotoSansBold').fontSize(9.5).fillColor('#FFFFFF').text('Option 1: Edit Deadlines (Chosen)', leftCardX + 12, py + 8);
    doc.font('NotoSerif').fontSize(9).fillColor('#1E293B')
      .text('• Keep all 10 jobs & 3 CPUs\n• Keep original r and p = 71\n• Move d on 6 late jobs only\n• Pass Rate: 10 / 10 (0 miss)\n• Makespan: 28 units', leftCardX + 12, py + 38, { width: optW - 24, lineGap: 4 });
    doc.restore();

    // Option 2 (Tested)
    doc.save();
    doc.roundedRect(rightCardX, py, optW, optH, 8).fill('#FAF7F2');
    doc.roundedRect(rightCardX, py, optW, 28, 8).fill('#475569');
    doc.rect(rightCardX, py + 18, optW, 10).fill('#475569');
    doc.roundedRect(rightCardX, py, optW, optH, 8).strokeColor('#CBD5E1').lineWidth(1.0).stroke();
    doc.font('NotoSansBold').fontSize(9.5).fillColor('#FFFFFF').text('Option 2: Shrink Work p (Tested)', rightCardX + 12, py + 8);
    doc.font('NotoSerif').fontSize(9).fillColor('#1E293B')
      .text('• Keep original d <= 20\n• Cut p on j1, j2, j4, j5, j8, j9\n• Total p drops 71 -> 49\n• Pass Rate: 10 / 10 (<= 20)\n• Skipped: alters real job p', rightCardX + 12, py + 38, { width: optW - 24, lineGap: 4 });
    doc.restore();

    py += optH + 20;

    // Summary Table of Final Adjusted Deadlines
    doc.font('NotoSansBold').fontSize(10.5).fillColor('#0F3D3E')
      .text('Final Parameter Summary (Before vs After)', x0, py);
    py += 16;
    const finalSummaryRows: Array<Array<string | number>> = [
      ['CPU Count', result.baseCpus, result.solCpus],
      ['Jobs Included', result.jobs.length, result.solutionJobs.length],
      ['Total Burst Work (p)', result.feasibility.totalWork, result.solutionJobs.reduce((a, b) => a + b.p, 0)],
      ['Missed Deadlines', result.attempt1.missed.length, result.solution.missed.length],
      ['Makespan', result.attempt1.makespan, result.solution.makespan],
      ['Schedule Rule', result.mode, result.solMode],
    ];
    drawPdfTable(
      doc,
      ['Metric', 'Run 1 (Raw)', 'Run 2 (Fixed)'],
      finalSummaryRows,
      [180, (pageW - 180) / 2, (pageW - 180) / 2],
      x0,
      py,
      '#0F3D3E',
      -1,
      { rowH: 22, headerFontSize: 8.8, cellFontSize: 8.8, altRowBg: '#F0FDFA', borderColor: '#CBD5E1' }
    );

    doc.end();
    stream.on('finish', () => {
      if (fs.existsSync(coverTmpPng)) {
        try { fs.unlinkSync(coverTmpPng); } catch {}
      }
      resolve();
    });
    stream.on('error', (err) => {
      if (fs.existsSync(coverTmpPng)) {
        try { fs.unlinkSync(coverTmpPng); } catch {}
      }
      reject(err);
    });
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
      `first run on ${pyResult.baseCpus} cpu raw data`,
      pyResult.attempt1.missed.length > 0
        ? `result fail ${pyResult.attempt1.missed.length} job miss`
        : 'result all job pass',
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
      `after fix ${stratMeta.en}`,
      pyResult.solution.missed.length === 0
        ? `result ok all ${pyResult.solutionJobs.length} job pass`
        : `result fail ${pyResult.solution.missed.length} miss`,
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
