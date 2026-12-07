import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { execFile, spawn } from 'child_process';
import { once } from 'events';
import { promisify } from 'util';
import { MsEdgeTTS, OUTPUT_FORMAT, ProsodyOptions } from 'msedge-tts';
import JSZip from 'jszip';
import * as cheerio from 'cheerio';
import { getDocumentProxy } from 'unpdf';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { GoogleGenAI } from '@google/genai';

const execFileAsync = promisify(execFile);

export interface SlideItem {
  title: string;
  bullets: string[];
  slide_type?: string;
}

export interface VideoJobState {
  job_id: string;
  status: 'queued' | 'running' | 'done' | 'error';
  percent: number;
  stage: string;
  filename?: string;
  download_url?: string;
  preview_url?: string;
  file_size?: number;
  width?: number;
  height?: number;
  fps?: number;
  duration_seconds?: number;
  format?: string;
  has_audio?: boolean;
  pipeline_metrics?: ReturnType<typeof buildPipelineMetrics>;
  error?: string;
}

let _cachedGeminiKey = '';
let _cachedGeminiClient: GoogleGenAI | null = null;

export function getGeminiClient(): GoogleGenAI | null {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  if (!key || key === 'MY_GEMINI_API_KEY') return null;
  if (_cachedGeminiClient && _cachedGeminiKey === key) return _cachedGeminiClient;
  try {
    _cachedGeminiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' }, timeout: 5500 },
    });
    _cachedGeminiKey = key;
    return _cachedGeminiClient;
  } catch {
    return null;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildPipelineMetrics(opts: {
  operation: string;
  stages: Array<{ key: string; stage: string; shortName: string; duration_ms: number }>;
  wordCount: number;
  itemsCount: number;
  provider: string;
}) {
  const total_ms = opts.stages.reduce((acc, s) => acc + Math.max(1, s.duration_ms), 0);
  const words_per_sec = total_ms > 0 ? Math.round((opts.wordCount / (total_ms / 1000)) * 10) / 10 : 0;
  return {
    operation: opts.operation,
    provider: opts.provider,
    status: 'done',
    total_ms,
    word_count: opts.wordCount,
    words_per_sec,
    items_count: opts.itemsCount,
    stages: opts.stages.map((s) => ({ ...s, status: 'done' })),
  };
}

const extractFileCache = new Map<
  string,
  { full_text: string; word_count: number; tables: string[][][]; slides: SlideItem[] }
>();

export async function extractFileContent(fileBuffer: Buffer, originalName: string): Promise<{
  full_text: string;
  word_count: number;
  tables: string[][][];
  slides: SlideItem[];
}> {
  const ext = path.extname(originalName || '').toLowerCase();
  const sha = createHash('sha256').update(fileBuffer).digest('hex') + ':' + ext;
  const cached = extractFileCache.get(sha);
  if (cached) {
    return {
      full_text: cached.full_text,
      word_count: cached.word_count,
      tables: cached.tables.map((t) => t.map((r) => [...r])),
      slides: cached.slides.map((s) => ({ ...s, bullets: [...(s.bullets || [])] })),
    };
  }

  let fullText = '';
  const tables: string[][][] = [];
  const slides: SlideItem[] = [];

  if (ext === '.pdf') {
    const doc = await getDocumentProxy(new Uint8Array(fileBuffer), { verbosity: 0 });
    const maxPages = Math.min(80, Math.max(1, doc.numPages || 1));
    const pageResults: Array<{ text: string; lines: string[]; tableRows: string[][] }> = new Array(maxPages);

    const BATCH = 8;
    for (let start = 1; start <= maxPages; start += BATCH) {
      const end = Math.min(maxPages, start + BATCH - 1);
      const batchIndices = Array.from({ length: end - start + 1 }, (_v, k) => start + k);
      await Promise.all(
        batchIndices.map(async (pNum) => {
          const pg = await doc.getPage(pNum);
          const tc = await pg.getTextContent();
          const rowBuckets: Array<{ y: number; items: Array<{ x: number; str: string }> }> = [];
          for (const raw of tc.items as any[]) {
            const str = String(raw?.str || '').trim();
            if (!str) continue;
            const tr = Array.isArray(raw.transform) ? raw.transform : [12, 0, 0, 12, 0, 0];
            const x = Number(tr[4] || 0);
            const y = Number(tr[5] || 0);
            let bucket = rowBuckets.find((b) => Math.abs(b.y - y) <= 4.5);
            if (!bucket) {
              bucket = { y, items: [] };
              rowBuckets.push(bucket);
            }
            bucket.items.push({ x, str });
          }
          rowBuckets.sort((a, b) => b.y - a.y);
          const lines: string[] = [];
          const tableRows: string[][] = [];
          for (const b of rowBuckets) {
            const hasArabic = b.items.some((it) => /[\u0600-\u06FF]/.test(it.str));
            b.items.sort((a, c) => (hasArabic ? c.x - a.x : a.x - c.x));
            const joined = b.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim();
            if (joined) lines.push(joined);

            const sortedAsc = [...b.items].sort((a, c) => a.x - c.x);
            const cols: string[] = [];
            let curCol = '';
            let lastX = -9999;
            for (const it of sortedAsc) {
              if (lastX > -9000 && it.x - lastX > 38) {
                if (curCol.trim()) cols.push(curCol.trim());
                curCol = it.str;
              } else {
                curCol = curCol ? `${curCol} ${it.str}` : it.str;
              }
              lastX = it.x + it.str.length * 4.5;
            }
            if (curCol.trim()) cols.push(curCol.trim());
            if (cols.length >= 2 && cols.length <= 8) {
              tableRows.push(hasArabic ? [...cols].reverse() : cols);
            }
          }
          pageResults[pNum - 1] = { text: lines.join('\n'), lines, tableRows };
        })
      );
    }

    const pageTexts: string[] = [];
    for (let i = 0; i < pageResults.length; i++) {
      const pr = pageResults[i];
      if (!pr) continue;
      if (pr.text) pageTexts.push(pr.text);
      if (pr.lines.length > 0) {
        const cleanLines = pr.lines.filter((ln) => !/^[\d٠-٩]{1,3}$/.test(ln));
        if (cleanLines.length > 0) {
          slides.push({
            title: cleanLines[0].slice(0, 85),
            bullets: cleanLines.slice(1, 10).map((b) => b.slice(0, 220)),
            slide_type: slides.length === 0 ? 'title' : 'content',
          });
        }
      }
      if (pr.tableRows.length >= 3 && tables.length < 6) {
        tables.push(pr.tableRows.slice(0, 14));
      }
    }
    fullText = pageTexts.join('\n\n').trim();
  } else if (ext === '.pptx') {
    const zip = await JSZip.loadAsync(fileBuffer);
    const slideFiles = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort((a, b) => {
        const na = Number(a.match(/\d+/)?.[0] || 0);
        const nb = Number(b.match(/\d+/)?.[0] || 0);
        return na - nb;
      });

    const xmlList = await Promise.all(slideFiles.map((sPath) => zip.files[sPath].async('string')));
    for (let i = 0; i < xmlList.length; i++) {
      const $ = cheerio.load(xmlList[i], { xmlMode: true });
      const texts: string[] = [];
      $('a\\:p, p').each((_i, el) => {
        const line = $(el).text().replace(/\s+/g, ' ').trim();
        if (line) texts.push(line);
      });
      const title = texts[0] || `شريحة ${slides.length + 1}`;
      const bullets = texts.slice(1);
      slides.push({ title, bullets, slide_type: slides.length === 0 ? 'title' : 'content' });
      fullText += `${title}\n${bullets.join('\n')}\n\n`;
    }
    fullText = fullText.trim();
  } else if (ext === '.docx') {
    const zip = await JSZip.loadAsync(fileBuffer);
    const docXml = zip.files['word/document.xml'];
    if (docXml) {
      const xml = await docXml.async('string');
      const $ = cheerio.load(xml, { xmlMode: true });
      const paras: string[] = [];
      $('w\\:p').each((_i, el) => {
        const line = $(el).text().replace(/\s+/g, ' ').trim();
        if (line) paras.push(line);
      });
      fullText = paras.join('\n');

      $('w\\:tbl').each((_ti, tblEl) => {
        const tblRows: string[][] = [];
        $(tblEl)
          .find('w\\:tr')
          .each((_ri, trEl) => {
            const rowCells: string[] = [];
            $(trEl)
              .find('w\\:tc')
              .each((_ci, tcEl) => {
                rowCells.push($(tcEl).text().replace(/\s+/g, ' ').trim());
              });
            if (rowCells.length) tblRows.push(rowCells);
          });
        if (tblRows.length) tables.push(tblRows);
      });
    }
  } else {
    fullText = fileBuffer.toString('utf-8').trim();
  }

  const words = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;
  const result = { full_text: fullText, word_count: words, tables, slides };
  if (extractFileCache.size >= 24) {
    const oldestKey = extractFileCache.keys().next().value;
    if (oldestKey) extractFileCache.delete(oldestKey);
  }
  extractFileCache.set(sha, result);
  return result;
}

export const EXAMPLE_VIDEO_HTML = `<!DOCTYPE html><html lang="ar" dir="rtl"><head>  <meta charset="UTF-8" />  <meta name="viewport" content="width=device-width, initial-scale=1.0" />  <title>اختبار تحويل HTML إلى فيديو</title>  <style>    * { box-sizing: border-box; }    body {      margin: 0;      padding: 0;      background: linear-gradient(135deg, #0b0d12 0%, #1a1f2e 100%);      display: flex;      align-items: center;      justify-content: center;      height: 100vh;      font-family: "Segoe UI", Tahoma, sans-serif;      overflow: hidden;    }    .container {      display: flex;      flex-direction: column;      align-items: center;      gap: 2.5vh;    }    .box {      width: 20vw;      height: 20vw;      max-width: 220px;      max-height: 220px;      background: linear-gradient(45deg, #3291ff, #6ee7b7);      border-radius: 28px;      animation: pulse 2s ease-in-out infinite alternate;      box-shadow: 0 0 40px rgba(50, 145, 255, 0.45);    }    @keyframes pulse {      from { transform: scale(0.82); opacity: 0.7; }      to   { transform: scale(1.18); opacity: 1; }    }    .text {      color: #ffffff;      font-size: 3.2vw;      font-weight: 700;      letter-spacing: 0.5px;      animation: fadeIn 1.5s ease-in-out infinite alternate;    }    @keyframes fadeIn {      from { opacity: 0.45; }      to   { opacity: 1; }    }  </style></head><body>  <div class="container">    <div class="box"></div>    <div class="text">اختبار التحويل إلى فيديو — الاستوديو الموحد</div>  </div></body></html>`;

const videoJobs = new Map<string, VideoJobState>();

export function getVideoJob(jobId: string): VideoJobState | undefined {
  return videoJobs.get(jobId);
}

export function setVideoJob(jobId: string, state: VideoJobState): void {
  videoJobs.set(jobId, state);
}

const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac', '.webm']);

export async function saveUploadedStudioAudio(params: {
  audioDir: string;
  fileBuffer: Buffer;
  originalName: string;
}): Promise<{ audio_id: string; original_name: string; preview_url: string; duration_seconds: number }> {
  fs.mkdirSync(params.audioDir, { recursive: true });
  const rawExt = path.extname(params.originalName || '.mp3').toLowerCase();
  const ext = ALLOWED_AUDIO_EXTS.has(rawExt) ? rawExt : '.mp3';
  const audioId = `aud_up_${Date.now().toString(36)}${ext}`;
  const dest = path.join(params.audioDir, audioId);
  fs.writeFileSync(dest, params.fileBuffer);
  const probed = await probeMediaDurationSeconds(dest);
  return {
    audio_id: audioId,
    original_name: params.originalName,
    preview_url: `/api/studio/audio/${encodeURIComponent(audioId)}`,
    duration_seconds: probed > 0 ? Math.round(probed * 10) / 10 : 10,
  };
}

async function probeVideoMeta(filePath: string): Promise<{
  width: number;
  height: number;
  duration: number;
  hasAudio: boolean;
}> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height:format=duration',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 6000 }
    );
    const parsed = JSON.parse(String(stdout || '{}'));
    const streams: Array<{ codec_type?: string; width?: number; height?: number }> = Array.isArray(parsed.streams)
      ? parsed.streams
      : [];
    const vStream = streams.find((s) => s.codec_type === 'video');
    const aStream = streams.find((s) => s.codec_type === 'audio');
    const dur = parseFloat(String(parsed.format?.duration || '0'));
    return {
      width: Number(vStream?.width || 1280) || 1280,
      height: Number(vStream?.height || 720) || 720,
      duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur * 100) / 100 : 10,
      hasAudio: Boolean(aStream),
    };
  } catch {
    return { width: 1280, height: 720, duration: 10, hasAudio: false };
  }
}

