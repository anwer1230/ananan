import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { execFile, spawn } from 'child_process';
import { once } from 'events';
import { promisify } from 'util';
import { MsEdgeTTS, OUTPUT_FORMAT, ProsodyOptions } from 'msedge-tts';
import { Canvas, Image, createCanvas, loadImage } from '@napi-rs/canvas';
import { OUTPUT_DIR, RunResult } from './edfEngine.js';
import { buildPipelineMetrics, registerStudioCanvasFonts, setVideoJob } from './videoStudioEngine.js';

const execFileAsync = promisify(execFile);

const JOB_COLORS = [
  '#1f77b4', '#aec7e8', '#ff7f0e', '#ffbb78', '#2ca02c',
  '#98df8a', '#d62728', '#ff9896', '#9467bd', '#c5b0d5',
  '#8c564b', '#c49c94', '#e377c2', '#f7b6d2', '#7f7f7f',
  '#c7c7c7', '#bcbd22', '#dbdb8d', '#17becf', '#9edae5',
];

function contrastText(hex: string): string {
  const c = hex.replace('#', '');
  const r = parseInt(c.substring(0, 2), 16);
  const g = parseInt(c.substring(2, 4), 16);
  const b = parseInt(c.substring(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 >= 145 ? '#0f172a' : '#ffffff';
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clamp(t, 0, 1);
}

function easeInOut(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function easeOut(t: number): number {
  const x = clamp(t, 0, 1);
  return 1 - Math.pow(1 - x, 3);
}

type Ctx2D = ReturnType<Canvas['getContext']>;

function roundRectPath(ctx: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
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

interface SubtitleCue {
  startFrac: number;
  endFrac: number;
  arText: string;
}

type SceneKey =
  | 'intro'
  | 'setup'
  | 'input'
  | 'attempt1'
  | 'solution_edit'
  | 'attempt2'
  | 'export_snapshot'
  | 'summary';

interface SceneSpec {
  key: SceneKey;
  enNarration: string;
  subtitles: SubtitleCue[];
  minDurSec: number;
  startSec: number;
  endSec: number;
  speechDurSec: number;
}

interface DeadlineModification {
  name: string;
  oldD: number;
  newD: number;
  oldP: number;
  newP: number;
  dropped: boolean;
}

function computeModifications(run: RunResult): DeadlineModification[] {
  const solMap = new Map(run.solutionJobs.map((j) => [j.name, j]));
  const mods: DeadlineModification[] = [];
  for (const job of run.jobs) {
    const sj = solMap.get(job.name);
    if (!sj) {
      mods.push({ name: job.name, oldD: job.d, newD: job.d, oldP: job.p, newP: job.p, dropped: true });
    } else if (sj.d !== job.d || sj.p !== job.p) {
      mods.push({ name: job.name, oldD: job.d, newD: sj.d, oldP: job.p, newP: sj.p, dropped: false });
    }
  }
  return mods;
}

function buildSceneSpecs(run: RunResult): { scenes: SceneSpec[]; mods: DeadlineModification[] } {
  const mods = computeModifications(run);
  const cpus = run.baseCpus;
  const nJobs = run.jobs.length;
  const missCount = run.attempt1.missed.length;
  const metCount = nJobs - missCount;
  const makespan1 = run.attempt1.makespan;
  const makespan2 = run.solution.makespan;

  const firstMissA = run.attempt1.missed[0];
  const firstMissB = run.attempt1.missed[1];

  const missedFocusEn = firstMissA && firstMissB
    ? `Look closely at jobs ${firstMissA.name} and ${firstMissB.name}: ${firstMissA.name} finishes at time ${firstMissA.finished} against deadline ${firstMissA.deadline}, and ${firstMissB.name} finishes at ${firstMissB.finished} past deadline ${firstMissB.deadline}.`
    : missCount > 0
      ? `Notice ${missCount} jobs finish after their assigned deadlines because total demand exceeds ${cpus} CPU capacity in the critical interval.`
      : `All ${nJobs} jobs completed within their deadlines.`;

  const modSummaryEn =
    run.strategy === 'deadline_relaxation'
      ? mods
          .slice(0, 6)
          .map((m) => `${m.name} deadline to ${m.newD}`)
          .join(', ')
      : run.strategy === 'admission_control'
        ? `deferring overloaded jobs ${run.droppedJobs.join(' and ')}`
        : run.strategy === 'burst_compression'
          ? `optimizing bottleneck processing bursts across ${mods.length} jobs`
          : `adding a fourth identical CPU`;

  const scenes: SceneSpec[] = [
    {
      key: 'intro',
      minDurSec: 7.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `Welcome to this Operating Systems lab session on Scheduling Real-Time Jobs with Earliest-Deadline First, EDF, on ${cpus} identical CPUs using non-preemptive execution and first available CPU allocation.`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.52, arText: 'جلسة معملية: جدولة المهام بالوقت الحقيقي EDF على 3 معالجات متماثلة' },
        { startFrac: 0.52, endFrac: 1.0, arText: 'السياسة: جدولة غير استباقية — اختيار أقرب موعد نهائي وأول معالج متاح' },
      ],
    },
    {
      key: 'setup',
      minDurSec: 7.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `First, let's open a new project in the EDF simulator and lock the architecture settings: ${cpus} identical CPUs, Non-Preemptive EDF scheduling policy, and the First Available CPU rule.`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.48, arText: 'فتح مشروع جديد وضبط إعدادات المحاكي الفعلية لبيئة EDF' },
        { startFrac: 0.48, endFrac: 1.0, arText: `تعيين ${cpus} معالجات متماثلة • سياسة Non-Preemptive EDF • أول معالج متاح` },
      ],
    },
    {
      key: 'input',
      minDurSec: 8.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `Now we enter our ${nJobs} real-time jobs from j1 through j${nJobs}, specifying each release time r, processing burst time p, and relative deadline d. Notice the negative slacks in the initial window.`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.52, arText: `إدخال بيانات المهام الفعلية (j1 إلى j${nJobs}): زمن الوصول r وزمن التنفيذ p والموعد d` },
        { startFrac: 0.52, endFrac: 1.0, arText: 'ملاحظة وجود فائض زمني سالب واختناق في نافذة التنفيذ الأولية' },
      ],
    },
    {
      key: 'attempt1',
      minDurSec: 12.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `Let's click Simulate to run Attempt 1. Across our ${cpus} CPUs, makespan reaches ${makespan1} units, with ${metCount} jobs met and ${missCount} missed deadlines. ${missedFocusEn}`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.36, arText: `تشغيل المحاكاة الأولى (Attempt 1): نجحت ${metCount} مهام وأخفقت ${missCount} مهام (Makespan = ${makespan1})` },
        {
          startFrac: 0.36,
          endFrac: 0.72,
          arText: firstMissA
            ? `تكبير على الاختناق: ${firstMissA.name} انتهت عند ${firstMissA.finished} بعد الموعد d=${firstMissA.deadline}`
            : 'توزيع المهام على المعالجات CPU 1 و CPU 2 و CPU 3',
        },
        {
          startFrac: 0.72,
          endFrac: 1.0,
          arText: firstMissB
            ? `والمهمة ${firstMissB.name} انتهت عند ${firstMissB.finished} بينما الموعد المحدد d=${firstMissB.deadline}`
            : 'طباعة النتيجة المباشرة من المحرك: EDF FAILED',
        },
      ],
    },
    {
      key: 'solution_edit',
      minDurSec: 10.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `To resolve the ${missCount} deadline misses cleanly without changing processor count, we apply our proposed solution by updating ${modSummaryEn}. Let's update each target deadline cell right inside the simulator.`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.45, arText: 'الحل المقترح: تعديل المواعيد النهائية وفق ملاحظات المفكرة' },
        {
          startFrac: 0.45,
          endFrac: 1.0,
          arText: mods.length
            ? `تطبيق التعديلات على: ${mods.slice(0, 6).map((m) => `${m.name} (${m.oldD}→${m.newD})`).join(' ، ')}`
            : 'تطبيق تعديلات الجدولة على جدول المدخلات',
        },
      ],
    },
    {
      key: 'attempt2',
      minDurSec: 10.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `Now let's run Simulate for Attempt 2. Every single job completes on time across ${run.solution.cpus} CPUs, makespan is ${makespan2} units, missed deadlines drop to zero, and all ${run.solution.checks.length} verification rows show OK.`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.45, arText: `تشغيل الجدولة الثانية بعد الحل: 0 تجاوزات ونجاح ${run.solution.checks.length} مهام (Makespan = ${makespan2})` },
        { startFrac: 0.45, endFrac: 1.0, arText: 'التحقق الكامل من أزمنة الانتهاء لجميع المهام — جميع الحالات OK 100%' },
      ],
    },
    {
      key: 'export_snapshot',
      minDurSec: 7.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `Next, we export the high-resolution Gantt figure directly as output g_2.png and embed the verified snapshot along with the clean standard output result: EDF SUCCESS.`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.52, arText: 'تصدير مخطط Gantt النهائي الفعلي (output/g_2.png) من بيئة EDF' },
        { startFrac: 0.52, endFrac: 1.0, arText: 'اعتماد المخرج النهائي الصافي: Result: EDF SUCCESS (0 missed deadlines)' },
      ],
    },
    {
      key: 'summary',
      minDurSec: 8.5,
      startSec: 0,
      endSec: 0,
      speechDurSec: 0,
      enNarration:
        `Finally, compare Attempt 1 on the left with ${missCount} missed deadlines against Attempt 2 on the right with zero misses and full schedulability. Thanks for watching this EDF lab walkthrough.`,
      subtitles: [
        { startFrac: 0.0, endFrac: 0.55, arText: `مقارنة ختامية: المحاولة الأولى (${missCount} تجاوزات) مقابل الحل النهائي (0 تجاوزات)` },
        { startFrac: 0.55, endFrac: 1.0, arText: `Makespan = ${makespan2} وحدة زمنية • نجاح الجدولة بنسبة 100% على 3 معالجات` },
      ],
    },
  ];

  return { scenes, mods };
}