export async function mergeAudioIntoReadyVideo(params: {
  outputDir: string;
  videoPath: string;
  audioPath: string;
  mergeMode: 'replace' | 'mix';
  recordedVolume?: number;
}): Promise<Record<string, unknown>> {
  const ext = path.extname(params.videoPath).toLowerCase();
  const safeFmt = ext === '.webm' ? 'webm' : ext === '.mov' ? 'mov' : 'mp4';
  const baseStem = path
    .basename(params.videoPath, ext)
    .replace(/_voiced_[a-z0-9]+$/i, '')
    .slice(0, 48);
  const outName = `${baseStem}_voiced_${Date.now().toString(36)}.${safeFmt}`;
  const outPath = path.join(params.outputDir, outName);

  const meta = await probeVideoMeta(params.videoPath);
  const recVol = Math.max(0.2, Math.min(2.5, Number(params.recordedVolume) || 1.25));
  const useMix = params.mergeMode === 'mix' && meta.hasAudio;

  const args: string[] = ['-y', '-i', params.videoPath, '-i', params.audioPath];

  if (useMix) {
    args.push(
      '-filter_complex',
      `[0:a]aformat=channel_layouts=stereo:sample_rates=44100,volume=0.35[orig];` +
        `[1:a]aformat=channel_layouts=stereo:sample_rates=44100,apad=whole_dur=${meta.duration},atrim=0:${meta.duration},volume=${recVol.toFixed(2)}[rec];` +
        `[orig][rec]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[aout]`,
      '-map',
      '0:v:0',
      '-map',
      '[aout]'
    );
  } else {
    args.push(
      '-filter_complex',
      `[1:a]aformat=channel_layouts=stereo:sample_rates=44100,apad=whole_dur=${meta.duration},atrim=0:${meta.duration},volume=${recVol.toFixed(2)}[aout]`,
      '-map',
      '0:v:0',
      '-map',
      '[aout]'
    );
  }

  if (safeFmt === 'webm') {
    args.push('-c:v', 'copy', '-c:a', 'libopus', '-b:a', '160k', '-shortest', outPath);
  } else {
    args.push(
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-movflags',
      '+faststart',
      '-shortest',
      outPath
    );
  }

  await execFileAsync('ffmpeg', args, { timeout: 60000 });

  const fsize = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
  const outAudioName = path.basename(params.audioPath);

  return {
    success: true,
    filename: outName,
    download_url: `/api/studio/download/${encodeURIComponent(outName)}`,
    preview_url: `/api/studio/media/${encodeURIComponent(outName)}`,
    audio_id: outAudioName,
    audio_url: `/api/studio/audio/${encodeURIComponent(outAudioName)}`,
    file_size: fsize,
    width: meta.width,
    height: meta.height,
    duration_seconds: meta.duration,
    format: safeFmt,
    has_audio: true,
    merge_mode: useMix ? 'mix' : 'replace',
  };
}

export const EDF_PART1_NARRATION_SCRIPT =
  'أهلاً بكم في عرض المحاكاة الأكاديمية لجدولة المهام بأقرب موعدٍ نهائي قبل الحل. تتوزع عشرُ مهامٍ على ثلاثة معالجات بمدى زمنيٍ قدره ثمانٍ وعشرون وحدة؛ حيث أنجزت أربعُ مهامٍ قبل موعدها، بينما أخفقت ستٌ أخرى.';

export const EDF_PART1_HTML = `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>EDF Scheduler Output — Part 1 (Before Solution)</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100vw; height: 100vh; overflow: hidden; background: #0d1117; color: #e6edf3; font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, Tahoma, Arial, sans-serif; }
  #edfApp { width: 100%; height: 100%; display: flex; flex-direction: column; background: #0d1117; }
  .out-header { background: #161b22; border-bottom: 1px solid #30363d; padding: 11px 22px; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-shrink: 0; }
  .out-title { font-size: 15.5px; font-weight: 700; color: #f0f6fc; display: flex; align-items: center; gap: 10px; }
  .badge { font-size: 11.5px; padding: 3px 11px; border-radius: 999px; background: rgba(248, 81, 73, 0.14); border: 1px solid rgba(248, 81, 73, 0.45); color: #ff7b72; font-weight: 600; }
  .metrics-bar { display: flex; align-items: center; gap: 12px; font-size: 12.5px; color: #8b949e; font-variant-numeric: tabular-nums; }
  .metric-box { background: #0d1117; border: 1px solid #30363d; padding: 4px 11px; border-radius: 6px; color: #c9d1d9; }
  .metric-box b { color: #58a6ff; }
  .metric-box b.warn { color: #ff7b72; }
  .metric-box b.ok { color: #56d364; }
  .out-main { flex: 1; min-height: 0; display: grid; grid-template-columns: 440px 1fr; gap: 14px; padding: 14px 18px; }
  .panel { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 14px; display: flex; flex-direction: column; min-height: 0; }
  .panel-title { font-size: 13.5px; font-weight: 700; color: #58a6ff; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; }
  .cpu-summary-box { background: #0d1117; border: 1px solid #30363d; border-radius: 7px; padding: 8px 11px; font-family: Consolas, monospace; font-size: 11.5px; line-height: 1.55; margin-bottom: 10px; color: #c9d1d9; }
  .cpu-line.active { color: #f0f6fc; font-weight: 700; }
  .cpu-tag { color: #58a6ff; font-weight: 700; }
  .job-table { width: 100%; border-collapse: collapse; font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .job-table th { background: #0d1117; color: #8b949e; padding: 5px 6px; border-bottom: 1px solid #30363d; text-align: center; }
  .job-table td { padding: 5px 6px; border-bottom: 1px solid #21262d; text-align: center; color: #c9d1d9; }
  .job-table tr.active-row { background: rgba(88, 166, 255, 0.14); }
  .status-ok { color: #56d364; font-weight: 700; }
  .status-missed { color: #ff7b72; font-weight: 700; }
  .verdict-box { margin-top: auto; background: rgba(248, 81, 73, 0.12); border: 1px solid rgba(248, 81, 73, 0.45); border-radius: 8px; padding: 9px 12px; font-size: 12px; color: #ff7b72; font-weight: 600; }
  .out-footer { background: #161b22; border-top: 1px solid #30363d; padding: 8px 22px; display: flex; justify-content: space-between; font-size: 12px; color: #8b949e; }
</style>
</head>
<body data-composition-duration="21.9">
<div id="edfApp">
  <header class="out-header">
    <div class="out-title">
      <span>Part 1 Output — EDF Before Solution</span>
      <span class="badge">Non-Preemptive EDF | 3 CPUs | Before Solution</span>
    </div>
    <div class="metrics-bar">
      <div class="metric-box">Jobs: <b>10</b></div>
      <div class="metric-box">Met: <b class="ok">4</b></div>
      <div class="metric-box">Missed: <b class="warn">6</b></div>
      <div class="metric-box">Makespan: <b>28</b></div>
    </div>
  </header>
  <main class="out-main">
    <section class="panel">
      <div class="panel-title"><span>CPU Dispatch &amp; Job Output</span><span style="color:#8b949e;font-size:12px;">Makespan = 28</span></div>
      <div class="cpu-summary-box">
        <div class="cpu-line"><span class="cpu-tag">CPU 1:</span> [0-10] j1, [10-18] j8</div>
        <div class="cpu-line"><span class="cpu-tag">CPU 2:</span> [0-1] j10, [1-6] j7, [6-8] j6, [8-11] j3, [11-26] j2</div>
        <div class="cpu-line"><span class="cpu-tag">CPU 3:</span> [1-8] j4, [8-17] j5, [17-28] j9</div>
      </div>
      <table class="job-table">
        <thead><tr><th>Job</th><th>r</th><th>p</th><th>d</th><th>CPU</th><th>Window</th><th>Finish</th><th>Status</th></tr></thead>
        <tbody>
          <tr><td>j1</td><td>0</td><td>10</td><td>10</td><td>CPU 1</td><td>[0-10]</td><td>10</td><td class="status-ok">OK</td></tr>
          <tr><td>j2</td><td>7</td><td>15</td><td>20</td><td>CPU 2</td><td>[11-26]</td><td>26</td><td class="status-missed">MISSED</td></tr>
          <tr><td>j3</td><td>4</td><td>3</td><td>10</td><td>CPU 2</td><td>[8-11]</td><td>11</td><td class="status-missed">MISSED</td></tr>
          <tr><td>j4</td><td>1</td><td>7</td><td>10</td><td>CPU 3</td><td>[1-8]</td><td>8</td><td class="status-ok">OK</td></tr>
          <tr><td>j5</td><td>5</td><td>9</td><td>12</td><td>CPU 3</td><td>[8-17]</td><td>17</td><td class="status-missed">MISSED</td></tr>
          <tr><td>j6</td><td>2</td><td>2</td><td>5</td><td>CPU 2</td><td>[6-8]</td><td>8</td><td class="status-missed">MISSED</td></tr>
          <tr><td>j7</td><td>1</td><td>5</td><td>7</td><td>CPU 2</td><td>[1-6]</td><td>6</td><td class="status-ok">OK</td></tr>
          <tr><td>j8</td><td>6</td><td>8</td><td>16</td><td>CPU 1</td><td>[10-18]</td><td>18</td><td class="status-missed">MISSED</td></tr>
          <tr><td>j9</td><td>8</td><td>11</td><td>20</td><td>CPU 3</td><td>[17-28]</td><td>28</td><td class="status-missed">MISSED</td></tr>
          <tr><td>j10</td><td>0</td><td>1</td><td>12</td><td>CPU 2</td><td>[0-1]</td><td>1</td><td class="status-ok">OK</td></tr>
        </tbody>
      </table>
      <div class="verdict-box">Result: EDF FAILED (6 job(s) missed deadline) — Met: 4 | Missed: 6 (j2, j3, j5, j6, j8, j9) | Makespan = 28 units.</div>
    </section>
    <section class="panel">
      <div class="panel-title"><span>Gantt Chart — Attempt 1: Before Solution (0 → 28)</span><span style="color:#8b949e;font-size:11.5px;">Deadlines: 5, 7, 10, 12, 16, 20</span></div>
    </section>
  </main>
  <footer class="out-footer"><span id="phaseText">EDF Simulation Complete</span><span id="elapsed">21.9s</span></footer>
</div>
<script>
const part1Jobs = [
  { id: 'j1', r: 0, p: 10, d: 10, cpu: 1, start: 0, finish: 10, missed: false },
  { id: 'j2', r: 7, p: 15, d: 20, cpu: 2, start: 11, finish: 26, missed: true },
  { id: 'j3', r: 4, p: 3, d: 10, cpu: 2, start: 8, finish: 11, missed: true },
  { id: 'j4', r: 1, p: 7, d: 10, cpu: 3, start: 1, finish: 8, missed: false },
  { id: 'j5', r: 5, p: 9, d: 12, cpu: 3, start: 8, finish: 17, missed: true },
  { id: 'j6', r: 2, p: 2, d: 5, cpu: 2, start: 6, finish: 8, missed: true },
  { id: 'j7', r: 1, p: 5, d: 7, cpu: 2, start: 1, finish: 6, missed: false },
  { id: 'j8', r: 6, p: 8, d: 16, cpu: 1, start: 10, finish: 18, missed: true },
  { id: 'j9', r: 8, p: 11, d: 20, cpu: 3, start: 17, finish: 28, missed: true },
  { id: 'j10', r: 0, p: 1, d: 12, cpu: 2, start: 0, finish: 1, missed: false }
];
const dispatchOrder = ['j1', 'j10', 'j7', 'j4', 'j6', 'j3', 'j5', 'j8', 'j2', 'j9'];
const deadlineLines = [5, 7, 10, 12, 16, 20];
</script>
</body>
</html>`;