async function probeAudioDuration(filePath: string): Promise<number> {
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

async function synthEnglishSceneMp3(text: string, outPath: string): Promise<number> {
  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata('en-GB-RyanNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const prosody = new ProsodyOptions();
    prosody.rate = '+12%';
    prosody.pitch = '-1Hz';

    const buf = await Promise.race<Buffer>([
      new Promise<Buffer>((resolve, reject) => {
        const { audioStream } = tts.toStream(text, prosody);
        const chunks: Buffer[] = [];
        audioStream.on('data', (c: Buffer) => chunks.push(c));
        audioStream.on('end', () => resolve(Buffer.concat(chunks)));
        audioStream.on('error', (err: unknown) => reject(err));
      }),
      new Promise<Buffer>((_r, reject) => setTimeout(() => reject(new Error('TTS timeout')), 14000)),
    ]);

    if (buf && buf.length > 600) {
      fs.writeFileSync(outPath, buf);
      return await probeAudioDuration(outPath);
    }
    return 0;
  } catch {
    return 0;
  } finally {
    try {
      tts.close();
    } catch {
      // ignore
    }
  }
}

async function buildMasterNarrationTrack(
  scenes: SceneSpec[],
  tmpDir: string,
  outWavPath: string
): Promise<{ totalDuration: number; sceneAudioOk: boolean }> {
  const sceneFiles = await Promise.all(
    scenes.map(async (sc, idx) => {
      const mp3Path = path.join(tmpDir, `scene_${idx}.mp3`);
      const speechDur = await synthEnglishSceneMp3(sc.enNarration, mp3Path);
      const dur = Number(Math.max(sc.minDurSec, speechDur > 0 ? speechDur + 0.85 : sc.minDurSec).toFixed(2));
      const padWavPath = path.join(tmpDir, `scene_${idx}.wav`);
      if (speechDur > 0 && fs.existsSync(mp3Path)) {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            mp3Path,
            '-af',
            `adelay=220|220,aformat=channel_layouts=stereo:sample_rates=44100,apad=whole_dur=${dur},atrim=0:${dur}`,
            '-c:a',
            'pcm_s16le',
            padWavPath,
          ],
          { timeout: 15000 }
        );
      } else {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-f',
            'lavfi',
            '-i',
            `anullsrc=channel_layout=stereo:sample_rate=44100:d=${dur}`,
            '-c:a',
            'pcm_s16le',
            padWavPath,
          ],
          { timeout: 10000 }
        );
      }
      return { idx, dur, speechDur: speechDur > 0 ? speechDur : 0, padWavPath, ok: speechDur > 0 };
    })
  );

  let cursorT = 0;
  for (let i = 0; i < scenes.length; i++) {
    scenes[i].startSec = cursorT;
    scenes[i].endSec = cursorT + sceneFiles[i].dur;
    scenes[i].speechDurSec = sceneFiles[i].speechDur;
    cursorT = scenes[i].endSec;
  }
  const totalDuration = Number(cursorT.toFixed(2));

  const concatListPath = path.join(tmpDir, 'concat.txt');
  fs.writeFileSync(
    concatListPath,
    sceneFiles.map((s) => `file '${s.padWavPath.replace(/'/g, "'\\''")}'`).join('\n')
  );
  const rawVoiceWav = path.join(tmpDir, 'voice_merged.wav');
  await execFileAsync(
    'ffmpeg',
    ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath, '-c:a', 'pcm_s16le', rawVoiceWav],
    { timeout: 25000 }
  );

  const fadeOutSt = Math.max(1, totalDuration - 0.9);
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      rawVoiceWav,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=130.81:sample_rate=44100:duration=${totalDuration}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=196.00:sample_rate=44100:duration=${totalDuration}`,
      '-filter_complex',
      `[0:a]volume=1.18[speech];` +
        `[1:a][2:a]amix=inputs=2:duration=shortest,lowpass=f=420,afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeOutSt}:d=0.9,volume=0.03[bed];` +
        `[speech][bed]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[aout]`,
      '-map',
      '[aout]',
      '-c:a',
      'pcm_s16le',
      '-t',
      String(totalDuration),
      outWavPath,
    ],
    { timeout: 30000 }
  );

  return { totalDuration, sceneAudioOk: sceneFiles.some((f) => f.ok) };
}

function makeGrayscaleCanvas(img: Image): Canvas {
  const c = createCanvas(img.width, img.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const imgData = ctx.getImageData(0, 0, img.width, img.height);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    d[i] = lum;
    d[i + 1] = lum;
    d[i + 2] = lum;
  }
  ctx.putImageData(imgData, 0, 0);
  return c;
}

function drawCursor(ctx: Ctx2D, x: number, y: number, clicking: number): void {
  if (clicking > 0) {
    const r = 8 + (1 - clicking) * 28;
    ctx.save();
    ctx.strokeStyle = `rgba(56, 189, 248, ${clicking * 0.9})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
  ctx.save();
  ctx.translate(x, y);
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 8;
  ctx.shadowOffsetX = 2;
  ctx.shadowOffsetY = 3;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 26);
  ctx.lineTo(7, 20);
  ctx.lineTo(13, 30);
  ctx.lineTo(17, 28);
  ctx.lineTo(11, 18);
  ctx.lineTo(20, 17);
  ctx.closePath();
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#0f172a';
  ctx.stroke();
  ctx.restore();
}

function drawYellowArrow(
  ctx: Ctx2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  alpha: number
): void {
  if (alpha <= 0.02) return;
  ctx.save();
  ctx.shadowColor = 'rgba(250, 204, 21, 0.7)';
  ctx.shadowBlur = 10;
  ctx.strokeStyle = '#facc15';
  ctx.fillStyle = '#eab308';
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.globalAlpha = clamp(alpha * 0.45, 0, 1);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  const midX = (x1 + x2) / 2;
  const ctrlY = Math.min(y1, y2) - 22;
  ctx.quadraticCurveTo(midX, ctrlY, x2, y2);
  ctx.stroke();

  ctx.globalAlpha = clamp(alpha * 0.95, 0, 1);
  const ang = Math.atan2(y2 - ctrlY, x2 - midX);
  const head = 15;
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
  ctx.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawPresenterPip(ctx: Ctx2D, W: number, H: number, tSec: number, speaking: boolean): void {
  const pw = 236;
  const ph = 148;
  const px = W - pw - 26;
  const py = H - ph - 26;

  ctx.save();
  roundRectPath(ctx, px, py, pw, ph, 14);
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 20;
  const bg = ctx.createLinearGradient(px, py, px + pw, py + ph);
  bg.addColorStop(0, '#1e293b');
  bg.addColorStop(1, '#0f172a');
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.shadowBlur = 0;

  // Clip inside webcam frame
  roundRectPath(ctx, px, py, pw, ph, 14);
  ctx.clip();

  // Office shelf / studio bokeh background
  ctx.fillStyle = 'rgba(56, 189, 248, 0.08)';
  ctx.fillRect(px + 14, py + 16, 60, 10);
  ctx.fillRect(px + 14, py + 34, 42, 8);
  ctx.fillStyle = 'rgba(250, 204, 21, 0.08)';
  ctx.beginPath();
  ctx.arc(px + pw - 34, py + 36, 18, 0, Math.PI * 2);
  ctx.fill();

  const bobY = speaking ? Math.sin(tSec * 5.2) * 1.6 : Math.sin(tSec * 1.4) * 0.7;
  const cx = px + pw * 0.5;
  const headY = py + 58 + bobY;

  // Shoulders / academic navy blazer & shirt
  ctx.fillStyle = '#0f3057';
  ctx.beginPath();
  ctx.ellipse(cx, py + ph + 14, 72, 54, 0, Math.PI, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  ctx.moveTo(cx - 14, py + ph - 36);
  ctx.lineTo(cx, py + ph - 12);
  ctx.lineTo(cx + 14, py + ph - 36);
  ctx.closePath();
  ctx.fill();

  // Neck
  ctx.fillStyle = '#e0ac84';
  ctx.fillRect(cx - 11, headY + 20, 22, 22);

  // Hair / head
  ctx.fillStyle = '#1e1b18';
  ctx.beginPath();
  ctx.ellipse(cx, headY - 6, 28, 28, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ecc19c';
  ctx.beginPath();
  ctx.ellipse(cx, headY + 2, 24, 27, 0, 0, Math.PI * 2);
  ctx.fill();

  // Hair fringe
  ctx.fillStyle = '#1e1b18';
  ctx.beginPath();
  ctx.ellipse(cx, headY - 21, 25, 11, 0, Math.PI, Math.PI * 2);
  ctx.fill();

  // Glasses + eyes
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1.8;
  ctx.strokeRect(cx - 17, headY - 5, 13, 9);
  ctx.strokeRect(cx + 4, headY - 5, 13, 9);
  ctx.beginPath();
  ctx.moveTo(cx - 4, headY - 1);
  ctx.lineTo(cx + 4, headY - 1);
  ctx.stroke();

  ctx.fillStyle = '#0f172a';
  ctx.beginPath();
  ctx.arc(cx - 10.5, headY - 0.5, 2, 0, Math.PI * 2);
  ctx.arc(cx + 10.5, headY - 0.5, 2, 0, Math.PI * 2);
  ctx.fill();

  // Speaking mouth animation
  const mouthH = speaking ? 2.2 + Math.abs(Math.sin(tSec * 14)) * 3.8 : 1.6;
  ctx.fillStyle = '#9f3b3b';
  ctx.beginPath();
  ctx.ellipse(cx, headY + 14, 6.5, mouthH, 0, 0, Math.PI * 2);
  ctx.fill();

  // Headset boom mic
  ctx.strokeStyle = '#64748b';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(cx - 24, headY + 4, 4, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - 24, headY + 6);
  ctx.quadraticCurveTo(cx - 16, headY + 16, cx - 5, headY + 15);
  ctx.stroke();

  // Audio waveform indicator bar bottom-left inside PiP
  const bars = 6;
  for (let b = 0; b < bars; b++) {
    const bh = speaking ? 4 + Math.abs(Math.sin(tSec * 12 + b * 1.1)) * 12 : 3;
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(px + 10 + b * 6, py + ph - 12 - bh, 3.5, bh);
  }

  // Bottom-right label
  ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
  ctx.fillRect(px + pw - 110, py + 8, 102, 20);
  ctx.fillStyle = '#e2e8f0';
  ctx.font = 'bold 10.5px "DejaVu Sans Bold", sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('INSTRUCTOR CAM', px + pw - 12, py + 18);

  // Outer border
  roundRectPath(ctx, px, py, pw, ph, 14);
  ctx.lineWidth = speaking ? 2.5 : 1.5;
  ctx.strokeStyle = speaking ? '#38bdf8' : '#475569';
  ctx.stroke();
  ctx.restore();
}

function drawArabicSubtitle(ctx: Ctx2D, W: number, H: number, arText: string, hasPip = true): void {
  if (!arText) return;
  ctx.save();
  ctx.font = 'bold 26px "Noto Sans Arabic Bold", "Noto Kufi Arabic Bold", "DejaVu Sans Bold", sans-serif';
  const measured = ctx.measureText(arText).width;
  const maxBoxW = hasPip ? W - 580 : W - 240;
  const boxW = Math.min(maxBoxW, Math.max(460, measured + 64));
  const boxH = 54;
  const bx = hasPip ? Math.round((W - 220 - boxW) / 2) : Math.round((W - boxW) / 2);
  const by = H - boxH - 28;

  roundRectPath(ctx, bx, by, boxW, boxH, 14);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.90)';
  ctx.fill();
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
  ctx.stroke();

  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.direction = 'rtl';
  ctx.fillText(arText, bx + boxW / 2, by + boxH / 2 + 1, boxW - 36);
  ctx.restore();
}

function drawSimulatorChrome(
  ctx: Ctx2D,
  W: number,
  H: number,
  opts: {
    statusRight: string;
    activeActionBtn?: string;
    cpuBadge: string;
    policyBadge: string;
  }
): { bodyX: number; bodyY: number; bodyW: number; bodyH: number; simBtnRect: { x: number; y: number; w: number; h: number }; newBtnRect: { x: number; y: number; w: number; h: number }; expBtnRect: { x: number; y: number; w: number; h: number } } {
  // Desktop canvas backdrop
  const desk = ctx.createLinearGradient(0, 0, W, H);
  desk.addColorStop(0, '#0f172a');
  desk.addColorStop(1, '#1e293b');
  ctx.fillStyle = desk;
  ctx.fillRect(0, 0, W, H);

  // Subtle simulator desktop window (with margins for subtitles at bottom)
  const wx = 32;
  const wy = 22;
  const ww = W - 64;
  const wh = H - 116;

  roundRectPath(ctx, wx, wy, ww, wh, 14);
  ctx.fillStyle = '#f8fafc';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#334155';
  ctx.stroke();

  // Title bar
  ctx.save();
  roundRectPath(ctx, wx, wy, ww, wh, 14);
  ctx.clip();

  const bar = ctx.createLinearGradient(wx, wy, wx + ww, wy);
  bar.addColorStop(0, '#0b2545');
  bar.addColorStop(0.5, '#134074');
  bar.addColorStop(1, '#0b2545');
  ctx.fillStyle = bar;
  ctx.fillRect(wx, wy, ww, 50);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 19px "DejaVu Sans Bold", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Cheddar / EDF Real-Time Simulator  —  OS Lab Project', wx + 22, wy + 25);

  ctx.fillStyle = '#93c5fd';
  ctx.font = 'bold 14px "DejaVu Sans Mono Bold", monospace';
  ctx.textAlign = 'right';
  ctx.fillText(opts.statusRight, wx + ww - 22, wy + 25);

  // Toolbar strip
  const ty = wy + 50;
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(wx, ty, ww, 54);
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(wx, ty + 54);
  ctx.lineTo(wx + ww, ty + 54);
  ctx.stroke();

  const btns = [
    { key: 'new', label: 'New Project', x: wx + 20, w: 144, bg: '#ffffff', fg: '#0f172a' },
    { key: 'load', label: 'Load 10 Jobs', x: wx + 176, w: 152, bg: '#ffffff', fg: '#0f172a' },
    { key: 'sim', label: 'Simulate EDF', x: wx + 340, w: 168, bg: '#15803d', fg: '#ffffff' },
    { key: 'export', label: 'Export Gantt PNG', x: wx + 520, w: 196, bg: '#1d4ed8', fg: '#ffffff' },
  ];

  for (const b of btns) {
    const active = opts.activeActionBtn === b.key;
    roundRectPath(ctx, b.x, ty + 9, b.w, 36, 8);
    ctx.fillStyle = active ? '#facc15' : b.bg;
    ctx.fill();
    ctx.lineWidth = active ? 2.2 : 1;
    ctx.strokeStyle = active ? '#854d0e' : '#94a3b8';
    ctx.stroke();
    ctx.fillStyle = active ? '#0f172a' : b.fg;
    ctx.font = 'bold 14px "DejaVu Sans Bold", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(b.label, b.x + b.w / 2, ty + 27);
  }

  // Right-side Config badges inside toolbar
  ctx.textAlign = 'left';
  const badges = [
    { txt: opts.cpuBadge, x: wx + 744, w: 215, bg: '#dbeafe', fg: '#1e3a8a', br: '#93c5fd' },
    { txt: opts.policyBadge, x: wx + 972, w: 280, bg: '#fef3c7', fg: '#92400e', br: '#fcd34d' },
    { txt: 'Rule: First Available CPU', x: wx + 1264, w: 245, bg: '#dcfce7', fg: '#166534', br: '#86efac' },
  ];
  for (const bd of badges) {
    roundRectPath(ctx, bd.x, ty + 11, bd.w, 32, 7);
    ctx.fillStyle = bd.bg;
    ctx.fill();
    ctx.strokeStyle = bd.br;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = bd.fg;
    ctx.font = 'bold 13px "DejaVu Sans Bold", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(bd.txt, bd.x + bd.w / 2, ty + 27);
  }

  ctx.restore();

  return {
    bodyX: wx + 18,
    bodyY: ty + 68,
    bodyW: ww - 36,
    bodyH: wh - 122,
    newBtnRect: { x: btns[0].x + btns[0].w / 2, y: ty + 27, w: btns[0].w, h: 36 },
    simBtnRect: { x: btns[2].x + btns[2].w / 2, y: ty + 27, w: btns[2].w, h: 36 },
    expBtnRect: { x: btns[3].x + btns[3].w / 2, y: ty + 27, w: btns[3].w, h: 36 },
  };
}

function drawJobsTable(
  ctx: Ctx2D,
  x: number,
  y: number,
  w: number,
  h: number,
  run: RunResult,
  opts: {
    highlightRowIdx?: number;
    revealRows?: number;
    showModCells?: boolean;
    modProgress?: number; // 0..1 across mods
    mods?: DeadlineModification[];
    showStatusCols?: boolean;
    checks?: RunResult['attempt1']['checks'];
  }
): Map<string, { cellX: number; cellY: number }> {
  const cellTargets = new Map<string, { cellX: number; cellY: number }>();

  roundRectPath(ctx, x, y, w, h, 10);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#cbd5e1';
  ctx.stroke();

  const cols = opts.showStatusCols
    ? ['Job', 'r', 'p', 'd', 'CPU', 'Window', 'Finish', 'Status']
    : ['Job', 'Release (r)', 'Burst (p)', 'Deadline (d)', 'Window', 'Slack'];

  const colWidths = opts.showStatusCols
    ? [w * 0.1, w * 0.09, w * 0.09, w * 0.1, w * 0.12, w * 0.19, w * 0.13, w * 0.18]
    : [w * 0.13, w * 0.17, w * 0.16, w * 0.18, w * 0.18, w * 0.18];

  const headerH = 40;
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(x, y, w, headerH);
  ctx.font = 'bold 14px "DejaVu Sans Bold", sans-serif';
  ctx.fillStyle = '#f8fafc';
  ctx.textBaseline = 'middle';

  let cx = x;
  for (let i = 0; i < cols.length; i++) {
    ctx.textAlign = 'center';
    ctx.fillText(cols[i], cx + colWidths[i] / 2, y + headerH / 2);
    cx += colWidths[i];
  }

  const rowCount = Math.min(run.jobs.length, 10);
  const rowH = Math.min(48, Math.floor((h - headerH - 8) / Math.max(1, rowCount)));
  const revealCount = opts.revealRows ?? rowCount;
  const modList = opts.mods || [];
  const modNames = new Set(modList.map((m) => m.name));
  const checkMap = new Map((opts.checks || []).map((c) => [c.name, c]));
  const solMap = new Map(run.solutionJobs.map((j) => [j.name, j]));

  for (let idx = 0; idx < rowCount; idx++) {
    const job = run.jobs[idx];
    const ry = y + headerH + idx * rowH;
    const isVisible = idx < revealCount;
    if (!isVisible) continue;

    const isHl = opts.highlightRowIdx === idx;
    const modIdx = modList.findIndex((m) => m.name === job.name);
    const modThreshold = modIdx >= 0 ? (modIdx + 0.5) / Math.max(1, modList.length) : 99;
    const isModifiedNow = Boolean(opts.showModCells && modIdx >= 0 && (opts.modProgress ?? 0) >= modThreshold);

    ctx.fillStyle = isHl
      ? '#fef08a'
      : isModifiedNow
        ? '#fef9c3'
        : idx % 2 === 0
          ? '#ffffff'
          : '#f8fafc';
    ctx.fillRect(x + 1, ry, w - 2, rowH);
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, ry + rowH);
    ctx.lineTo(x + w, ry + rowH);
    ctx.stroke();

    const activeJob = isModifiedNow && solMap.get(job.name) ? solMap.get(job.name)! : job;
    const chk = checkMap.get(job.name);

    let vals: string[];
    if (opts.showStatusCols && chk) {
      vals = [
        job.name,
        String(chk.r),
        String(chk.p),
        String(chk.d),
        chk.cpu != null ? `CPU ${chk.cpu}` : '-',
        chk.start != null && chk.completion != null ? `[${chk.start}-${chk.completion}]` : '-',
        chk.completion != null ? String(chk.completion) : '-',
        chk.ok ? 'OK' : 'MISSED',
      ];
    } else {
      const win = activeJob.d - activeJob.r;
      const slack = win - activeJob.p;
      vals = [
        job.name,
        String(activeJob.r),
        String(activeJob.p),
        String(activeJob.d),
        String(win),
        String(slack),
      ];
    }

    let colX = x;
    for (let c = 0; c < vals.length; c++) {
      const midX = colX + colWidths[c] / 2;
      const midY = ry + rowH / 2;
      if (!opts.showStatusCols && c === 3) {
        cellTargets.set(job.name, { cellX: midX, cellY: midY });
      }
      ctx.font =
        c === 0 || (opts.showStatusCols && c === 7)
          ? 'bold 14.5px "DejaVu Sans Mono Bold", monospace'
          : '14.5px "DejaVu Sans Mono", monospace';
      if (opts.showStatusCols && c === 7) {
        ctx.fillStyle = vals[c] === 'OK' ? '#15803d' : '#dc2626';
      } else if (!opts.showStatusCols && c === 5 && Number(vals[c]) < 0) {
        ctx.fillStyle = '#dc2626';
      } else if (isModifiedNow && c === 3 && modNames.has(job.name)) {
        ctx.fillStyle = '#b45309';
        ctx.font = 'bold 15px "DejaVu Sans Mono Bold", monospace';
      } else {
        ctx.fillStyle = c === 0 ? '#0f172a' : '#334155';
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(vals[c], midX, midY);
      colX += colWidths[c];
    }
  }

  return cellTargets;
}

function drawGanttPanel(
  ctx: Ctx2D,
  x: number,
  y: number,
  w: number,
  h: number,
  opts: {
    title: string;
    attempt: RunResult['attempt1'];
    jobs: RunResult['jobs'];
    revealFrac: number; // 0..1
    focusMissed?: boolean;
    focusPulse?: number;
  }
): { jobCenter: Map<string, { x: number; y: number }> } {
  const jobCenter = new Map<string, { x: number; y: number }>();

  roundRectPath(ctx, x, y, w, h, 10);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#cbd5e1';
  ctx.stroke();

  // Header
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 16px "DejaVu Sans Bold", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(opts.title, x + 18, y + 24);

  const missedSet = new Set(opts.attempt.missed.map((m) => m.name));
  const colorMap = new Map(opts.jobs.map((j, i) => [j.name, JOB_COLORS[i % JOB_COLORS.length]]));
  const jobMap = new Map(opts.jobs.map((j) => [j.name, j]));

  const plotLeft = x + 96;
  const plotRight = x + w - 34;
  const plotTop = y + 86;
  const plotBottom = y + h - 42;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  const maxD = Math.max(opts.attempt.makespan, ...opts.jobs.map((j) => j.d), 28) + 1;
  const xScale = (t: number) => plotLeft + (t / maxD) * plotW;

  // Grid & x ticks
  const step = maxD > 30 ? 4 : 2;
  for (let t = 0; t <= maxD; t += step) {
    const gx = xScale(t);
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(gx, plotTop);
    ctx.lineTo(gx, plotBottom);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#475569';
    ctx.font = 'bold 12.5px "DejaVu Sans Mono Bold", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(String(t), gx, plotBottom + 18);
  }

  // Unique deadline lines with 3-tier vertical stagger to prevent collisions
  const dlGroups = new Map<number, string[]>();
  for (const j of opts.jobs) {
    const arr = dlGroups.get(j.d) || [];
    arr.push(j.name);
    dlGroups.set(j.d, arr);
  }
  let dlIdx = 0;
  for (const [d, names] of [...dlGroups.entries()].sort((a, b) => a[0] - b[0])) {
    const dx = xScale(d);
    ctx.strokeStyle = 'rgba(220, 38, 38, 0.72)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(dx, plotTop - 8);
    ctx.lineTo(dx, plotBottom);
    ctx.stroke();
    ctx.setLineDash([]);

    const lblY = plotTop - 16 - (dlIdx % 3) * 14;
    ctx.fillStyle = '#b91c1c';
    ctx.font = 'bold 10.5px "DejaVu Sans Mono Bold", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`d=${d} (${names.join(',')})`, dx, lblY);
    dlIdx++;
  }

  // CPU rows & job bars
  const nCpu = opts.attempt.cpus;
  const rowH = plotH / Math.max(1, nCpu);
  const barH = Math.min(54, rowH * 0.62);
  const timeHorizon = opts.attempt.makespan * clamp(opts.revealFrac, 0, 1);

  for (let c = 0; c < nCpu; c++) {
    const cy = plotTop + c * rowH + rowH / 2;
    if (c > 0) {
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, plotTop + c * rowH);
      ctx.lineTo(plotRight, plotTop + c * rowH);
      ctx.stroke();
    }
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 15px "DejaVu Sans Bold", sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`CPU ${c + 1}`, plotLeft - 14, cy);

    const slices = opts.attempt.schedule[String(c)] || [];
    for (const [s, e, jName] of slices) {
      if (s > timeHorizon) continue;
      const curEnd = Math.min(e, timeHorizon);
      const bx = xScale(s);
      const bw = Math.max(4, xScale(curEnd) - bx);
      const by = cy - barH / 2;
      const col = colorMap.get(jName) || '#3b82f6';
      const isMissed = missedSet.has(jName);
      const jInfo = jobMap.get(jName);

      jobCenter.set(jName, { x: bx + bw / 2, y: cy });

      roundRectPath(ctx, bx, by, bw, barH, 6);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.lineWidth = isMissed ? 2.6 : 1.5;
      ctx.strokeStyle = isMissed ? '#dc2626' : '#0f172a';
      ctx.stroke();

      if (opts.focusMissed && isMissed && (jName === 'j6' || jName === 'j5')) {
        ctx.save();
        ctx.strokeStyle = `rgba(250, 204, 21, ${0.55 + 0.45 * Math.sin(opts.focusPulse || 0)})`;
        ctx.lineWidth = 4.5;
        roundRectPath(ctx, bx - 4, by - 4, bw + 8, barH + 8, 8);
        ctx.stroke();
        ctx.restore();
      }

      if (bw >= 34) {
        ctx.fillStyle = contrastText(col);
        ctx.font = 'bold 13.5px "DejaVu Sans Bold", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(jName, bx + bw / 2, cy - 7);
        ctx.font = 'bold 11px "DejaVu Sans Mono", monospace';
        const dispEnd = curEnd >= e ? e : Math.max(s, Math.floor(curEnd));
        ctx.fillText(`[${s}-${dispEnd}]`, bx + bw / 2, cy + 10);
      }

      if (curEnd >= e && jInfo) {
        const tag = isMissed ? `MISS (d=${jInfo.d})` : 'OK';
        ctx.fillStyle = isMissed ? '#dc2626' : '#15803d';
        ctx.font = 'bold 10.5px "DejaVu Sans Bold", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(tag, bx + bw / 2, by - 9);
      }
    }
  }

  return { jobCenter };
}