async function probeMediaDurationSeconds(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
      { timeout: 6000 }
    );
    const val = parseFloat(String(stdout || '').trim());
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

async function synthesizeNeuralSpeechMp3(params: {
  text: string;
  voiceName: string;
  outMp3Path: string;
}): Promise<{ ok: boolean; voiceId: string; rawDuration: number }> {
  const isEnglish =
    (params.text.match(/[A-Za-z]/g) || []).length > (params.text.match(/[\u0600-\u06FF]/g) || []).length * 1.4;
  const arVoiceMap: Record<string, string> = {
    Charon: 'ar-SA-HamedNeural',
    Fenrir: 'ar-EG-ShakirNeural',
    Puck: 'ar-AE-HamdanNeural',
    Kore: 'ar-SA-ZariyahNeural',
    Zephyr: 'ar-EG-SalmaNeural',
  };
  const enVoiceMap: Record<string, string> = {
    Charon: 'en-GB-RyanNeural',
    Fenrir: 'en-US-AndrewNeural',
    Puck: 'en-US-GuyNeural',
    Kore: 'en-US-AriaNeural',
    Zephyr: 'en-GB-SoniaNeural',
  };
  const voiceKey = String(params.voiceName || 'Charon');
  const voiceId = isEnglish ? enVoiceMap[voiceKey] || 'en-GB-RyanNeural' : arVoiceMap[voiceKey] || 'ar-SA-HamedNeural';

  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voiceId, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const prosody = new ProsodyOptions();
    prosody.rate = voiceKey === 'Puck' ? '+4%' : 'default';
    prosody.pitch = voiceKey === 'Charon' || voiceKey === 'Fenrir' ? '-2Hz' : 'default';

    const audioBuf = await withTimeout(
      new Promise<Buffer>((resolve, reject) => {
        const { audioStream } = tts.toStream(params.text, prosody);
        const chunks: Buffer[] = [];
        audioStream.on('data', (chunk: Buffer) => chunks.push(chunk));
        audioStream.on('end', () => resolve(Buffer.concat(chunks)));
        audioStream.on('error', (err: unknown) => reject(err));
      }),
      12000
    );

    if (audioBuf && audioBuf.length > 800) {
      fs.writeFileSync(params.outMp3Path, audioBuf);
      const rawDuration = await probeMediaDurationSeconds(params.outMp3Path);
      return { ok: true, voiceId, rawDuration };
    }
    return { ok: false, voiceId, rawDuration: 0 };
  } catch {
    return { ok: false, voiceId, rawDuration: 0 };
  } finally {
    try {
      tts.close();
    } catch {
      // ignore close error
    }
  }
}

export async function generateStudioAudioPreview(params: {
  audioDir: string;
  html: string;
  duration: number;
  autoAudioType: string;
  voiceName: string;
  voiceScript: string;
  notes: string;
  fixedAudioId?: string;
}): Promise<{
  audio_id: string;
  preview_url: string;
  duration_seconds: number;
  voice_name: string;
  mood: string;
  script: string;
}> {
  fs.mkdirSync(params.audioDir, { recursive: true });
  const dur = Math.max(3, Math.min(60, Number(params.duration) || 10));
  const isEdfHtml =
    /edfApp|Part 1 Output|part1Jobs|EDF Before Solution/i.test(params.html || '');
  const $ = cheerio.load(params.html || '');
  const extractedText = $('h1, h2, .title, .out-title, .text, p').text().replace(/\s+/g, ' ').trim().slice(0, 220);

  let script = params.voiceScript.trim();
  if (!script) {
    if (isEdfHtml) {
      script = EDF_PART1_NARRATION_SCRIPT;
    } else {
      script = extractedText || 'أهلاً بكم في العرض التقديمي الاحترافي من الاستوديو الموحد.';
    }
  }

  const ai = getGeminiClient();
  if (ai && !params.voiceScript.trim() && !isEdfHtml) {
    try {
      const resp = await withTimeout(
        ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `اكتب تعليقاً صوتياً عربياً أكاديمياً موجزاً وجذاباً لمدة ${dur} ثانية استناداً إلى هذا النص والملاحظات:\nالمحتوى: ${extractedText}\nالملاحظات: ${params.notes}\nأعد نص التعليق الصوتي فقط بدون شرح.`,
        }),
        3000
      );
      if (resp.text && resp.text.trim()) {
        script = resp.text.trim().slice(0, 400);
      }
    } catch {
      // keep fallback script
    }
  }

  const audioId = params.fixedAudioId
    ? `${path.basename(params.fixedAudioId, '.wav')}.wav`
    : `aud_ai_${Date.now().toString(36)}.wav`;
  const outWav = path.join(params.audioDir, audioId);
  const voiceName = params.voiceName || 'Charon';
  const autoType = params.autoAudioType || 'voice_and_music';

  if (autoType !== 'music_only') {
    const tmpMp3 = path.join(params.audioDir, `tmp_tts_${Date.now().toString(36)}.mp3`);
    try {
      const ttsRes = await synthesizeNeuralSpeechMp3({
        text: script,
        voiceName,
        outMp3Path: tmpMp3,
      });
      if (ttsRes.ok && fs.existsSync(tmpMp3)) {
        const delayMs = ttsRes.rawDuration > 0 && ttsRes.rawDuration + 0.6 < dur ? 450 : 0;
        const speedUpFactor =
          ttsRes.rawDuration > dur - 0.35
            ? Math.min(1.35, Math.max(1.0, (ttsRes.rawDuration + 0.35) / Math.max(2, dur - 0.3)))
            : 1.0;
        const atempoChain = speedUpFactor > 1.02 ? `atempo=${speedUpFactor.toFixed(3)},` : '';
        const delayFilter = delayMs > 0 ? `adelay=${delayMs}|${delayMs},` : '';
        const fadeOutStart = Math.max(0.5, dur - 0.65);

        if (autoType === 'voice_only') {
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-i',
              tmpMp3,
              '-af',
              `${atempoChain}${delayFilter}aformat=channel_layouts=stereo:sample_rates=44100,apad=whole_dur=${dur},atrim=0:${dur},afade=t=out:st=${fadeOutStart}:d=0.6`,
              '-c:a',
              'pcm_s16le',
              outWav,
            ],
            { timeout: 25000 }
          );
          return {
            audio_id: audioId,
            preview_url: `/api/studio/audio/${encodeURIComponent(audioId)}`,
            duration_seconds: dur,
            voice_name: `${voiceName} (${ttsRes.voiceId})`,
            mood: 'تعليق صوتي رجالي أكاديمي مهذب',
            script,
          };
        }

        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            tmpMp3,
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=146.83:sample_rate=44100:duration=${dur}`,
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=220.00:sample_rate=44100:duration=${dur}`,
            '-filter_complex',
            `[0:a]${atempoChain}${delayFilter}aformat=channel_layouts=stereo:sample_rates=44100,apad=whole_dur=${dur},atrim=0:${dur},volume=1.18[speech];` +
              `[1:a][2:a]amix=inputs=2:duration=shortest,lowpass=f=480,afade=t=in:st=0:d=1.0,afade=t=out:st=${fadeOutStart}:d=0.6,volume=0.045[bed];` +
              `[speech][bed]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[aout]`,
            '-map',
            '[aout]',
            '-c:a',
            'pcm_s16le',
            '-t',
            String(dur),
            outWav,
          ],
          { timeout: 25000 }
        );
        return {
          audio_id: audioId,
          preview_url: `/api/studio/audio/${encodeURIComponent(audioId)}`,
          duration_seconds: dur,
          voice_name: `${voiceName} (${ttsRes.voiceId})`,
          mood: 'تعليق صوتي رجالي أكاديمي مهذب + خلفية هادئة',
          script,
        };
      }
    } finally {
      fs.rmSync(tmpMp3, { force: true });
    }
  }

  const mood = autoType === 'music_only' ? 'موسيقى خلفية هادئة' : 'خلفية صوتية متناغمة';
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=196:sample_rate=44100:duration=${dur}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=293.66:sample_rate=44100:duration=${dur}`,
      '-filter_complex',
      `[0:a][1:a]amix=inputs=2:duration=shortest,afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0.5, dur - 0.8)}:d=0.8,volume=0.18[aout]`,
      '-map',
      '[aout]',
      '-c:a',
      'pcm_s16le',
      outWav,
    ],
    { timeout: 20000 }
  );

  return {
    audio_id: audioId,
    preview_url: `/api/studio/audio/${encodeURIComponent(audioId)}`,
    duration_seconds: dur,
    voice_name: voiceName,
    mood,
    script,
  };
}

export async function aiGenerateVideoHtml(params: {
  prompt: string;
  notes: string;
  width: number;
  height: number;
  duration: number;
}): Promise<{ html: string; model: string }> {
  const ai = getGeminiClient();
  const title = (params.prompt || params.notes || 'عرض فيديو احترافي').split('\n')[0].slice(0, 60);
  const sub = (params.notes || params.prompt || 'تم التصميم بالذكاء الاصطناعي').slice(0, 140);

  if (ai) {
    try {
      const resp = await withTimeout(
        ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `صمم صفحة HTML5 كاملة مستقلة مع CSS @keyframes متحركة (100vw x 100vh، RTL عربي) مناسبة للتحويل إلى فيديو بأبعاد ${params.width}x${params.height} ومدته ${params.duration} ثانية.\nالفكرة: ${params.prompt}\nالملاحظات: ${params.notes}\nأعد كود HTML الكامل فقط يبدأ بـ <!DOCTYPE html>.`,
        }),
        6000
      );
      const raw = (resp.text || '').replace(/^```html\s*/i, '').replace(/```$/i, '').trim();
      if (raw.includes('<html') && raw.includes('</html>')) {
        return { html: raw, model: 'Gemini Flash' };
      }
    } catch {
      // fallback
    }
  }

  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; height: 100vh; overflow: hidden;
      display: flex; align-items: center; justify-content: center;
      font-family: 'Cairo', 'Segoe UI', sans-serif;
      background: linear-gradient(135deg, #091e3a 0%, #1d4e89 55%, #008b94 100%);
      color: #ffffff;
    }
    .card {
      width: 82vw; padding: 6vh 5vw; border-radius: 28px; text-align: center;
      background: rgba(15, 23, 42, 0.58); border: 2px solid rgba(245, 158, 11, 0.75);
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
      animation: floatUp 2.6s ease-in-out infinite alternate;
    }
    h1 { font-size: 4.5vw; margin: 0 0 2vh; color: #f8fafc; }
    p { font-size: 2.2vw; margin: 0; color: #fde68a; line-height: 1.6; }
    @keyframes floatUp {
      from { transform: translateY(10px) scale(0.98); }
      to { transform: translateY(-10px) scale(1.01); }
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>${esc(title)}</h1>
    <p>${esc(sub)}</p>
  </div>
</body>
</html>`;
  return { html, model: 'المولد المحلي الذكي' };
}

export async function aiRefineVideoHtml(params: {
  html: string;
  notes: string;
  width: number;
  height: number;
  duration: number;
}): Promise<{ html: string; model: string }> {
  const ai = getGeminiClient();
  if (ai && params.html.trim()) {
    try {
      const resp = await withTimeout(
        ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: `عدّل كود HTML التالي لتنفيذ هذه الملاحظات الدقيقة مع الحفاظ على RTL والحركات البصرية (${params.width}x${params.height}، ${params.duration}s):\nالملاحظات: ${params.notes}\nأعد كود HTML الكامل فقط:\n${params.html.slice(0, 14000)}`,
        }),
        6000
      );
      const raw = (resp.text || '').replace(/^```html\s*/i, '').replace(/```$/i, '').trim();
      if (raw.includes('<html')) {
        return { html: raw, model: 'Gemini Flash' };
      }
    } catch {
      // fallback
    }
  }
  return aiGenerateVideoHtml({
    prompt: params.notes,
    notes: params.notes,
    width: params.width,
    height: params.height,
    duration: params.duration,
  });
}

let _studioCanvasFontsRegistered = false;
export function registerStudioCanvasFonts(): void {
  if (_studioCanvasFontsRegistered) return;
  _studioCanvasFontsRegistered = true;
  const fontCandidates: Array<[string, string]> = [
    ['/usr/share/fonts/truetype/noto/NotoKufiArabic-Regular.ttf', 'Noto Kufi Arabic'],
    ['/usr/share/fonts/truetype/noto/NotoKufiArabic-Bold.ttf', 'Noto Kufi Arabic Bold'],
    ['/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf', 'Noto Sans Arabic Bold'],
    ['/usr/share/fonts/truetype/noto/NotoNaskhArabic-Bold.ttf', 'Noto Naskh Arabic Bold'],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'DejaVu Sans'],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 'DejaVu Sans Bold'],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf', 'DejaVu Sans Mono'],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf', 'DejaVu Sans Mono Bold'],
  ];
  for (const [fpath, alias] of fontCandidates) {
    try {
      if (fs.existsSync(fpath)) GlobalFonts.registerFromPath(fpath, alias);
    } catch {
      // ignore missing individual font
    }
  }
}

function wrapCanvasLines(
  ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>,
  text: string,
  maxWidth: number
): string[] {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
      if (lines.length >= 3) break;
    }
  }
  if (current && lines.length < 3) lines.push(current);
  return lines;
}