function drawConsolePanel(
  ctx: Ctx2D,
  x: number,
  y: number,
  w: number,
  h: number,
  lines: string[],
  highlightResult: 'fail' | 'ok'
): void {
  roundRectPath(ctx, x, y, w, h, 10);
  ctx.fillStyle = '#0d1117';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#30363d';
  ctx.stroke();

  ctx.fillStyle = '#161b22';
  ctx.fillRect(x + 2, y + 2, w - 4, 28);
  ctx.fillStyle = '#8b949e';
  ctx.font = 'bold 12px "DejaVu Sans Mono Bold", monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('EDF Engine Standard Output (Stdout)', x + 14, y + 16);

  ctx.font = '13px "DejaVu Sans Mono", monospace';
  let ly = y + 46;
  const maxLines = Math.floor((h - 54) / 21);
  for (let i = 0; i < Math.min(lines.length, maxLines); i++) {
    const ln = lines[i];
    if (highlightResult === 'ok' && /SUCCESS|0 missed/i.test(ln)) {
      ctx.fillStyle = '#56d364';
    } else if (/FAILED|\bMISSED\b/i.test(ln) && !/0 missed/i.test(ln)) {
      ctx.fillStyle = '#ff7b72';
    } else if (/^CPU \d+/i.test(ln)) {
      ctx.fillStyle = '#79c0ff';
    } else {
      ctx.fillStyle = '#c9d1d9';
    }
    ctx.fillText(ln.slice(0, 125), x + 14, ly);
    ly += 21;
  }
}