function renderVideoScenePng(params: {
  html: string;
  width: number;
  height: number;
  outPngPath: string;
}): { titleText: string; bodyLines: string[]; wordCount: number } {
  registerStudioCanvasFonts();
  const $ = cheerio.load(params.html || '');
  const titleText =
    $('h1, .title, .text').first().text().trim() ||
    $('title').text().trim() ||
    'استوديو العروض والمستندات الاحترافي';
  const bodyLines = $('p, h2, h3, li, .subtitle')
    .map((_i, el) => $(el).text().replace(/\s+/g, ' ').trim())
    .get()
    .filter((t) => t && t !== titleText)
    .slice(0, 5);

  const w = params.width;
  const h = params.height;
  const cvs = createCanvas(w, h);
  const ctx = cvs.getContext('2d');

  const styleRaw = $('style').text() || '';
  const hexMatches = styleRaw.match(/#[0-9a-fA-F]{6}/g) || [];
  const bgTop = hexMatches[0] || '#0b1120';
  const bgMid = hexMatches[1] || '#0f2942';
  const bgEnd = hexMatches[2] || '#008b94';

  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, bgTop);
  grad.addColorStop(0.55, bgMid);
  grad.addColorStop(1, bgEnd);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = 'rgba(255,255,255,0.04)';
  ctx.beginPath();
  ctx.arc(w * 0.14, h * 0.18, Math.min(w, h) * 0.22, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(w * 0.86, h * 0.82, Math.min(w, h) * 0.26, 0, Math.PI * 2);
  ctx.fill();

  const cardX = Math.round(w * 0.06);
  const cardY = Math.round(h * 0.12);
  const cardW = Math.round(w * 0.88);
  const cardH = Math.round(h * 0.76);
  const r = 28;
  ctx.beginPath();
  ctx.moveTo(cardX + r, cardY);
  ctx.lineTo(cardX + cardW - r, cardY);
  ctx.quadraticCurveTo(cardX + cardW, cardY, cardX + cardW, cardY + r);
  ctx.lineTo(cardX + cardW, cardY + cardH - r);
  ctx.quadraticCurveTo(cardX + cardW, cardY + cardH, cardX + cardW - r, cardY + cardH);
  ctx.lineTo(cardX + r, cardY + cardH);
  ctx.quadraticCurveTo(cardX, cardY + cardH, cardX, cardY + cardH - r);
  ctx.lineTo(cardX, cardY + r);
  ctx.quadraticCurveTo(cardX, cardY, cardX + r, cardY);
  ctx.closePath();
  ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#f59e0b';
  ctx.stroke();

  const textMaxW = Math.round(cardW * 0.86);
  const titleFontPx = Math.max(24, Math.round(Math.min(w, h) * 0.056));
  const bodyFontPx = Math.max(16, Math.round(Math.min(w, h) * 0.032));

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${titleFontPx}px "Noto Sans Arabic Bold", "Noto Kufi Arabic Bold", "DejaVu Sans Bold", sans-serif`;

  const titleLines = wrapCanvasLines(ctx, titleText.slice(0, 120), textMaxW);
  const hasBody = bodyLines.length > 0;
  const titleStartY = hasBody ? Math.round(h * 0.34) : Math.round(h * 0.46);
  const titleLineGap = Math.round(titleFontPx * 1.35);

  titleLines.forEach((ln, idx) => {
    ctx.fillText(ln, Math.round(w / 2), titleStartY + idx * titleLineGap, textMaxW);
  });

  if (hasBody) {
    ctx.fillStyle = '#e2e8f0';
    ctx.font = `${bodyFontPx}px "Noto Kufi Arabic", "Noto Sans Arabic Bold", "DejaVu Sans", sans-serif`;
    const bodyStartY = titleStartY + titleLines.length * titleLineGap + Math.round(bodyFontPx * 1.1);
    const bodyGap = Math.round(bodyFontPx * 1.65);
    bodyLines.forEach((ln, idx) => {
      const y = bodyStartY + idx * bodyGap;
      if (y < cardY + cardH - 32) {
        ctx.fillText(ln.slice(0, 90), Math.round(w / 2), y, textMaxW);
      }
    });
  }

  fs.writeFileSync(params.outPngPath, cvs.toBuffer('image/png'));
  const wordCount = `${titleText} ${bodyLines.join(' ')}`.trim().split(/\s+/).filter(Boolean).length;
  return { titleText, bodyLines, wordCount };
}

interface EdfJobEntry {
  id: string;
  r: number;
  p: number;
  d: number;
  cpu: number;
  start: number;
  finish: number;
  missed: boolean;
}

interface EdfSceneModel {
  title: string;
  badge: string;
  cpuCount: number;
  makespan: number;
  jobs: EdfJobEntry[];
  dispatchOrder: string[];
  deadlineLines: number[];
  cpuLinesText: string[];
  verdictText: string;
  initSec: number;
  stepSec: number;
  totalSec: number;
}

function tryParseEdfScheduleData(html: string): EdfSceneModel | null {
  if (!/edfApp|Part 1 Output|part1Jobs|Non-Preemptive EDF|EDF Before Solution/i.test(html || '')) {
    return null;
  }
  const $ = cheerio.load(html || '');
  const titleText = $('.out-title span').first().text().trim() || 'Part 1 Output — EDF Before Solution';
  const badgeText = $('.out-title .badge').first().text().trim() || 'Non-Preemptive EDF | 3 CPUs | Before Solution';
  const verdictText =
    $('.verdict-box').text().trim() ||
    'Result: EDF FAILED (6 job(s) missed deadline) — Met: 4 | Missed: 6 (j2, j3, j5, j6, j8, j9) | Makespan = 28 units.';

  const defaultJobs: EdfJobEntry[] = [
    { id: 'j1', r: 0, p: 10, d: 10, cpu: 1, start: 0, finish: 10, missed: false },
    { id: 'j2', r: 7, p: 15, d: 20, cpu: 2, start: 11, finish: 26, missed: true },
    { id: 'j3', r: 4, p: 3, d: 10, cpu: 2, start: 8, finish: 11, missed: true },
    { id: 'j4', r: 1, p: 7, d: 10, cpu: 3, start: 1, finish: 8, missed: false },
    { id: 'j5', r: 5, p: 9, d: 12, cpu: 3, start: 8, finish: 17, missed: true },
    { id: 'j6', r: 2, p: 2, d: 5, cpu: 2, start: 6, finish: 8, missed: true },
    { id: 'j7', r: 1, p: 5, d: 7, cpu: 2, start: 1, finish: 6, missed: false },
    { id: 'j8', r: 6, p: 8, d: 16, cpu: 1, start: 10, finish: 18, missed: true },
    { id: 'j9', r: 8, p: 11, d: 20, cpu: 3, start: 17, finish: 28, missed: true },
    { id: 'j10', r: 0, p: 1, d: 12, cpu: 2, start: 0, finish: 1, missed: false },
  ];

  const tableJobs: EdfJobEntry[] = [];
  $('.job-table tbody tr').each((_idx, tr) => {
    const tds = $(tr)
      .find('td')
      .map((_i, td) => $(td).text().trim())
      .get();
    if (tds.length >= 8) {
      const id = tds[0];
      const r = Number(tds[1]);
      const p = Number(tds[2]);
      const d = Number(tds[3]);
      const cpu = Number(tds[4].replace(/[^0-9]/g, '')) || 1;
      const winM = tds[5].match(/(\d+)\s*[-–]\s*(\d+)/);
      const start = winM ? Number(winM[1]) : 0;
      const finish = Number(tds[6]) || (winM ? Number(winM[2]) : start + p);
      const missed = /miss|fail/i.test(tds[7]);
      if (id && Number.isFinite(r) && Number.isFinite(p) && Number.isFinite(d)) {
        tableJobs.push({ id, r, p, d, cpu, start, finish, missed });
      }
    }
  });

  const jobs = tableJobs.length >= 4 ? tableJobs : defaultJobs;
  const orderM = html.match(/dispatchOrder\s*=\s*\[([^\]]+)\]/i);
  let dispatchOrder = ['j1', 'j10', 'j7', 'j4', 'j6', 'j3', 'j5', 'j8', 'j2', 'j9'];
  if (orderM) {
    const parsedOrder = orderM[1]
      .split(',')
      .map((s) => s.replace(/['"\s]/g, ''))
      .filter(Boolean);
    if (parsedOrder.length >= 4) dispatchOrder = parsedOrder;
  } else if (tableJobs.length >= 4) {
    dispatchOrder = [...jobs].sort((a, b) => a.start - b.start || a.cpu - b.cpu).map((j) => j.id);
  }

  const dlM = html.match(/deadlineLines\s*=\s*\[([^\]]+)\]/i);
  let deadlineLines = [5, 7, 10, 12, 16, 20];
  if (dlM) {
    const parsedDl = dlM[1]
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (parsedDl.length) deadlineLines = parsedDl;
  }

  const cpuLinesDom = $('.cpu-line')
    .map((_i, el) => $(el).text().replace(/\s+/g, ' ').trim())
    .get()
    .filter(Boolean);
  const cpuLinesText =
    cpuLinesDom.length >= 2
      ? cpuLinesDom
      : [
          'CPU 1: [0-10] j1, [10-18] j8',
          'CPU 2: [0-1] j10, [1-6] j7, [6-8] j6, [8-11] j3, [11-26] j2',
          'CPU 3: [1-8] j4, [8-17] j5, [17-28] j9',
        ];

  const cpuCount = Math.max(3, ...jobs.map((j) => j.cpu));
  const makespan = Math.max(28, ...jobs.map((j) => j.finish));
  const initSec = 1.2;
  const stepSec = 1.82;
  const totalSec = Number((initSec + dispatchOrder.length * stepSec + 2.5).toFixed(1));

  return {
    title: titleText,
    badge: badgeText,
    cpuCount,
    makespan,
    jobs,
    dispatchOrder,
    deadlineLines,
    cpuLinesText,
    verdictText,
    initSec,
    stepSec,
    totalSec,
  };
}

function drawRoundedRect(
  ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawEdfFrame(
  ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>,
  width: number,
  height: number,
  tSec: number,
  model: EdfSceneModel,
  targetDurationSec: number
): void {
  const baseW = 1280;
  const baseH = 720;
  ctx.save();
  ctx.scale(width / baseW, height / baseH);

  const timelineScale = targetDurationSec > 0 ? model.totalSec / targetDurationSec : 1;
  const simT = Math.min(model.totalSec, Math.max(0, tSec * timelineScale));

  let activeIdx = -1;
  const dispatchedSet = new Set<string>();
  const jobRevealProgress = new Map<string, number>();

  for (let i = 0; i < model.dispatchOrder.length; i++) {
    const startT = model.initSec + i * model.stepSec;
    const ganttAppearT = startT + 0.55;
    const jobId = model.dispatchOrder[i];
    if (simT >= startT) {
      activeIdx = i;
      if (simT >= ganttAppearT) {
        dispatchedSet.add(jobId);
        const rawP = Math.min(1, Math.max(0, (simT - ganttAppearT) / 0.55));
        const eased = 1 - Math.pow(1 - rawP, 3);
        jobRevealProgress.set(jobId, eased);
      }
    }
  }

  const allDoneT = model.initSec + model.dispatchOrder.length * model.stepSec;
  const isCompleted = simT >= allDoneT;
  const verdictAlpha = isCompleted ? Math.min(1, (simT - allDoneT) / 0.45) : 0;

  let metCount = 0;
  let missedCount = 0;
  let curMakespan = 0;
  const activeCpus = new Set<number>();
  for (const job of model.jobs) {
    if (dispatchedSet.has(job.id)) {
      if (job.missed) missedCount++;
      else metCount++;
      if (job.finish > curMakespan) curMakespan = job.finish;
      activeCpus.add(job.cpu);
    }
  }
  const activeJobId = !isCompleted && activeIdx >= 0 ? model.dispatchOrder[activeIdx] : '';

  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, baseW, baseH);

  ctx.fillStyle = '#161b22';
  ctx.fillRect(0, 0, baseW, 54);
  ctx.strokeStyle = '#30363d';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, 54);
  ctx.lineTo(baseW, 54);
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f0f6fc';
  ctx.font = 'bold 17px "DejaVu Sans Bold", "Noto Sans Arabic Bold", sans-serif';
  ctx.fillText(model.title, 24, 27);
  const titleW = ctx.measureText(model.title).width;

  const badgeX = 24 + titleW + 14;
  ctx.font = 'bold 11.5px "DejaVu Sans Bold", sans-serif';
  const badgeTextW = ctx.measureText(model.badge).width;
  const badgeW = badgeTextW + 22;
  drawRoundedRect(ctx, badgeX, 15, badgeW, 24, 12);
  ctx.fillStyle = 'rgba(248, 81, 73, 0.14)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(248, 81, 73, 0.45)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = '#ff7b72';
  ctx.fillText(model.badge, badgeX + 11, 27);

  const metrics = [
    { label: 'Jobs: ', val: String(model.jobs.length), color: '#58a6ff' },
    { label: 'Met: ', val: String(metCount), color: '#56d364' },
    { label: 'Missed: ', val: String(missedCount), color: '#ff7b72' },
    { label: 'Makespan: ', val: String(curMakespan), color: '#58a6ff' },
  ];
  let mxRight = baseW - 24;
  ctx.font = 'bold 12.5px "DejaVu Sans Bold", sans-serif';
  for (let i = metrics.length - 1; i >= 0; i--) {
    const m = metrics[i];
    const lblW = ctx.measureText(m.label).width;
    const valW = ctx.measureText(m.val).width;
    const boxW = lblW + valW + 24;
    const boxX = mxRight - boxW;
    drawRoundedRect(ctx, boxX, 13, boxW, 28, 6);
    ctx.fillStyle = '#0d1117';
    ctx.fill();
    ctx.strokeStyle = '#30363d';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#c9d1d9';
    ctx.fillText(m.label, boxX + 12, 27);
    ctx.fillStyle = m.color;
    ctx.fillText(m.val, boxX + 12 + lblW, 27);
    mxRight = boxX - 10;
  }

  const padX = 18;
  const topY = 68;
  const footerH = 38;
  const mainH = baseH - topY - footerH - 14;
  const leftW = 446;
  const gap = 14;
  const rightX = padX + leftW + gap;
  const rightW = baseW - rightX - padX;

  drawRoundedRect(ctx, padX, topY, leftW, mainH, 10);
  ctx.fillStyle = '#161b22';
  ctx.fill();
  ctx.strokeStyle = '#30363d';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = '#58a6ff';
  ctx.font = 'bold 14px "DejaVu Sans Bold", sans-serif';
  ctx.fillText('CPU Dispatch & Job Output', padX + 14, topY + 22);
  ctx.textAlign = 'right';
  ctx.fillStyle = '#8b949e';
  ctx.font = '12px "DejaVu Sans", sans-serif';
  ctx.fillText(`Makespan = ${model.makespan}`, padX + leftW - 14, topY + 22);

  const cpuBoxX = padX + 14;
  const cpuBoxY = topY + 38;
  const cpuBoxW = leftW - 28;
  const cpuBoxH = 74;
  drawRoundedRect(ctx, cpuBoxX, cpuBoxY, cpuBoxW, cpuBoxH, 7);
  ctx.fillStyle = '#0d1117';
  ctx.fill();
  ctx.strokeStyle = '#30363d';
  ctx.stroke();

  ctx.textAlign = 'left';
  for (let i = 0; i < Math.min(3, model.cpuLinesText.length); i++) {
    const line = model.cpuLinesText[i];
    const colonIdx = line.indexOf(':');
    const tagPart = colonIdx >= 0 ? line.slice(0, colonIdx + 1) : `CPU ${i + 1}:`;
    const restPart = colonIdx >= 0 ? line.slice(colonIdx + 1) : line;
    const isCpuActive = activeCpus.has(i + 1);
    const ly = cpuBoxY + 16 + i * 21;

    ctx.font = 'bold 11.2px "DejaVu Sans Mono Bold", "DejaVu Sans Mono", monospace';
    ctx.fillStyle = isCpuActive ? '#58a6ff' : '#3d638d';
    ctx.fillText(tagPart, cpuBoxX + 10, ly);
    const tagW = ctx.measureText(tagPart).width;

    ctx.font = isCpuActive
      ? 'bold 11px "DejaVu Sans Mono Bold", monospace'
      : '11px "DejaVu Sans Mono", monospace';
    ctx.fillStyle = isCpuActive ? '#f0f6fc' : '#6e7681';
    ctx.fillText(restPart, cpuBoxX + 10 + tagW + 2, ly);
  }

  const tblX = padX + 14;
  const tblY = cpuBoxY + cpuBoxH + 10;
  const tblW = leftW - 28;
  const colRatios = [0.10, 0.07, 0.07, 0.08, 0.14, 0.19, 0.13, 0.22];
  const colHeaders = ['Job', 'r', 'p', 'd', 'CPU', 'Window', 'Finish', 'Status'];
  const colXs: number[] = [];
  const colWs: number[] = [];
  let accX = tblX;
  for (let c = 0; c < colRatios.length; c++) {
    const cw = tblW * colRatios[c];
    colXs.push(accX);
    colWs.push(cw);
    accX += cw;
  }

  ctx.fillStyle = '#0d1117';
  ctx.fillRect(tblX, tblY, tblW, 25);
  ctx.strokeStyle = '#30363d';
  ctx.beginPath();
  ctx.moveTo(tblX, tblY + 25);
  ctx.lineTo(tblX + tblW, tblY + 25);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#8b949e';
  ctx.font = 'bold 11.5px "DejaVu Sans Bold", sans-serif';
  for (let c = 0; c < colHeaders.length; c++) {
    ctx.fillText(colHeaders[c], colXs[c] + colWs[c] / 2, tblY + 13);
  }

  const rowH = 34;
  for (let rIdx = 0; rIdx < model.jobs.length; rIdx++) {
    const j = model.jobs[rIdx];
    const ry = tblY + 25 + rIdx * rowH;
    const isRevealed = dispatchedSet.has(j.id);
    const isActive = j.id === activeJobId;

    if (isActive) {
      ctx.fillStyle = 'rgba(88, 166, 255, 0.16)';
      ctx.fillRect(tblX, ry, tblW, rowH);
      ctx.fillStyle = '#58a6ff';
      ctx.fillRect(tblX, ry, 3, rowH);
    } else if (rIdx % 2 === 1) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.015)';
      ctx.fillRect(tblX, ry, tblW, rowH);
    }

    ctx.strokeStyle = '#21262d';
    ctx.beginPath();
    ctx.moveTo(tblX, ry + rowH);
    ctx.lineTo(tblX + tblW, ry + rowH);
    ctx.stroke();

    const vals = [
      j.id,
      String(j.r),
      String(j.p),
      String(j.d),
      isRevealed || isActive ? `CPU ${j.cpu}` : '—',
      isRevealed || isActive ? `[${j.start}-${j.finish}]` : '—',
      isRevealed || isActive ? String(j.finish) : '—',
      isRevealed ? (j.missed ? 'MISSED' : 'OK') : isActive ? '...' : 'PENDING',
    ];

    for (let c = 0; c < vals.length; c++) {
      const cx = colXs[c] + colWs[c] / 2;
      const cy = ry + rowH / 2;
      if (c === 0) {
        ctx.font = 'bold 11.5px "DejaVu Sans Mono Bold", monospace';
        ctx.fillStyle = isActive ? '#58a6ff' : '#f0f6fc';
      } else if (c === 7 && isRevealed) {
        ctx.font = 'bold 11px "DejaVu Sans Bold", sans-serif';
        ctx.fillStyle = j.missed ? '#ff7b72' : '#56d364';
      } else if (c === 7) {
        ctx.font = '10.5px "DejaVu Sans", sans-serif';
        ctx.fillStyle = isActive ? '#58a6ff' : '#6e7681';
      } else {
        ctx.font = '11.5px "DejaVu Sans Mono", monospace';
        ctx.fillStyle = isRevealed || isActive ? '#c9d1d9' : '#6e7681';
      }
      ctx.fillText(vals[c], cx, cy);
    }
  }

  const verdictY = topY + mainH - 52;
  drawRoundedRect(ctx, tblX, verdictY, tblW, 40, 8);
  if (verdictAlpha > 0.02) {
    ctx.globalAlpha = verdictAlpha;
    ctx.fillStyle = 'rgba(248, 81, 73, 0.13)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(248, 81, 73, 0.55)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ff7b72';
    ctx.font = 'bold 10.6px "DejaVu Sans Bold", sans-serif';
    const splitAt = model.verdictText.indexOf('—');
    if (splitAt > 0) {
      ctx.fillText(model.verdictText.slice(0, splitAt).trim(), tblX + 10, verdictY + 13);
      ctx.fillText(model.verdictText.slice(splitAt + 1).trim(), tblX + 10, verdictY + 28);
    } else {
      ctx.fillText(model.verdictText.slice(0, 68), tblX + 10, verdictY + 20);
    }
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = '#0d1117';
    ctx.fill();
    ctx.strokeStyle = '#30363d';
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = '#6e7681';
    ctx.font = '11px "DejaVu Sans", sans-serif';
    ctx.fillText('Awaiting full schedule completion for EDF feasibility verdict...', tblX + tblW / 2, verdictY + 20);
  }

  drawRoundedRect(ctx, rightX, topY, rightW, mainH, 10);
  ctx.fillStyle = '#161b22';
  ctx.fill();
  ctx.strokeStyle = '#30363d';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = '#58a6ff';
  ctx.font = 'bold 14px "DejaVu Sans Bold", sans-serif';
  ctx.fillText(`Gantt Chart — Attempt 1: Before Solution (0 → ${model.makespan})`, rightX + 16, topY + 22);

  const legendItems = [
    { label: 'OK (On Time)', color: '#56d364' },
    { label: 'MISSED Deadline', color: '#ff7b72' },
    { label: 'Deadline', color: '#ff7b72', dashed: true },
  ];
  let legX = rightX + rightW - 16;
  ctx.font = '11px "DejaVu Sans", sans-serif';
  for (let i = legendItems.length - 1; i >= 0; i--) {
    const it = legendItems[i];
    const lw = ctx.measureText(it.label).width;
    legX -= lw;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#8b949e';
    ctx.fillText(it.label, legX, topY + 22);
    legX -= 16;
    if (it.dashed) {
      ctx.strokeStyle = it.color;
      ctx.lineWidth = 2;
      ctx.setLineDash([3, 2]);
      ctx.beginPath();
      ctx.moveTo(legX + 6, topY + 14);
      ctx.lineTo(legX + 6, topY + 30);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      drawRoundedRect(ctx, legX, topY + 17, 10, 10, 2);
      ctx.fillStyle = it.color;
      ctx.fill();
    }
    legX -= 16;
  }

  ctx.textAlign = 'left';
  ctx.fillStyle = '#8b949e';
  ctx.font = '11.5px "DejaVu Sans", sans-serif';
  ctx.fillText(
    `Non-preemptive Earliest-Deadline-First across ${model.cpuCount} CPUs · Critical deadlines: [${model.deadlineLines.join(', ')}]`,
    rightX + 16,
    topY + 44
  );

  const labelColW = 76;
  const trackX = rightX + 16 + labelColW;
  const trackW = rightW - 32 - labelColW - 12;
  const lanesTopY = topY + 72;
  const axisReserveH = 38;
  const laneGap = 16;
  const lanesAvailH = mainH - 72 - axisReserveH - 18;
  const laneH = Math.floor((lanesAvailH - laneGap * (model.cpuCount - 1)) / model.cpuCount);

  const timeToX = (tVal: number) => trackX + (tVal / model.makespan) * trackW;

  ctx.lineWidth = 1;
  for (let tick = 0; tick <= model.makespan; tick += 2) {
    const gx = timeToX(tick);
    ctx.strokeStyle = tick === 0 || tick === model.makespan ? '#30363d' : '#1f242c';
    ctx.beginPath();
    ctx.moveTo(gx, lanesTopY);
    ctx.lineTo(gx, lanesTopY + model.cpuCount * laneH + (model.cpuCount - 1) * laneGap);
    ctx.stroke();
  }

  for (let cIdx = 0; cIdx < model.cpuCount; cIdx++) {
    const cpuNum = cIdx + 1;
    const ly = lanesTopY + cIdx * (laneH + laneGap);
    const isCpuLit = activeCpus.has(cpuNum);

    drawRoundedRect(ctx, rightX + 16, ly, labelColW - 8, laneH, 8);
    ctx.fillStyle = isCpuLit ? 'rgba(88, 166, 255, 0.14)' : '#0d1117';
    ctx.fill();
    ctx.strokeStyle = isCpuLit ? '#58a6ff' : '#30363d';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = isCpuLit ? '#58a6ff' : '#8b949e';
    ctx.font = 'bold 13px "DejaVu Sans Bold", sans-serif';
    ctx.fillText(`CPU ${cpuNum}`, rightX + 16 + (labelColW - 8) / 2, ly + laneH / 2 - 8);
    ctx.fillStyle = '#6e7681';
    ctx.font = '10.5px "DejaVu Sans", sans-serif';
    ctx.fillText('Worker', rightX + 16 + (labelColW - 8) / 2, ly + laneH / 2 + 10);

    drawRoundedRect(ctx, trackX, ly, trackW, laneH, 8);
    ctx.fillStyle = '#0d1117';
    ctx.fill();
    ctx.strokeStyle = '#30363d';
    ctx.stroke();
  }

  const lanesBottomY = lanesTopY + model.cpuCount * laneH + (model.cpuCount - 1) * laneGap;
  ctx.font = 'bold 10.5px "DejaVu Sans Mono Bold", monospace';
  ctx.textAlign = 'center';
  for (const dl of model.deadlineLines) {
    if (dl > model.makespan) continue;
    const dx = timeToX(dl);
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 123, 114, 0.55)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(dx, lanesTopY - 4);
    ctx.lineTo(dx, lanesBottomY + 4);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = '#ff7b72';
    ctx.fillText(`d=${dl}`, dx, lanesTopY - 12);
  }

  const paletteOk = ['#1f6feb', '#2ea043', '#388bfd', '#238636'];
  const paletteMissed = ['#da3633', '#b62324', '#d29922', '#e16f24', '#c93c37', '#a40e26'];
  let okColorIdx = 0;
  let missColorIdx = 0;
  const blockColors = new Map<string, string>();
  for (const jb of model.jobs) {
    if (jb.missed) {
      blockColors.set(jb.id, paletteMissed[missColorIdx++ % paletteMissed.length]);
    } else {
      blockColors.set(jb.id, paletteOk[okColorIdx++ % paletteOk.length]);
    }
  }

  for (const jb of model.jobs) {
    const rev = jobRevealProgress.get(jb.id);
    if (!rev || rev <= 0.01) continue;
    const cIdx = jb.cpu - 1;
    const ly = lanesTopY + cIdx * (laneH + laneGap);
    const fullX = timeToX(jb.start);
    const fullW = Math.max(18, timeToX(jb.finish) - fullX);
    const curScaleX = 0.35 + 0.65 * rev;
    const drawW = Math.max(14, fullW * curScaleX);
    const drawH = laneH - 16;
    const drawY = ly + 8;

    ctx.save();
    ctx.globalAlpha = Math.min(1, rev * 1.15);

    if (jb.missed) {
      ctx.shadowColor = 'rgba(248, 81, 73, 0.45)';
      ctx.shadowBlur = 10;
    } else {
      ctx.shadowColor = 'rgba(88, 166, 255, 0.25)';
      ctx.shadowBlur = 6;
    }

    drawRoundedRect(ctx, fullX + 1, drawY, drawW - 2, drawH, 7);
    ctx.fillStyle = blockColors.get(jb.id) || '#1f6feb';
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.lineWidth = jb.missed ? 2 : 1.5;
    ctx.strokeStyle = jb.missed ? '#ff7b72' : '#79c0ff';
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    if (drawW >= 95) {
      ctx.font = 'bold 13px "DejaVu Sans Mono Bold", sans-serif';
      ctx.fillText(jb.id, fullX + drawW / 2, drawY + drawH * 0.34);
      ctx.font = '11px "DejaVu Sans Mono", monospace';
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.fillText(`[${jb.start}-${jb.finish}]`, fullX + drawW / 2, drawY + drawH * 0.57);
      ctx.font = 'bold 10px "DejaVu Sans Bold", sans-serif';
      ctx.fillStyle = jb.missed ? '#ffdcd7' : '#aff5b4';
      ctx.fillText(jb.missed ? `MISSED (d=${jb.d})` : `OK (d=${jb.d})`, fullX + drawW / 2, drawY + drawH * 0.79);
    } else if (drawW >= 42) {
      ctx.font = 'bold 11.5px "DejaVu Sans Mono Bold", sans-serif';
      ctx.fillText(jb.id, fullX + drawW / 2, drawY + drawH * 0.38);
      ctx.font = '9.5px "DejaVu Sans Mono", monospace';
      ctx.fillText(`${jb.start}-${jb.finish}`, fullX + drawW / 2, drawY + drawH * 0.68);
    } else {
      ctx.font = 'bold 10px "DejaVu Sans Mono Bold", sans-serif';
      ctx.fillText(jb.id, fullX + drawW / 2, drawY + drawH / 2);
    }
    ctx.restore();
  }

  const axisY = lanesBottomY + 18;
  ctx.strokeStyle = '#30363d';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(trackX, lanesBottomY + 6);
  ctx.lineTo(trackX + trackW, lanesBottomY + 6);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#8b949e';
  ctx.font = '11px "DejaVu Sans Mono", monospace';
  for (let tick = 0; tick <= model.makespan; tick += 2) {
    const tx = timeToX(tick);
    ctx.beginPath();
    ctx.moveTo(tx, lanesBottomY + 4);
    ctx.lineTo(tx, lanesBottomY + 9);
    ctx.stroke();
    ctx.fillText(String(tick), tx, axisY + 3);
  }

  const footY = baseH - footerH;
  ctx.fillStyle = '#161b22';
  ctx.fillRect(0, footY, baseW, footerH);
  ctx.strokeStyle = '#30363d';
  ctx.beginPath();
  ctx.moveTo(0, footY);
  ctx.lineTo(baseW, footY);
  ctx.stroke();

  let phaseMsg = 'Initializing Non-Preemptive EDF Scheduler (3 CPUs, 10 Jobs)...';
  if (isCompleted) {
    phaseMsg = `Simulation Complete — Met: ${metCount} | Missed: ${missedCount} | Makespan = ${model.makespan} units`;
  } else if (activeIdx >= 0) {
    const ajId = model.dispatchOrder[activeIdx];
    const aj = model.jobs.find((x) => x.id === ajId);
    if (aj) {
      phaseMsg = `Dispatching ${aj.id} → CPU ${aj.cpu} [${aj.start}-${aj.finish}] (r=${aj.r}, d=${aj.d}) — ${aj.missed ? 'MISSED DEADLINE' : 'ON TIME'}`;
    }
  }

  ctx.textAlign = 'left';
  ctx.fillStyle = isCompleted ? '#ff7b72' : '#c9d1d9';
  ctx.font = '12px "DejaVu Sans", sans-serif';
  ctx.fillText(phaseMsg, 24, footY + footerH / 2);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#58a6ff';
  ctx.font = 'bold 12px "DejaVu Sans Mono Bold", monospace';
  ctx.fillText(`${Math.min(targetDurationSec, tSec).toFixed(1)}s / ${targetDurationSec.toFixed(1)}s`, baseW - 24, footY + footerH / 2);

  ctx.restore();
}

async function renderAnimatedEdfVideo(params: {
  model: EdfSceneModel;
  width: number;
  height: number;
  fps: number;
  duration: number;
  fmt: string;
  quality: string;
  outPath: string;
  audioFilePath?: string;
  audioFitMode?: string;
  audioVolume?: number;
  useInlineAutoAudio?: boolean;
  onProgress?: (pct: number, stage: string) => void;
}): Promise<void> {
  registerStudioCanvasFonts();
  const { width, height, fps, duration, fmt, quality, outPath, model } = params;
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const cvs = createCanvas(width, height);
  const ctx = cvs.getContext('2d');

  const ffmpegArgs: string[] = [
    '-y',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    '-s', `${width}x${height}`,
    '-r', String(fps),
    '-i', 'pipe:0',
  ];

  const hasAudioFile = Boolean(params.audioFilePath && fs.existsSync(params.audioFilePath) && fmt !== 'gif');
  const useInlineAudio = !hasAudioFile && Boolean(params.useInlineAutoAudio) && fmt !== 'gif';

  if (hasAudioFile && params.audioFilePath) {
    if (params.audioFitMode === 'loop') {
      ffmpegArgs.push('-stream_loop', '-1');
    }
    ffmpegArgs.push('-i', params.audioFilePath);
  } else if (useInlineAudio) {
    ffmpegArgs.push(
      '-f', 'lavfi', '-t', String(duration), '-i', 'sine=frequency=146.83:sample_rate=44100',
      '-f', 'lavfi', '-t', String(duration), '-i', 'sine=frequency=220:sample_rate=44100'
    );
  }

  ffmpegArgs.push('-t', String(duration));

  if (fmt === 'gif') {
    ffmpegArgs.push(
      '-vf',
      `fps=12,scale=${Math.min(width, 960)}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`
    );
  } else if (fmt === 'webm') {
    ffmpegArgs.push(
      '-c:v', 'libvpx-vp9',
      '-deadline', 'realtime',
      '-cpu-used', '8',
      '-row-mt', '1',
      '-b:v', '1.8M',
      '-pix_fmt', 'yuv420p'
    );
  } else {
    const preset = quality === 'high' ? 'veryfast' : 'ultrafast';
    const crf = quality === 'draft' ? '26' : quality === 'high' ? '18' : '21';
    ffmpegArgs.push(
      '-c:v', 'libx264',
      '-preset', preset,
      '-crf', crf,
      '-threads', '0',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart'
    );
  }

  const vol = Math.max(0.1, Math.min(2.0, Number(params.audioVolume) || 1.0));
  if (hasAudioFile) {
    ffmpegArgs.push(
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-filter:a', `volume=${vol}`,
      '-c:a', fmt === 'webm' ? 'libopus' : 'aac',
      '-b:a', '128k',
      '-shortest'
    );
  } else if (useInlineAudio) {
    const fadeOutStart = Math.max(0.2, duration - 0.6);
    const effVol = (0.14 * vol).toFixed(2);
    ffmpegArgs.push(
      '-filter_complex',
      `[1:a][2:a]amix=inputs=2:duration=shortest,afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=0.6,volume=${effVol}[aout]`,
      '-map', '0:v:0',
      '-map', '[aout]',
      '-c:a', fmt === 'webm' ? 'libopus' : 'aac',
      '-b:a', '128k',
      '-shortest'
    );
  }

  ffmpegArgs.push(outPath);

  const ff = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderrText = '';
  ff.stderr.on('data', (chunk: Buffer) => {
    if (stderrText.length < 4000) stderrText += chunk.toString('utf8');
  });

  const closePromise = new Promise<void>((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited ${code}: ${stderrText.slice(-300)}`));
    });
  });

  for (let f = 0; f < totalFrames; f++) {
    const tSec = f / fps;
    drawEdfFrame(ctx, width, height, tSec, model, duration);
    const frameBuf = Buffer.from(ctx.getImageData(0, 0, width, height).data);
    if (!ff.stdin.write(frameBuf)) {
      await once(ff.stdin, 'drain');
    }
    if (params.onProgress && f % Math.max(1, Math.floor(totalFrames / 10)) === 0) {
      const pct = Math.min(92, Math.round(30 + (f / totalFrames) * 62));
      params.onProgress(pct, `جاري تصيير الإطارات المتحركة (${f + 1}/${totalFrames})...`);
    }
  }
  ff.stdin.end();
  await closePromise;
}

let _readyEdfDemoPromise: Promise<Record<string, unknown>> | null = null;

export async function ensureReadyEdfDemoVideo(
  outputDir: string,
  audioDir: string
): Promise<Record<string, unknown>> {
  const filename = 'edf_part1_before_solution.mp4';
  const fixedAudioId = 'aud_edf_part1_academic.wav';
  const outPath = path.join(outputDir, filename);
  const audioPath = path.join(audioDir, fixedAudioId);

  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 40000 && fs.existsSync(audioPath)) {
    const fsize = fs.statSync(outPath).size;
    return {
      success: true,
      filename,
      download_url: `/api/studio/download/${encodeURIComponent(filename)}`,
      preview_url: `/api/studio/media/${encodeURIComponent(filename)}`,
      audio_id: fixedAudioId,
      audio_url: `/api/studio/audio/${encodeURIComponent(fixedAudioId)}`,
      file_size: fsize,
      width: 1280,
      height: 720,
      fps: 24,
      duration_seconds: 21.9,
      format: 'mp4',
      has_audio: true,
      voice_name: 'Charon',
      auto_audio_type: 'voice_and_music',
      voice_script: EDF_PART1_NARRATION_SCRIPT,
      html: EDF_PART1_HTML,
    };
  }

  if (_readyEdfDemoPromise) {
    return _readyEdfDemoPromise;
  }

  _readyEdfDemoPromise = (async () => {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(audioDir, { recursive: true });

    const audioOut = await generateStudioAudioPreview({
      audioDir,
      html: EDF_PART1_HTML,
      duration: 21.9,
      autoAudioType: 'voice_and_music',
      voiceName: 'Charon',
      voiceScript: EDF_PART1_NARRATION_SCRIPT,
      notes: 'صوت رجالي أكاديمي هادئ ومهذب',
      fixedAudioId,
    });

    const model = tryParseEdfScheduleData(EDF_PART1_HTML)!;
    const tmpOut = path.join(outputDir, `tmp_${filename}`);
    await renderAnimatedEdfVideo({
      model,
      width: 1280,
      height: 720,
      fps: 24,
      duration: 21.9,
      fmt: 'mp4',
      quality: 'standard',
      outPath: tmpOut,
      audioFilePath: path.join(audioDir, audioOut.audio_id),
      audioFitMode: 'fit_pad_trim',
      audioVolume: 1.0,
    });
    fs.renameSync(tmpOut, outPath);

    const fsize = fs.statSync(outPath).size;
    return {
      success: true,
      filename,
      download_url: `/api/studio/download/${encodeURIComponent(filename)}`,
      preview_url: `/api/studio/media/${encodeURIComponent(filename)}`,
      audio_id: audioOut.audio_id,
      audio_url: audioOut.preview_url,
      file_size: fsize,
      width: 1280,
      height: 720,
      fps: 24,
      duration_seconds: 21.9,
      format: 'mp4',
      has_audio: true,
      voice_name: 'Charon',
      auto_audio_type: 'voice_and_music',
      voice_script: EDF_PART1_NARRATION_SCRIPT,
      html: EDF_PART1_HTML,
    };
  })();

  try {
    return await _readyEdfDemoPromise;
  } finally {
    _readyEdfDemoPromise = null;
  }
}