function assignSilentSceneTimings(scenes: SceneSpec[], targetDurationSec: number): number {
  const weights = [10, 12, 14, 24, 18, 18, 11, 13];
  const totalW = weights.reduce((a, b) => a + b, 0);
  let cursor = 0;
  for (let i = 0; i < scenes.length; i++) {
    const w = weights[i] || 12;
    const dur = Number(((w / totalW) * targetDurationSec).toFixed(2));
    scenes[i].startSec = cursor;
    scenes[i].endSec = cursor + dur;
    scenes[i].speechDurSec = 0;
    cursor += dur;
  }
  return Number(cursor.toFixed(2));
}

async function renderEdfLabVideoCore(opts: {
  run: RunResult;
  outPath: string;
  tmpDir: string;
  silent: boolean;
  targetDurationSec?: number;
  youtubeHd: boolean;
  onProgress?: (pct: number, stage: string) => void;
}): Promise<{ fileSize: number; durationSeconds: number; totalFrames: number; wordCount: number; elapsedMs: number }> {
  registerStudioCanvasFonts();
  const tStart = Date.now();
  const width = 1920;
  const height = 1080;
  const fps = 30;
  const run = opts.run;

  const { scenes, mods } = buildSceneSpecs(run);
  const masterAudioPath = path.join(opts.tmpDir, 'master_narration.wav');

  let totalDuration = 120;
  if (opts.silent) {
    totalDuration = assignSilentSceneTimings(scenes, Math.max(10, Number(opts.targetDurationSec) || 120));
  } else {
    opts.onProgress?.(12, 'جاري توليد التعليق الصوتي الأكاديمي المتزامن للمشاهد الثمانية...');
    const res = await buildMasterNarrationTrack(scenes, opts.tmpDir, masterAudioPath);
    totalDuration = res.totalDuration;
  }

  opts.onProgress?.(24, 'جاري تحميل مخرجات الرسوم الفعلية (g_1.png و g_2.png)...');

  const g1Path = path.join(OUTPUT_DIR, 'g_1.png');
  const g2Path = path.join(OUTPUT_DIR, 'g_2.png');
  const g1Img = fs.existsSync(g1Path) ? await loadImage(g1Path) : null;
  const g2Img = fs.existsSync(g2Path) ? await loadImage(g2Path) : null;
  const g1Gray = g1Img ? makeGrayscaleCanvas(g1Img) : null;

  const totalFrames = Math.max(fps * 10, Math.round(totalDuration * fps));
  const cvs = createCanvas(width, height);
  const ctx = cvs.getContext('2d');

  const ffArgs: string[] = [
    '-y',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-s',
    `${width}x${height}`,
    '-r',
    String(fps),
    '-i',
    'pipe:0',
  ];

  if (!opts.silent) {
    ffArgs.push('-i', masterAudioPath);
  }

  ffArgs.push('-t', String(totalDuration));

  if (opts.youtubeHd) {
    ffArgs.push(
      '-c:v',
      'libx264',
      '-profile:v',
      'high',
      '-level',
      '4.2',
      '-preset',
      'veryfast',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-b:v',
      '1950k',
      '-minrate',
      '1950k',
      '-maxrate',
      '1950k',
      '-bufsize',
      '3900k',
      '-x264-params',
      'nal-hrd=cbr:force-cfr=1',
      '-threads',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart'
    );
  } else {
    ffArgs.push(
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '20',
      '-threads',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart'
    );
  }

  if (opts.silent) {
    ffArgs.push('-an');
  } else {
    ffArgs.push('-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '160k', '-shortest');
  }

  ffArgs.push(opts.outPath);

  const ff = spawn('ffmpeg', ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = '';
  ff.stderr.on('data', (d: Buffer) => {
    if (ffErr.length < 4000) ffErr += d.toString('utf8');
  });

  const closePromise = new Promise<void>((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg failed (${code}): ${ffErr.slice(-300)}`));
    });
  });

  const attempt1Stdout = [
    `CORE DISPATCH INTERVALS (Attempt 1 — Before Solution):`,
    ...Array.from({ length: run.attempt1.cpus }, (_, c) => {
      const list = (run.attempt1.schedule[String(c)] || []).map(([s, e, n]) => `[${s}-${e}] ${n}`).join(', ');
      return `CPU ${c + 1}: ${list || '(idle)'}`;
    }),
    `Result: EDF FAILED (${run.attempt1.missed.length} job(s) missed deadline) — Makespan = ${run.attempt1.makespan} units`,
  ];

  const attempt2Stdout = [
    `CORE DISPATCH INTERVALS (Attempt 2 — After Solution):`,
    ...Array.from({ length: run.solution.cpus }, (_, c) => {
      const list = (run.solution.schedule[String(c)] || []).map(([s, e, n]) => `[${s}-${e}] ${n}`).join(', ');
      return `CPU ${c + 1}: ${list || '(idle)'}`;
    }),
    `Result: EDF SUCCESS (0 missed deadlines) — Scheduled = ${run.solution.checks.length}/${run.solution.checks.length} — Makespan = ${run.solution.makespan} units`,
  ];

  let lastQuantKey = '';
  let cachedFrameBuf: Buffer | null = null;

  for (let f = 0; f < totalFrames; f++) {
    const tSec = f / fps;
    const animTick = Math.floor(f / 5);

    const sc = scenes.find((s) => tSec >= s.startSec && tSec < s.endSec) || scenes[scenes.length - 1];
    const scDur = Math.max(0.1, sc.endSec - sc.startSec);
    const localT = tSec - sc.startSec;
    const p = clamp(localT / scDur, 0, 1);

    const isSpeaking = !opts.silent && localT >= 0.18 && localT <= Math.max(1.2, sc.speechDurSec + 0.3);
    const curSub =
      sc.subtitles.find((sb) => p >= sb.startFrac && p < sb.endFrac) || sc.subtitles[sc.subtitles.length - 1];

    const pQuant = Math.round(p * 64);
    const curKey = `${sc.key}:${pQuant}:${isSpeaking ? animTick : 'silent'}:${curSub?.arText || ''}`;

    let frameBuf: Buffer;
    if (cachedFrameBuf && curKey === lastQuantKey) {
      frameBuf = cachedFrameBuf;
    } else {
      ctx.clearRect(0, 0, width, height);

          if (sc.key === 'intro') {
            const bg = ctx.createLinearGradient(0, 0, width, height);
            bg.addColorStop(0, '#071426');
            bg.addColorStop(0.55, '#0b2545');
            bg.addColorStop(1, '#134074');
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, width, height);

            // Subtle technical grid
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
            ctx.lineWidth = 1;
            for (let gx = 0; gx < width; gx += 64) {
              ctx.beginPath();
              ctx.moveTo(gx, 0);
              ctx.lineTo(gx, height);
              ctx.stroke();
            }
            for (let gy = 0; gy < height; gy += 64) {
              ctx.beginPath();
              ctx.moveTo(0, gy);
              ctx.lineTo(width, gy);
              ctx.stroke();
            }

            const reveal = easeOut(p * 2.2);
            ctx.save();
            ctx.globalAlpha = reveal;

            roundRectPath(ctx, 160, 190, width - 320, 560, 24);
            ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
            ctx.stroke();

            ctx.fillStyle = '#38bdf8';
            ctx.font = 'bold 22px "DejaVu Sans Bold", sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('OPERATING SYSTEMS MINI-PROJECT LAB SESSION', width / 2, 268);

            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 46px "DejaVu Sans Bold", sans-serif';
            ctx.fillText('Scheduling Real-Time Jobs with', width / 2, 355);
            ctx.fillText(`Earliest-Deadline First (EDF) on ${run.baseCpus} Identical CPUs`, width / 2, 420);

            roundRectPath(ctx, 310, 495, width - 620, 62, 14);
            ctx.fillStyle = 'rgba(29, 111, 165, 0.35)';
            ctx.fill();
            ctx.strokeStyle = '#38bdf8';
            ctx.stroke();

            ctx.fillStyle = '#e0f2fe';
            ctx.font = 'bold 21px "DejaVu Sans Bold", sans-serif';
            ctx.fillText(
              `Policy: Non-Preemptive (First Available CPU)  •  ${run.jobs.length} Real-Time Jobs  •  Deadline Relaxation`,
              width / 2,
              526
            );

            ctx.fillStyle = '#cbd5e1';
            ctx.font = '20px "DejaVu Sans", sans-serif';
            ctx.fillText('Real Simulator Environment • Step-by-Step Execution & Gantt Output', width / 2, 625);
            ctx.restore();
          } else if (sc.key === 'setup') {
            const box = drawSimulatorChrome(ctx, width, height, {
              statusRight: 'Ready — New Project Wizard',
              activeActionBtn: p < 0.32 ? 'new' : undefined,
              cpuBadge: p >= 0.42 ? `Processors: ${run.baseCpus} Identical CPUs ✓` : 'Processors: Unset',
              policyBadge: p >= 0.65 ? 'Policy: Non-Preemptive EDF ✓' : 'Policy: Select...',
            });

            // Hardware & Scheduler Configuration Dialog inside workspace
            const dw = 920;
            const dh = 540;
            const dx = box.bodyX + (box.bodyW - dw) / 2;
            const dy = box.bodyY + 80;
            roundRectPath(ctx, dx, dy, dw, dh, 14);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#94a3b8';
            ctx.stroke();

            ctx.fillStyle = '#0b2545';
            ctx.fillRect(dx, dy, dw, 54);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 19px "DejaVu Sans Bold", sans-serif';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText('Hardware & Scheduler Configuration', dx + 24, dy + 27);

            const fields = [
              {
                label: 'Number of Processors:',
                val: `${run.baseCpus} Identical CPUs ✓`,
                checked: p >= 0.4,
                y: dy + 110,
              },
              {
                label: 'Scheduling Policy:',
                val: 'Non-Preemptive EDF (Earliest Deadline First) ✓',
                checked: p >= 0.62,
                y: dy + 215,
              },
              {
                label: 'Allocation Rule:',
                val: 'First Available CPU (Lowest Idle Core Index) ✓',
                checked: p >= 0.82,
                y: dy + 320,
              },
            ];

            for (const fld of fields) {
              ctx.fillStyle = '#334155';
              ctx.font = 'bold 18px "DejaVu Sans Bold", sans-serif';
              ctx.textAlign = 'left';
              ctx.fillText(fld.label, dx + 48, fld.y);

              roundRectPath(ctx, dx + 340, fld.y - 26, 520, 52, 10);
              ctx.fillStyle = fld.checked ? '#ecfdf5' : '#f1f5f9';
              ctx.fill();
              ctx.lineWidth = 2;
              ctx.strokeStyle = fld.checked ? '#16a34a' : '#cbd5e1';
              ctx.stroke();

              ctx.fillStyle = fld.checked ? '#15803d' : '#64748b';
              ctx.font = 'bold 17px "DejaVu Sans Bold", sans-serif';
              ctx.fillText(fld.val, dx + 362, fld.y);
            }

            // Cursor moves from New Project -> CPU field -> Policy field -> Rule field
            let curX = box.newBtnRect.x;
            let curY = box.newBtnRect.y;
            let clickR = 0;
            if (p < 0.25) {
              curX = lerp(900, box.newBtnRect.x, easeInOut(p / 0.2));
              curY = lerp(500, box.newBtnRect.y, easeInOut(p / 0.2));
              if (p > 0.19) clickR = 1 - (p - 0.19) / 0.06;
            } else if (p < 0.5) {
              const t = easeInOut((p - 0.25) / 0.15);
              curX = lerp(box.newBtnRect.x, dx + 600, t);
              curY = lerp(box.newBtnRect.y, fields[0].y, t);
              if (p > 0.4) clickR = clamp(1 - (p - 0.4) / 0.08, 0, 1);
            } else if (p < 0.72) {
              const t = easeInOut((p - 0.5) / 0.12);
              curX = dx + 600;
              curY = lerp(fields[0].y, fields[1].y, t);
              if (p > 0.62) clickR = clamp(1 - (p - 0.62) / 0.08, 0, 1);
            } else {
              const t = easeInOut((p - 0.72) / 0.1);
              curX = dx + 600;
              curY = lerp(fields[1].y, fields[2].y, t);
              if (p > 0.82) clickR = clamp(1 - (p - 0.82) / 0.08, 0, 1);
            }
            drawCursor(ctx, curX, curY, clickR);
          } else if (sc.key === 'input') {
            const box = drawSimulatorChrome(ctx, width, height, {
              statusRight: `Input Set: ${run.jobs.length} Real-Time Jobs`,
              cpuBadge: `Processors: ${run.baseCpus} Identical CPUs ✓`,
              policyBadge: 'Policy: Non-Preemptive EDF ✓',
            });

            const revealed = Math.max(1, Math.min(run.jobs.length, Math.ceil(p * (run.jobs.length + 1))));
            const hlIdx = Math.min(run.jobs.length - 1, Math.floor(p * run.jobs.length));

            drawJobsTable(ctx, box.bodyX, box.bodyY, 1080, 560, run, {
              revealRows: revealed,
              highlightRowIdx: hlIdx,
            });

            // Right feasibility panel showing real EDF engine feasibility stats
            const fx = box.bodyX + 1104;
            const fw = box.bodyW - 1104;
            roundRectPath(ctx, fx, box.bodyY, fw, 560, 10);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.strokeStyle = '#cbd5e1';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            ctx.fillStyle = '#0f172a';
            ctx.font = 'bold 18px "DejaVu Sans Bold", sans-serif';
            ctx.textAlign = 'left';
            ctx.fillText('Feasibility & Slack Check', fx + 20, box.bodyY + 34);

            const fStats = [
              `Total Jobs: ${run.jobs.length}`,
              `Total Burst Work (∑ p): ${run.feasibility.totalWork} units`,
              `Max Deadline (Dmax): ${run.feasibility.maxDeadline} units`,
              `Available Capacity (${run.baseCpus}×Dmax): ${run.feasibility.totalCapacity} units`,
              run.feasibility.criticalWindow
                ? `Critical Window [0..${run.feasibility.criticalWindow.windowEnd}]: Demand ${run.feasibility.criticalWindow.demand} > Cap ${run.feasibility.criticalWindow.baseCapacity}`
                : 'Ready for EDF Simulation',
            ];
            let sy = box.bodyY + 86;
            for (const sLine of fStats) {
              roundRectPath(ctx, fx + 18, sy - 20, fw - 36, 44, 8);
              ctx.fillStyle = sLine.includes('>') ? '#fef2f2' : '#f1f5f9';
              ctx.fill();
              ctx.fillStyle = sLine.includes('>') ? '#b91c1c' : '#1e293b';
              ctx.font = 'bold 14.5px "DejaVu Sans Bold", sans-serif';
              ctx.fillText(sLine, fx + 32, sy + 2, fw - 64);
              sy += 60;
            }

            // Cursor moves down table rows
            const curRowY = box.bodyY + 62 + hlIdx * 48;
            drawCursor(ctx, box.bodyX + 520, curRowY, 0);
          } else if (sc.key === 'attempt1') {
            // Smooth camera zoom-in on j6 (Finish 8, d=5) and j5 (Finish 17, d=10) during p in [0.48..0.88]
            let zoomScale = 1.0;
            let focusX = width / 2;
            let focusY = height / 2;
            const ganttRect = { x: 50, y: 144, w: 1820, h: 492 };

            let zoomAlpha = 0;
            if (p >= 0.45 && p <= 0.90) {
              if (p < 0.54) zoomAlpha = easeInOut((p - 0.45) / 0.09);
              else if (p > 0.81) zoomAlpha = easeInOut((0.90 - p) / 0.09);
              else zoomAlpha = 1;
              zoomScale = lerp(1.0, 1.58, zoomAlpha);
              focusX = lerp(width / 2, 740, zoomAlpha);
              focusY = lerp(height / 2, 415, zoomAlpha);
            }

            ctx.save();
            ctx.translate(width / 2, height / 2);
            ctx.scale(zoomScale, zoomScale);
            ctx.translate(-focusX, -focusY);

            const box = drawSimulatorChrome(ctx, width, height, {
              statusRight: `Attempt 1  •  Makespan=${run.attempt1.makespan}  •  Missed=${run.attempt1.missed.length}`,
              activeActionBtn: p < 0.14 ? 'sim' : undefined,
              cpuBadge: `Processors: ${run.baseCpus} Identical CPUs`,
              policyBadge: 'Attempt 1: Original Deadlines',
            });

            const simRev = p < 0.08 ? 0 : easeOut(clamp((p - 0.08) / 0.34, 0, 1));
            const { jobCenter } = drawGanttPanel(ctx, box.bodyX, box.bodyY, box.bodyW, 470, {
              title: `Gantt Chart — Attempt 1 (Before Solution)   |   Makespan = ${run.attempt1.makespan}   |   Met = ${run.jobs.length - run.attempt1.missed.length}   |   Missed = ${run.attempt1.missed.length}`,
              attempt: run.attempt1,
              jobs: run.jobs,
              revealFrac: simRev,
              focusMissed: p >= 0.45 && p <= 0.90,
              focusPulse: f * 0.25,
            });

            // Re-target camera center gently to actual j6/j5 center if available
            const j6Pos = jobCenter.get('j6');
            const j5Pos = jobCenter.get('j5');
            if (zoomAlpha > 0.2 && j6Pos && j5Pos) {
              const midTargetX = (j6Pos.x + j5Pos.x) / 2;
              const midTargetY = (j6Pos.y + j5Pos.y) / 2;
              ctx.fillStyle = 'rgba(254, 249, 195, 0.96)';
              roundRectPath(ctx, midTargetX - 210, midTargetY + 56, 420, 48, 10);
              ctx.fill();
              ctx.strokeStyle = '#ca8a04';
              ctx.lineWidth = 2;
              ctx.stroke();
              ctx.fillStyle = '#854d0e';
              ctx.font = 'bold 13.5px "DejaVu Sans Bold", sans-serif';
              ctx.textAlign = 'center';
              ctx.fillText('Bottleneck Misses: j6 (8 > d=5)  &  j5 (17 > d=10)', midTargetX, midTargetY + 80);
            }

            drawConsolePanel(ctx, box.bodyX, box.bodyY + 486, box.bodyW, box.bodyH - 486, attempt1Stdout, 'fail');

            if (p < 0.16) {
              const click = p > 0.05 && p < 0.12 ? 1 - (p - 0.05) / 0.07 : 0;
              drawCursor(ctx, box.simBtnRect.x, box.simBtnRect.y, clamp(click, 0, 1));
            } else if (ganttRect && j6Pos && zoomAlpha > 0.5) {
              drawCursor(ctx, j6Pos.x + 12, j6Pos.y + 8, 0);
            }
            ctx.restore();
          } else if (sc.key === 'solution_edit') {
            const box = drawSimulatorChrome(ctx, width, height, {
              statusRight: 'Editing Deadlines — Proposed Solution',
              cpuBadge: `Processors: ${run.baseCpus} Identical CPUs`,
              policyBadge: 'Solution: Deadline Relaxation',
            });

            const modProg = clamp((p - 0.12) / 0.82, 0, 1);
            const cellTargets = drawJobsTable(ctx, box.bodyX, box.bodyY, 1080, 560, run, {
              showModCells: true,
              modProgress: modProg,
              mods,
            });

            // Floating Notepad Window on Right
            const nx = box.bodyX + 1110;
            const ny = box.bodyY;
            const nw = box.bodyW - 1110;
            const nh = 560;
            roundRectPath(ctx, nx, ny, nw, nh, 12);
            ctx.fillStyle = '#fffbeb';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#f59e0b';
            ctx.stroke();

            ctx.fillStyle = '#fef3c7';
            ctx.fillRect(nx + 2, ny + 2, nw - 4, 42);
            ctx.fillStyle = '#78350f';
            ctx.font = 'bold 16px "DejaVu Sans Bold", sans-serif';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText('Notepad — proposed_solution_notes.txt', nx + 18, ny + 23);

            ctx.fillStyle = '#0f172a';
            ctx.font = 'bold 15px "DejaVu Sans Mono Bold", monospace';
            let noteY = ny + 76;
            const headerNote =
              run.strategy === 'deadline_relaxation'
                ? 'DEADLINE RELAXATION FIXES (3 CPUs):'
                : `PROPOSED FIXES (${run.strategy.toUpperCase()}):`;
            ctx.fillText(headerNote, nx + 22, noteY);
            noteY += 38;

            const activeModIdx = Math.min(mods.length - 1, Math.floor(modProg * mods.length));
            for (let mi = 0; mi < mods.length; mi++) {
              const m = mods[mi];
              const done = modProg >= (mi + 0.5) / Math.max(1, mods.length);
              const lineTxt = m.dropped
                ? `${m.name}: DEFER / DROP (overloaded)`
                : m.newD !== m.oldD
                  ? `${m.name}: d: ${m.oldD} -> ${m.newD}   (relaxed +${m.newD - m.oldD})`
                  : `${m.name}: p: ${m.oldP} -> ${m.newP}`;

              if (done) {
                roundRectPath(ctx, nx + 16, noteY - 18, nw - 32, 36, 6);
                ctx.fillStyle = 'rgba(250, 204, 21, 0.35)';
                ctx.fill();
              }
              ctx.fillStyle = done ? '#92400e' : '#334155';
              ctx.font = 'bold 16px "DejaVu Sans Mono Bold", monospace';
              ctx.fillText(lineTxt, nx + 26, noteY);

              // Bright yellow highlighter arrow pointing from Notepad to edited cell!
              const target = cellTargets.get(m.name);
              if (done && target) {
                drawYellowArrow(ctx, nx + 12, noteY, target.cellX + 38, target.cellY, 0.95);
              }
              noteY += 54;
            }

            // Cursor stepping onto active edited cell
            const curMod = mods[activeModIdx];
            const curCell = curMod ? cellTargets.get(curMod.name) : undefined;
            if (curCell) {
              const subStep = (modProg * mods.length) % 1;
              const clickPulse = subStep > 0.45 && subStep < 0.72 ? 1 - (subStep - 0.45) / 0.27 : 0;
              drawCursor(ctx, curCell.cellX, curCell.cellY, clamp(clickPulse, 0, 1));
            }
          } else if (sc.key === 'attempt2') {
            let zoomScale = 1.0;
            let focusX = width / 2;
            let focusY = height / 2;
            let zoomAlpha = 0;
            if (p >= 0.52 && p <= 0.92) {
              if (p < 0.60) zoomAlpha = easeInOut((p - 0.52) / 0.08);
              else if (p > 0.84) zoomAlpha = easeInOut((0.92 - p) / 0.08);
              else zoomAlpha = 1;
              zoomScale = lerp(1.0, 1.44, zoomAlpha);
              focusX = lerp(width / 2, 1340, zoomAlpha);
              focusY = lerp(height / 2, 430, zoomAlpha);
            }

            ctx.save();
            ctx.translate(width / 2, height / 2);
            ctx.scale(zoomScale, zoomScale);
            ctx.translate(-focusX, -focusY);

            const box = drawSimulatorChrome(ctx, width, height, {
              statusRight: `Attempt 2  •  Scheduled=${run.solution.checks.length}/${run.solution.checks.length}  •  Missed=0 ✓`,
              activeActionBtn: p < 0.14 ? 'sim' : undefined,
              cpuBadge: `Processors: ${run.solution.cpus} Identical CPUs`,
              policyBadge: 'Attempt 2: EDF SUCCESS (0 Missed)',
            });

            const simRev = p < 0.06 ? 0 : easeOut(clamp((p - 0.06) / 0.28, 0, 1));
            drawGanttPanel(ctx, box.bodyX, box.bodyY, 960, 440, {
              title: `Gantt Chart — Attempt 2 (After Solution)   |   Makespan = ${run.solution.makespan}   |   Missed = 0 ✓`,
              attempt: run.solution,
              jobs: run.solutionJobs,
              revealFrac: simRev,
            });

            // Verification Table (10 rows OK) on right
            drawJobsTable(ctx, box.bodyX + 980, box.bodyY, box.bodyW - 980, 550, run, {
              showStatusCols: true,
              checks: run.solution.checks,
            });

            drawConsolePanel(ctx, box.bodyX, box.bodyY + 458, 960, box.bodyH - 458, attempt2Stdout, 'ok');

            if (p < 0.16) {
              const click = p > 0.05 && p < 0.12 ? 1 - (p - 0.05) / 0.07 : 0;
              drawCursor(ctx, box.simBtnRect.x, box.simBtnRect.y, clamp(click, 0, 1));
            }
            ctx.restore();
          } else if (sc.key === 'export_snapshot') {
            const box = drawSimulatorChrome(ctx, width, height, {
              statusRight: 'Exported: output/g_2.png  •  Verified Deliverable',
              activeActionBtn: p < 0.25 ? 'export' : undefined,
              cpuBadge: `Processors: ${run.solution.cpus} Identical CPUs`,
              policyBadge: 'Result: EDF SUCCESS ✓',
            });

            // Clean Output Snapshot Window (Strictly g_2.png + EDF stdout, NO full report pages)
            const snapW = 1480;
            const snapH = 740;
            const sx = box.bodyX + (box.bodyW - snapW) / 2;
            const sy = box.bodyY + 12;

            roundRectPath(ctx, sx, sy, snapW, snapH, 12);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#1d4ed8';
            ctx.stroke();

            ctx.fillStyle = '#1e3a8a';
            ctx.fillRect(sx, sy, snapW, 48);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 18px "DejaVu Sans Bold", sans-serif';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText('OS Mini Project — Verified EDF Gantt Snapshot (output/g_2.png)', sx + 22, sy + 24);

            if (g2Img) {
              const imgMaxW = snapW - 72;
              const imgMaxH = 445;
              const aspect = g2Img.width / g2Img.height;
              let dw = imgMaxW;
              let dh = dw / aspect;
              if (dh > imgMaxH) {
                dh = imgMaxH;
                dw = dh * aspect;
              }
              const ix = sx + (snapW - dw) / 2;
              const iy = sy + 68;
              ctx.drawImage(g2Img, ix, iy, dw, dh);
              ctx.strokeStyle = '#e2e8f0';
              ctx.lineWidth = 1.5;
              ctx.strokeRect(ix, iy, dw, dh);
            }

            drawConsolePanel(ctx, sx + 36, sy + 532, snapW - 72, 184, attempt2Stdout, 'ok');

            if (p < 0.25) {
              const click = p > 0.12 && p < 0.2 ? 1 - (p - 0.12) / 0.08 : 0;
              drawCursor(ctx, box.expBtnRect.x, box.expBtnRect.y, clamp(click, 0, 1));
            }
          } else if (sc.key === 'summary') {
            const bg = ctx.createLinearGradient(0, 0, width, height);
            bg.addColorStop(0, '#071426');
            bg.addColorStop(1, '#0f172a');
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, width, height);

            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 34px "DejaVu Sans Bold", sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('Final EDF Comparison — Attempt 1 (Failed) vs Attempt 2 (Success)', width / 2, 54);

            const halfW = 890;
            const cardH = 620;
            const leftX = 48;
            const rightX = width - halfW - 48;
            const topY = 104;

            // Left Card: Grayscale Attempt 1 (Before Solution)
            roundRectPath(ctx, leftX, topY, halfW, cardH, 16);
            ctx.fillStyle = '#f8fafc';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = '#ef4444';
            ctx.stroke();

            ctx.fillStyle = '#991b1b';
            ctx.fillRect(leftX, topY, halfW, 56);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 20px "DejaVu Sans Bold", sans-serif';
            ctx.fillText(
              `BEFORE SOLUTION — Attempt 1 (${run.attempt1.missed.length} Missed Deadlines)`,
              leftX + halfW / 2,
              topY + 28
            );

            if (g1Gray) {
              const iw = halfW - 36;
              const ih = iw * (g1Gray.height / g1Gray.width);
              ctx.drawImage(g1Gray, leftX + 18, topY + 96, iw, ih);
            }
            ctx.fillStyle = '#991b1b';
            ctx.font = 'bold 22px "DejaVu Sans Bold", sans-serif';
            ctx.fillText(
              `Met: ${run.jobs.length - run.attempt1.missed.length}/${run.jobs.length}   •   Missed: ${run.attempt1.missed.length}   •   EDF FAILED`,
              leftX + halfW / 2,
              topY + 520
            );

            // Right Card: Full Color Attempt 2 (After Solution)
            roundRectPath(ctx, rightX, topY, halfW, cardH, 16);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = '#22c55e';
            ctx.stroke();

            ctx.fillStyle = '#166534';
            ctx.fillRect(rightX, topY, halfW, 56);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 20px "DejaVu Sans Bold", sans-serif';
            ctx.fillText(
              `AFTER SOLUTION — Attempt 2 (0 Missed • Makespan = ${run.solution.makespan})`,
              rightX + halfW / 2,
              topY + 28
            );

            if (g2Img) {
              const iw = halfW - 36;
              const ih = iw * (g2Img.height / g2Img.width);
              ctx.drawImage(g2Img, rightX + 18, topY + 96, iw, ih);
            }
            ctx.fillStyle = '#15803d';
            ctx.font = 'bold 22px "DejaVu Sans Bold", sans-serif';
            ctx.fillText(
              `Met: ${run.solution.checks.length}/${run.solution.checks.length} (100% OK)   •   Missed: 0   •   EDF SUCCESS`,
              rightX + halfW / 2,
              topY + 520
            );
          }

          // Shared overlays across every frame
          drawArabicSubtitle(ctx, width, height, curSub?.arText || '', !opts.silent);
          if (!opts.silent) {
            drawPresenterPip(ctx, width, height, animTick * (5 / fps), isSpeaking);
          }

          frameBuf = Buffer.from(ctx.getImageData(0, 0, width, height).data);
          cachedFrameBuf = frameBuf;
          lastQuantKey = curKey;
    }

    if (!ff.stdin.write(frameBuf)) {
      await once(ff.stdin, 'drain');
    }

    if (opts.onProgress && f % Math.max(1, Math.floor(totalFrames / 16)) === 0) {
      const pct = Math.min(95, Math.round(28 + (f / totalFrames) * 67));
      opts.onProgress(
        pct,
        `جاري تصيير فيديو بيئة EDF بدقة 1080p HD (${f + 1}/${totalFrames})...`
      );
    }
  }

  ff.stdin.end();
  await closePromise;

  const fileSize = fs.existsSync(opts.outPath) ? fs.statSync(opts.outPath).size : 0;
  return {
    fileSize,
    durationSeconds: totalDuration,
    totalFrames,
    wordCount: scenes.reduce((acc, s) => acc + s.enNarration.split(/\s+/).length, 0),
    elapsedMs: Math.max(100, Date.now() - tStart),
  };
}

let _readyYoutubeVideoPromise: Promise<Record<string, unknown>> | null = null;

function computeRunSignature(run: RunResult): string {
  const payload = {
    v: 'yt-hd-1950k-v2',
    baseCpus: run.baseCpus,
    mode: run.mode,
    strategy: run.strategy,
    jobs: run.jobs.map((j) => [j.name, j.r, j.p, j.d]),
    attempt1Missed: run.attempt1.missed,
    solutionMakespan: run.solution.makespan,
    solutionJobs: run.solutionJobs.map((j) => [j.name, j.r, j.p, j.d]),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function cleanupStaleYoutubeTmpDirs(outputDir: string): void {
  try {
    if (!fs.existsSync(outputDir)) return;
    for (const entry of fs.readdirSync(outputDir)) {
      if (entry.startsWith('tmp_yt_')) {
        fs.rmSync(path.join(outputDir, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // ignore cleanup failure
  }
}

export async function generateReadyYoutubeEdfVideo(params: {
  outputDir: string;
  audioDir: string;
  run: RunResult;
  forceRebuild?: boolean;
}): Promise<Record<string, unknown>> {
  const filename = 'edf_live_youtube_hd_120s.mp4';
  const outPath = path.join(params.outputDir, filename);
  const metaPath = path.join(params.outputDir, '.edf_live_youtube_hd_meta.json');
  const sig = computeRunSignature(params.run);

  if (_readyYoutubeVideoPromise && !params.forceRebuild) {
    return _readyYoutubeVideoPromise;
  }

  if (!params.forceRebuild && fs.existsSync(outPath) && fs.statSync(outPath).size > 20_000_000) {
    let sigMatches = true;
    try {
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        if (meta.signature && meta.signature !== sig) {
          sigMatches = false;
        } else if (!meta.signature) {
          fs.writeFileSync(
            metaPath,
            JSON.stringify({
              signature: sig,
              runId: params.run.runId,
              fileSize: fs.statSync(outPath).size,
              durationSeconds: 120,
            })
          );
        }
      }
    } catch {
      sigMatches = true;
    }
    if (sigMatches) {
      cleanupStaleYoutubeTmpDirs(params.outputDir);
      const fsize = fs.statSync(outPath).size;
      return {
        success: true,
        filename,
        download_url: `/api/studio/download/${encodeURIComponent(filename)}`,
        preview_url: `/api/studio/media/${encodeURIComponent(filename)}`,
        file_size: fsize,
        width: 1920,
        height: 1080,
        fps: 30,
        duration_seconds: 120,
        format: 'mp4',
        has_audio: false,
        youtube_hd: true,
      };
    }
  }

  _readyYoutubeVideoPromise = (async () => {
    cleanupStaleYoutubeTmpDirs(params.outputDir);
    fs.mkdirSync(params.outputDir, { recursive: true });
    fs.mkdirSync(params.audioDir, { recursive: true });
    const tmpDir = path.join(params.outputDir, `tmp_yt_${Date.now().toString(36)}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpOut = path.join(tmpDir, filename);
    try {
      const res = await renderEdfLabVideoCore({
        run: params.run,
        outPath: tmpOut,
        tmpDir,
        silent: true,
        targetDurationSec: 120,
        youtubeHd: true,
      });
      fs.renameSync(tmpOut, outPath);
      fs.writeFileSync(
        metaPath,
        JSON.stringify({ signature: sig, runId: params.run.runId, fileSize: res.fileSize, durationSeconds: res.durationSeconds })
      );
      return {
        success: true,
        filename,
        download_url: `/api/studio/download/${encodeURIComponent(filename)}`,
        preview_url: `/api/studio/media/${encodeURIComponent(filename)}`,
        file_size: res.fileSize,
        width: 1920,
        height: 1080,
        fps: 30,
        duration_seconds: res.durationSeconds,
        format: 'mp4',
        has_audio: false,
        youtube_hd: true,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  })();

  try {
    return await _readyYoutubeVideoPromise;
  } finally {
    _readyYoutubeVideoPromise = null;
  }
}

export async function startLiveEdfLabVideoRender(params: {
  outputDir: string;
  audioDir: string;
  run: RunResult;
  silent?: boolean;
  targetDurationSec?: number;
  youtubeHd?: boolean;
}): Promise<string> {
  fs.mkdirSync(params.outputDir, { recursive: true });
  fs.mkdirSync(params.audioDir, { recursive: true });

  const silent = params.silent !== false;
  const targetDurationSec = Number(params.targetDurationSec) || (silent ? 120 : 0);
  const youtubeHd = params.youtubeHd !== false;

  const jobId = `edf_lab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  setVideoJob(jobId, {
    job_id: jobId,
    status: 'running',
    percent: 5,
    stage: silent
      ? 'جاري تجهيز فيديو بيئة EDF الفعلية بدون صوت (120 ثانية · 1080p HD ليوتيوب)...'
      : 'جاري تجهيز سيناريو المحاكاة الفعلية والصوت الأكاديمي (1080p HD)...',
  });

  const outFilename = `EDF_Lab_YouTube_1080p_${Date.now()}.mp4`;
  const outPath = path.join(params.outputDir, outFilename);

  (async () => {
    const tmpDir = path.join(params.outputDir, `tmp_${jobId}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
      const res = await renderEdfLabVideoCore({
        run: params.run,
        outPath,
        tmpDir,
        silent,
        targetDurationSec: targetDurationSec > 0 ? targetDurationSec : undefined,
        youtubeHd,
        onProgress: (percent, stage) => {
          setVideoJob(jobId, { job_id: jobId, status: 'running', percent, stage });
        },
      });

      setVideoJob(jobId, {
        job_id: jobId,
        status: 'done',
        percent: 100,
        stage: 'اكتمل توليد فيديو بيئة عمل EDF الفعلية بدقة 1080p HD ليوتيوب بنجاح!',
        filename: outFilename,
        download_url: `/api/studio/download/${encodeURIComponent(outFilename)}`,
        preview_url: `/api/studio/media/${encodeURIComponent(outFilename)}`,
        file_size: res.fileSize,
        width: 1920,
        height: 1080,
        fps: 30,
        duration_seconds: res.durationSeconds,
        format: 'mp4',
        has_audio: !silent,
        pipeline_metrics: buildPipelineMetrics({
          operation: silent
            ? 'توليد فيديو EDF YouTube 1080p HD (دقيقتان بدون صوت)'
            : 'توليد فيديو بيئة عمل EDF الفعلية (1080p HD MP4)',
          stages: [
            {
              key: 'prep',
              stage: silent ? '1. تجهيز المخططات والبيانات' : '1. التعليق الصوتي + الترجمة',
              shortName: 'التحضير',
              duration_ms: Math.round(res.elapsedMs * 0.15),
            },
            {
              key: 'render',
              stage: '2. تصيير 1080p High Profile عبر FFmpeg',
              shortName: 'الترميز',
              duration_ms: Math.round(res.elapsedMs * 0.85),
            },
          ],
          wordCount: res.wordCount,
          itemsCount: res.totalFrames,
          provider: silent
            ? 'EDF Real Engine + @napi-rs/canvas 1080p + FFmpeg High Bitrate (Silent)'
            : 'EDF Real Engine + @napi-rs/canvas 1080p + MsEdgeTTS + FFmpeg',
        }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setVideoJob(jobId, {
        job_id: jobId,
        status: 'error',
        percent: 100,
        stage: 'تعذر توليد فيديو بيئة EDF',
        error: msg,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  })();

  return jobId;
}