export async function startHtmlToVideoRender(params: {
  outputDir: string;
  audioDir: string;
  html: string;
  filename: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  format: string;
  quality?: string;
  audioFilePath?: string;
  autoAudio?: boolean;
  autoAudioType?: string;
  voiceName?: string;
  voiceScript?: string;
  notes?: string;
  audioFitMode?: string;
  audioVolume?: number;
}): Promise<string> {
  fs.mkdirSync(params.outputDir, { recursive: true });
  const jobId = `vid_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  videoJobs.set(jobId, {
    job_id: jobId,
    status: 'running',
    percent: 15,
    stage: 'جاري تحليل التصميم وتجهيز المحرك السريع...',
  });

  (async () => {
    const tmpDir = path.join(params.outputDir, `tmp_${jobId}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const t0 = Date.now();
    try {
      const rawW = Math.max(320, Math.min(3840, Number(params.width) || 1280));
      const rawH = Math.max(320, Math.min(3840, Number(params.height) || 720));
      const width = rawW & ~1;
      const height = rawH & ~1;

      const quality = ['draft', 'standard', 'high'].includes(String(params.quality || ''))
        ? String(params.quality)
        : 'standard';
      const edfModel = tryParseEdfScheduleData(params.html || '');
      const requestedFps = Math.min(60, Math.max(12, Number(params.fps) || (edfModel ? 24 : 30)));
      const fps = quality === 'draft' ? Math.min(requestedFps, 24) : requestedFps;
      const duration = Math.max(1, Math.min(120, Number(params.duration) || (edfModel ? edfModel.totalSec : 6)));
      const fmt = ['mp4', 'webm', 'mov', 'gif', 'png-sequence'].includes(params.format) ? params.format : 'mp4';

      const safePrefix = (params.filename || 'studio_video').replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_').slice(0, 40);

      if (fmt === 'png-sequence') {
        const pngPath = path.join(tmpDir, 'scene.png');
        let wordCount = 10;
        if (edfModel) {
          registerStudioCanvasFonts();
          const cvs = createCanvas(width, height);
          drawEdfFrame(cvs.getContext('2d'), width, height, duration * 0.9, edfModel, duration);
          fs.writeFileSync(pngPath, cvs.toBuffer('image/png'));
          wordCount = edfModel.jobs.length * 6;
        } else {
          ({ wordCount } = renderVideoScenePng({
            html: params.html || '',
            width,
            height,
            outPngPath: pngPath,
          }));
        }
        const zipName = `${safePrefix || 'studio_video'}_${Date.now()}.zip`;
        const zipPath = path.join(params.outputDir, zipName);
        const zip = new JSZip();
        zip.file('frame_0001.png', fs.readFileSync(pngPath));
        const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });
        fs.writeFileSync(zipPath, zipBuf);
        const elapsed = Math.max(20, Date.now() - t0);
        videoJobs.set(jobId, {
          job_id: jobId,
          status: 'done',
          percent: 100,
          stage: 'اكتمل تصدير حزمة الإطارات!',
          filename: zipName,
          download_url: `/api/studio/download/${encodeURIComponent(zipName)}`,
          file_size: zipBuf.length,
          width,
          height,
          fps,
          duration_seconds: duration,
          format: fmt,
          has_audio: false,
          pipeline_metrics: buildPipelineMetrics({
            operation: 'تصدير إطارات PNG (.zip)',
            stages: [{ key: 'render', stage: '1. تجهيز الإطار', shortName: 'PNG', duration_ms: elapsed }],
            wordCount,
            itemsCount: 1,
            provider: 'Canvas Fast Renderer',
          }),
        });
        return;
      }

      let resolvedAudioPath = params.audioFilePath && fs.existsSync(params.audioFilePath) ? params.audioFilePath : undefined;
      const autoType = params.autoAudioType || 'voice_and_music';
      if (!resolvedAudioPath && params.autoAudio && fmt !== 'gif' && autoType !== 'music_only') {
        videoJobs.set(jobId, {
          job_id: jobId,
          status: 'running',
          percent: 25,
          stage: 'جاري توليد التعليق الصوتي الأكاديمي المتزامن...',
        });
        const generated = await generateStudioAudioPreview({
          audioDir: params.audioDir,
          html: params.html || '',
          duration,
          autoAudioType: autoType,
          voiceName: params.voiceName || 'Charon',
          voiceScript: params.voiceScript || '',
          notes: params.notes || '',
        });
        const cand = path.join(params.audioDir, generated.audio_id);
        if (fs.existsSync(cand)) resolvedAudioPath = cand;
      }

      const outName = `${safePrefix || 'studio_video'}_${Date.now()}.${fmt}`;
      const outPath = path.join(params.outputDir, outName);
      const hasUploadedOrPregenAudio = Boolean(resolvedAudioPath && fs.existsSync(resolvedAudioPath) && fmt !== 'gif');
      const useInlineAutoAudio = !hasUploadedOrPregenAudio && Boolean(params.autoAudio) && fmt !== 'gif';
      const hasAudio = hasUploadedOrPregenAudio || useInlineAutoAudio;

      if (edfModel) {
        videoJobs.set(jobId, {
          job_id: jobId,
          status: 'running',
          percent: 32,
          stage: 'جاري تصيير فيديو محاكاة الجدولة المتحرك بالزمن الكامل...',
        });
        const prepMs = Math.max(10, Date.now() - t0);
        await renderAnimatedEdfVideo({
          model: edfModel,
          width,
          height,
          fps,
          duration,
          fmt,
          quality,
          outPath,
          audioFilePath: resolvedAudioPath,
          audioFitMode: params.audioFitMode,
          audioVolume: params.audioVolume,
          useInlineAutoAudio,
          onProgress: (pct, stage) => {
            videoJobs.set(jobId, { job_id: jobId, status: 'running', percent: pct, stage });
          },
        });
        const fsize = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
        const elapsed = Math.max(30, Date.now() - t0);
        const encodeMs = Math.max(10, elapsed - prepMs);
        videoJobs.set(jobId, {
          job_id: jobId,
          status: 'done',
          percent: 100,
          stage: 'اكتمل تصيير الفيديو بنجاح!',
          filename: outName,
          download_url: `/api/studio/download/${encodeURIComponent(outName)}`,
          preview_url: `/api/studio/media/${encodeURIComponent(outName)}`,
          file_size: fsize,
          width,
          height,
          fps,
          duration_seconds: duration,
          format: fmt,
          has_audio: hasAudio,
          pipeline_metrics: buildPipelineMetrics({
            operation: `تصيير محاكاة HTML المتحركة (${fmt.toUpperCase()})`,
            stages: [
              { key: 'extract', stage: '1. تجهيز الصوت والمحاكاة', shortName: 'المشهد', duration_ms: prepMs },
              { key: 'render', stage: '2. تصيير الإطارات + FFmpeg', shortName: 'الترميز', duration_ms: encodeMs },
            ],
            wordCount: edfModel.jobs.length * 6,
            itemsCount: Math.round(duration * fps),
            provider: 'Canvas Animated + Neural Speech + FFmpeg',
          }),
        });
        return;
      }

      const pngPath = path.join(tmpDir, 'scene.png');
      const { wordCount } = renderVideoScenePng({
        html: params.html || '',
        width,
        height,
        outPngPath: pngPath,
      });
      const prepMs = Math.max(5, Date.now() - t0);

      videoJobs.set(jobId, {
        job_id: jobId,
        status: 'running',
        percent: 60,
        stage: 'جاري الترميز الفائق السرعة عبر FFmpeg...',
      });

      const args: string[] = [
        '-y',
        '-loop', '1',
        '-framerate', fmt === 'gif' ? '10' : '1',
        '-i', pngPath,
      ];

      if (hasUploadedOrPregenAudio && resolvedAudioPath) {
        if (params.audioFitMode === 'loop') {
          args.push('-stream_loop', '-1');
        }
        args.push('-i', resolvedAudioPath);
      } else if (useInlineAutoAudio) {
        args.push(
          '-f', 'lavfi', '-t', String(duration), '-i', 'sine=frequency=220:sample_rate=44100',
          '-f', 'lavfi', '-t', String(duration), '-i', 'sine=frequency=330:sample_rate=44100'
        );
      }

      args.push('-t', String(duration));

      if (fmt === 'gif') {
        args.push(
          '-vf',
          `fps=10,scale=${Math.min(width, 960)}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`
        );
      } else if (fmt === 'webm') {
        args.push(
          '-c:v', 'libvpx-vp9',
          '-deadline', 'realtime',
          '-cpu-used', '8',
          '-row-mt', '1',
          '-b:v', '1M',
          '-pix_fmt', 'yuv420p',
          '-r', String(fps)
        );
      } else {
        const preset = quality === 'high' ? 'veryfast' : 'ultrafast';
        const crf = quality === 'draft' ? '28' : quality === 'high' ? '18' : '23';
        args.push(
          '-c:v', 'libx264',
          '-preset', preset,
          '-tune', 'stillimage',
          '-crf', crf,
          '-threads', '0',
          '-pix_fmt', 'yuv420p',
          '-r', String(fps),
          '-movflags', '+faststart'
        );
      }

      const vol = Math.max(0.1, Math.min(2.0, Number(params.audioVolume) || 1.0));
      if (hasUploadedOrPregenAudio) {
        args.push(
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-filter:a', `volume=${vol}`,
          '-c:a', fmt === 'webm' ? 'libopus' : 'aac',
          '-b:a', '128k',
          '-shortest'
        );
      } else if (useInlineAutoAudio) {
        const fadeOutStart = Math.max(0.2, duration - 0.6);
        const effVol = (0.2 * vol).toFixed(2);
        args.push(
          '-filter_complex',
          `[1:a][2:a]amix=inputs=2:duration=shortest,afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=0.6,volume=${effVol}[aout]`,
          '-map', '0:v:0',
          '-map', '[aout]',
          '-c:a', fmt === 'webm' ? 'libopus' : 'aac',
          '-b:a', '128k',
          '-shortest'
        );
      }

      args.push(outPath);
      await execFileAsync('ffmpeg', args, { timeout: 45000 });

      const fsize = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
      const elapsed = Math.max(30, Date.now() - t0);
      const encodeMs = Math.max(10, elapsed - prepMs);
      const metrics = buildPipelineMetrics({
        operation: `تصيير HTML إلى فيديو (${fmt.toUpperCase()})`,
        stages: [
          { key: 'extract', stage: '1. تجهيز مشهد Canvas', shortName: 'المشهد', duration_ms: prepMs },
          { key: 'render', stage: '2. الترميز الفائق FFmpeg', shortName: 'الترميز', duration_ms: encodeMs },
        ],
        wordCount,
        itemsCount: Math.round(duration * fps),
        provider: 'Canvas + Neural Speech + FFmpeg Fast Pipeline',
      });

      videoJobs.set(jobId, {
        job_id: jobId,
        status: 'done',
        percent: 100,
        stage: 'اكتمل تصيير الفيديو بنجاح!',
        filename: outName,
        download_url: `/api/studio/download/${encodeURIComponent(outName)}`,
        preview_url: `/api/studio/media/${encodeURIComponent(outName)}`,
        file_size: fsize,
        width,
        height,
        fps,
        duration_seconds: duration,
        format: fmt,
        has_audio: hasAudio,
        pipeline_metrics: metrics,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      videoJobs.set(jobId, {
        job_id: jobId,
        status: 'error',
        percent: 100,
        stage: 'تعذر تصيير الفيديو',
        error: msg,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  })();

  return jobId;
}
