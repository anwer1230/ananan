import express from 'express';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import multer from 'multer';
import {
  clearProseOverrides,
  DEFAULT_JOBS,
  OUTPUT_DIR,
  PROJECT_DIR,
  RunResult,
  executeRealEdfRun,
  getOutputArtifacts,
  listProjectFiles,
  saveProseOverrides,
} from './server/edfEngine.js';
import {
  EXAMPLE_VIDEO_HTML,
  aiGenerateVideoHtml,
  aiRefineVideoHtml,
  extractFileContent,
  generateStudioAudioPreview,
  getVideoJob,
  mergeAudioIntoReadyVideo,
  saveUploadedStudioAudio,
  startHtmlToVideoRender,
} from './server/videoStudioEngine.js';
import { generateReadyYoutubeEdfVideo, startLiveEdfLabVideoRender } from './server/edfLabVideo.js';
import {
  buildDocumentFromCustomText,
  clearDetectorCache,
  DetectorId,
  DocumentExtractResult,
  extractReportDocument,
  runAllDetectors,
  runGetsolvedCheck,
  runIntentaCheck,
  runZeroGptCheck,
  SingleDetectorResult,
  UnifiedVerificationResult,
} from './server/detectorEngine.js';
import { applyTextReplacements } from './server/remediationEngine.js';

const PORT = Number(process.env.PORT) || 3000;
let latestRun: RunResult | null = null;

const STUDIO_OUTPUTS_DIR = path.resolve(process.cwd(), 'data', 'outputs');
const STUDIO_AUDIO_DIR = path.resolve(process.cwd(), 'data', 'studio_audio');
fs.mkdirSync(STUDIO_OUTPUTS_DIR, { recursive: true });
fs.mkdirSync(STUDIO_AUDIO_DIR, { recursive: true });

const MIME_MAP: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.gif': 'image/gif',
  '.zip': 'application/zip',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};

const studioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

function resolveConfinedStudioFile(baseDir: string, rawName: string): string | null {
  const safeName = path.basename(String(rawName || ''));
  if (!safeName || safeName === '.' || safeName === '..') return null;
  const resolved = path.resolve(baseDir, safeName);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size <= 0) return null;
  } catch {
    return null;
  }
  return resolved;
}

let initialRunPromise: Promise<RunResult> | null = null;

async function ensureInitialRun(): Promise<RunResult> {
  if (latestRun) return latestRun;
  if (!initialRunPromise) {
    initialRunPromise = executeRealEdfRun({
      jobs: DEFAULT_JOBS,
      baseCpus: 3,
      mode: 'non_preemptive',
      strategy: 'deadline_relaxation',
    })
      .then((res) => {
        latestRun = res;
        return res;
      })
      .finally(() => {
        initialRunPromise = null;
      });
  }
  return initialRunPromise;
}

const ALLOWED_COMMANDS: Record<string, { cmd: string; args: string[] }> = {
  'python3 main.py': { cmd: 'python3', args: ['main.py'] },
  'python3 --version': { cmd: 'python3', args: ['--version'] },
  'ls -lh output/': { cmd: 'ls', args: ['-lh', 'output/'] },
  'ls -la': { cmd: 'ls', args: ['-la'] },
  'cat requirements.txt': { cmd: 'cat', args: ['requirements.txt'] },
  'cat README.md': { cmd: 'cat', args: ['README.md'] },
  'wc -l main.py': { cmd: 'wc', args: ['-l', 'main.py'] },
};

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));

  // Generate real artifacts on startup so files are immediately present on disk
  try {
    await ensureInitialRun();
  } catch (err) {
    console.error('Initial EDF run failed:', err);
  }

  app.get('/api/state', async (_req, res) => {
    try {
      const result = await ensureInitialRun();
      res.json({
        run: result,
        files: listProjectFiles(),
        artifacts: getOutputArtifacts(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load state' });
    }
  });

  app.post('/api/run', async (req, res) => {
    try {
      const result = await executeRealEdfRun(req.body || {});
      latestRun = result;
      res.json({
        run: result,
        files: listProjectFiles(),
        artifacts: getOutputArtifacts(),
      });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Execution failed' });
    }
  });

  app.post('/api/reset', async (_req, res) => {
    try {
      clearProseOverrides();
      clearDetectorCache();
      const result = await executeRealEdfRun({
        jobs: DEFAULT_JOBS,
        baseCpus: 3,
        mode: 'non_preemptive',
        strategy: 'deadline_relaxation',
      });
      latestRun = result;
      res.json({
        run: result,
        files: listProjectFiles(),
        artifacts: getOutputArtifacts(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Reset failed' });
    }
  });

  app.get('/api/files', (_req, res) => {
    res.json({
      files: listProjectFiles(),
      artifacts: getOutputArtifacts(),
    });
  });

  app.get('/api/file', (req, res) => {
    const relPath = String(req.query.path || '');
    const safeResolved = path.resolve(PROJECT_DIR, relPath);
    if (!safeResolved.startsWith(PROJECT_DIR + path.sep) || !fs.existsSync(safeResolved)) {
      return res.status(404).json({ error: 'File not found' });
    }
    const ext = path.extname(safeResolved).toLowerCase();
    if (ext === '.png' || ext === '.pdf') {
      return res.status(400).json({ error: 'Binary artifact — use /api/output/' });
    }
    const content = fs.readFileSync(safeResolved, 'utf-8');
    const st = fs.statSync(safeResolved);
    return res.json({
      relPath,
      sizeBytes: st.size,
      mtime: st.mtime.toISOString(),
      content,
    });
  });

  app.get('/api/output/:filename', (req, res) => {
    const filename = path.basename(req.params.filename);
    if (!['EDF_Real_Time_Scheduling_3CPUs_Report.pdf', 'g_1.png', 'g_2.png'].includes(filename)) {
      return res.status(404).json({ error: 'Artifact not found' });
    }
    const filePath = path.join(OUTPUT_DIR, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Artifact not generated yet' });
    }
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    } else {
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    }
    res.sendFile(filePath);
  });

  // ================= API: Real Plagiarism & AI Detectors (ZeroGPT, Intenta, Getsolved) =================
  async function resolveDetectorDocument(body: Record<string, unknown>): Promise<DocumentExtractResult> {
    const source = body?.source === 'text' ? 'text' : 'report';
    if (source === 'text') {
      if (typeof body.text !== 'string') {
        throw new Error('يرجى إدخال نص صالح للفحص.');
      }
      const sourceName =
        typeof body.sourceName === 'string' && body.sourceName.trim()
          ? body.sourceName.trim().slice(0, 120)
          : 'Custom Text Input';
      return buildDocumentFromCustomText(body.text, sourceName);
    }
    return extractReportDocument();
  }

  app.get('/api/detectors/report-preview', async (_req, res) => {
    try {
      const doc = await extractReportDocument();
      res.json({
        success: true,
        sourceName: doc.sourceName,
        totalPages: doc.totalPages,
        analyzedPages: doc.analyzedPages,
        totalWords: doc.totalWords,
        totalChars: doc.totalChars,
        segments: doc.segments,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/detectors/extract-file', studioUpload.single('file'), async (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'يرجى اختيار ملف للفحص أولاً' });
      return;
    }
    try {
      const extracted = await extractFileContent(file.buffer, file.originalname || 'document.txt');
      if (!extracted.full_text || extracted.full_text.trim().length < 20) {
        res.status(400).json({ error: 'لم يتم العثور على نص كافٍ داخل الملف المرفق' });
        return;
      }
      res.json({
        success: true,
        filename: file.originalname || 'document.txt',
        text: extracted.full_text,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/detectors/zerogpt', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const doc = await resolveDetectorDocument(body);
      const result = await runZeroGptCheck(doc, { forceRefresh: Boolean(body.forceRefresh) });
      res.json({
        success: result.ok,
        sourceName: doc.sourceName,
        totalPages: doc.totalPages,
        analyzedPages: doc.analyzedPages,
        totalWords: doc.totalWords,
        result,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/detectors/intenta', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const doc = await resolveDetectorDocument(body);
      const result = await runIntentaCheck(doc, { forceRefresh: Boolean(body.forceRefresh) });
      res.json({
        success: result.ok,
        sourceName: doc.sourceName,
        totalPages: doc.totalPages,
        analyzedPages: doc.analyzedPages,
        totalWords: doc.totalWords,
        result,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/detectors/getsolved', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const doc = await resolveDetectorDocument(body);
      const result = await runGetsolvedCheck(doc, { forceRefresh: Boolean(body.forceRefresh) });
      res.json({
        success: result.ok,
        sourceName: doc.sourceName,
        totalPages: doc.totalPages,
        analyzedPages: doc.analyzedPages,
        totalWords: doc.totalWords,
        result,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/detectors/verify-all', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const doc = await resolveDetectorDocument(body);
      const unified = await runAllDetectors(doc, { forceRefresh: Boolean(body.forceRefresh) });
      res.json({
        success: true,
        ...unified,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/detectors/apply-fix', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const rawTarget = String(body.target || '').trim();
      const target: DetectorId | 'all' =
        rawTarget === 'zerogpt' || rawTarget === 'intenta' || rawTarget === 'getsolved' || rawTarget === 'all'
          ? rawTarget
          : (() => {
              throw new Error('قيمة target غير صالحة (يجب أن تكون zerogpt أو intenta أو getsolved أو all).');
            })();

      const source: 'report' | 'text' = body.source === 'text' ? 'text' : 'report';
      const rawFixes = Array.isArray(body.fixes) ? body.fixes : [];
      if (rawFixes.length === 0) {
        throw new Error('يرجى الموافقة على تعديل واحد على الأقل قبل التطبيق.');
      }

      const cleanFixes = rawFixes
        .slice(0, 50)
        .map((f: any) => ({
          originalText: String(f?.originalText || '').trim().slice(0, 20000),
          proposedText: String(f?.proposedText || '').trim().slice(0, 20000),
        }))
        .filter((f) => f.originalText.length > 0 && f.proposedText.length > 0 && f.originalText !== f.proposedText);

      if (cleanFixes.length === 0) {
        throw new Error('لم يتم العثور على تعديلات صالحة تختلف عن النص الأصلي.');
      }

      if (source === 'text') {
        if (typeof body.text !== 'string' || body.text.trim().length < 20) {
          throw new Error('النص الأصلي المطلوب معالجته قصير جداً أو مفقود.');
        }
        const sourceName =
          typeof body.sourceName === 'string' && body.sourceName.trim()
            ? body.sourceName.trim().slice(0, 120)
            : 'Custom Text Input';

        const { updatedText, appliedCount } = applyTextReplacements(body.text, cleanFixes);
        clearDetectorCache();
        const doc = buildDocumentFromCustomText(updatedText, sourceName);

        let result: SingleDetectorResult | undefined;
        let unified: UnifiedVerificationResult | undefined;
        if (target === 'all') {
          unified = await runAllDetectors(doc, { forceRefresh: true });
        } else if (target === 'zerogpt') {
          result = await runZeroGptCheck(doc, { forceRefresh: true });
        } else if (target === 'intenta') {
          result = await runIntentaCheck(doc, { forceRefresh: true });
        } else {
          result = await runGetsolvedCheck(doc, { forceRefresh: true });
        }

        res.json({
          success: true,
          source: 'text',
          target,
          appliedCount,
          updatedText,
          result,
          unified,
        });
        return;
      }

      // source === 'report': persist prose overrides + regenerate real PDF + re-measure live
      const appliedCount = saveProseOverrides(cleanFixes);
      const activeRun = await ensureInitialRun();
      latestRun = await executeRealEdfRun({
        jobs: activeRun.jobs || DEFAULT_JOBS,
        baseCpus: activeRun.baseCpus || 3,
        mode: activeRun.mode || 'non_preemptive',
        strategy: activeRun.strategy || 'deadline_relaxation',
      });

      clearDetectorCache();
      const doc = await extractReportDocument();

      let result: SingleDetectorResult | undefined;
      let unified: UnifiedVerificationResult | undefined;
      if (target === 'all') {
        unified = await runAllDetectors(doc, { forceRefresh: true });
      } else if (target === 'zerogpt') {
        result = await runZeroGptCheck(doc, { forceRefresh: true });
      } else if (target === 'intenta') {
        result = await runIntentaCheck(doc, { forceRefresh: true });
      } else {
        result = await runGetsolvedCheck(doc, { forceRefresh: true });
      }

      res.json({
        success: true,
        source: 'report',
        target,
        appliedCount,
        result,
        unified,
        run: latestRun,
        files: listProjectFiles(),
        artifacts: getOutputArtifacts(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/terminal', async (req, res) => {
    const rawCmd = String(req.body?.command || '').trim();
    const spec = ALLOWED_COMMANDS[rawCmd];
    if (!spec) {
      return res.status(400).json({
        command: rawCmd,
        exitCode: 127,
        output: [
          `Command not in project allowlist: "${rawCmd}"`,
          `Allowed commands: ${Object.keys(ALLOWED_COMMANDS).join(', ')}`,
        ],
      });
    }

    const t0 = Date.now();
    const { exitCode, output } = await new Promise<{ exitCode: number; output: string[] }>((resolve) => {
      const child = spawn(spec.cmd, spec.args, { cwd: PROJECT_DIR });
      const lines: string[] = [];
      const handle = (buf: Buffer) => {
        for (const l of buf.toString('utf-8').split(/\r?\n/)) {
          if (l.length > 0) lines.push(l);
        }
      };
      child.stdout.on('data', handle);
      child.stderr.on('data', handle);
      child.on('close', (code) => resolve({ exitCode: code ?? 0, output: lines }));
      child.on('error', (err) => resolve({ exitCode: 1, output: [err.message] }));
    });

    res.json({
      command: rawCmd,
      exitCode,
      durationMs: Date.now() - t0,
      output,
      files: listProjectFiles(),
      artifacts: getOutputArtifacts(),
    });
  });

  // ================= API: HTML to Video & Audio Studio =================
  app.get(['/api/studio/download/:filename', '/tools/word/download/:filename'], (req, res) => {
    const safeName = path.basename(String(req.params.filename || ''));
    const filePath = resolveConfinedStudioFile(STUDIO_OUTPUTS_DIR, safeName);
    if (!filePath) {
      res.status(404).json({ error: `الملف غير موجود أو فارغ: ${safeName}` });
      return;
    }
    const ext = path.extname(safeName).toLowerCase();
    res.setHeader('Content-Type', MIME_MAP[ext] || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    res.download(filePath, safeName, (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'تعذر تحميل ملف الفيديو' });
      }
    });
  });

  app.get('/api/studio/media/:filename', (req, res) => {
    const safeName = path.basename(String(req.params.filename || ''));
    const filePath = resolveConfinedStudioFile(STUDIO_OUTPUTS_DIR, safeName);
    if (!filePath) {
      res.status(404).json({ error: `الملف غير موجود: ${safeName}` });
      return;
    }
    const stat = fs.statSync(filePath);
    const totalSize = stat.size;
    const ext = path.extname(safeName).toLowerCase();
    const contentType = MIME_MAP[ext] || 'application/octet-stream';
    const isMediaVideo = ['.mp4', '.webm', '.mov'].includes(ext);
    const MAX_CHUNK = 4 * 1024 * 1024; // 4 MiB max per response to stay strictly under Cloud Run 32 MiB cap

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Type');

    const rangeHeader = req.headers.range;
    if (rangeHeader || (isMediaVideo && totalSize > MAX_CHUNK)) {
      let start = 0;
      let requestedEnd = totalSize - 1;

      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
        if (!m) {
          res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
          return;
        }
        if (m[1] === '' && m[2] !== '') {
          const suffixLen = Math.min(totalSize, parseInt(m[2], 10));
          start = Math.max(0, totalSize - suffixLen);
          requestedEnd = totalSize - 1;
        } else {
          start = m[1] ? parseInt(m[1], 10) : 0;
          requestedEnd = m[2] ? Math.min(totalSize - 1, parseInt(m[2], 10)) : totalSize - 1;
        }
      }

      if (!Number.isFinite(start) || !Number.isFinite(requestedEnd) || start < 0 || start >= totalSize || requestedEnd < start) {
        res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
        return;
      }

      const end = isMediaVideo ? Math.min(requestedEnd, start + MAX_CHUNK - 1, totalSize - 1) : Math.min(requestedEnd, totalSize - 1);
      const chunkSize = end - start + 1;

      res.status(206);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', String(chunkSize));
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'no-cache');

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      res.on('close', () => {
        stream.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(filePath, (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'تعذر تشغيل ملف الفيديو' });
      }
    });
  });

  app.get('/api/studio/videos', (_req, res) => {
    try {
      fs.mkdirSync(STUDIO_OUTPUTS_DIR, { recursive: true });
      const items = fs
        .readdirSync(STUDIO_OUTPUTS_DIR)
        .filter((name) => !name.startsWith('.') && /\.(mp4|webm|mov)$/i.test(name))
        .map((name) => {
          const fp = resolveConfinedStudioFile(STUDIO_OUTPUTS_DIR, name);
          if (!fp) return null;
          const st = fs.statSync(fp);
          return {
            filename: name,
            file_size: st.size,
            modified_ms: st.mtimeMs,
            download_url: `/api/studio/download/${encodeURIComponent(name)}`,
            preview_url: `/api/studio/media/${encodeURIComponent(name)}`,
            is_default_edf: name === 'edf_live_youtube_hd_120s.mp4',
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((a, b) => {
          if (a.is_default_edf && !b.is_default_edf) return -1;
          if (!a.is_default_edf && b.is_default_edf) return 1;
          return b.modified_ms - a.modified_ms;
        });
      res.json({ success: true, videos: items });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg, videos: [] });
    }
  });

  app.get('/api/studio/audio/:filename', (req, res) => {
    const safeName = path.basename(String(req.params.filename || ''));
    const filePath = resolveConfinedStudioFile(STUDIO_AUDIO_DIR, safeName);
    if (!filePath) {
      res.status(404).json({ error: 'ملف الصوت غير موجود' });
      return;
    }
    const ext = path.extname(safeName).toLowerCase();
    res.setHeader('Content-Type', MIME_MAP[ext] || 'audio/wav');
    res.sendFile(filePath);
  });

  app.get('/api/studio/html_to_video/example', (_req, res) => {
    res.json({ success: true, html: EXAMPLE_VIDEO_HTML });
  });

  app.get('/api/studio/html_to_video/ready_edf', async (_req, res) => {
    try {
      const activeRun = await ensureInitialRun();
      const data = await generateReadyYoutubeEdfVideo({
        outputDir: STUDIO_OUTPUTS_DIR,
        audioDir: STUDIO_AUDIO_DIR,
        run: activeRun,
      });
      res.json(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/studio/html_to_video/extract_notes', studioUpload.single('file'), async (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'يرجى اختيار ملف ملاحظات أولاً' });
      return;
    }
    try {
      const extracted = await extractFileContent(file.buffer, file.originalname || 'notes.txt');
      if (!extracted.full_text) {
        res.status(400).json({ error: 'لم يتم العثور على نص مقروء داخل الملف المرفق' });
        return;
      }
      res.json({ success: true, text: extracted.full_text, filename: file.originalname });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/studio/html_to_video/ai_generate', async (req, res) => {
    const body = req.body || {};
    const out = await aiGenerateVideoHtml({
      prompt: String(body.prompt || ''),
      notes: String(body.notes || ''),
      width: Number(body.width || 1080) || 1080,
      height: Number(body.height || 1080) || 1080,
      duration: Number(body.duration || 10) || 10,
    });
    res.json({ success: true, ...out });
  });

  app.post('/api/studio/html_to_video/ai_refine', async (req, res) => {
    const body = req.body || {};
    const out = await aiRefineVideoHtml({
      html: String(body.html || ''),
      notes: String(body.notes || ''),
      width: Number(body.width || 1080) || 1080,
      height: Number(body.height || 1080) || 1080,
      duration: Number(body.duration || 10) || 10,
    });
    res.json({ success: true, ...out });
  });

  app.post('/api/studio/html_to_video/upload_audio', studioUpload.single('file'), async (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'يرجى اختيار ملف صوتي من الهاتف أو الجهاز أولاً' });
      return;
    }
    try {
      const saved = await saveUploadedStudioAudio({
        audioDir: STUDIO_AUDIO_DIR,
        fileBuffer: file.buffer,
        originalName: file.originalname || 'audio.mp3',
      });
      res.json({ success: true, ...saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/studio/video/merge_audio', async (req, res) => {
    try {
      const body = req.body || {};
      const videoName = String(body.videoFilename || body.video_filename || '').trim();
      const audioId = String(body.audioId || body.audio_id || '').trim();
      const mergeMode = body.mergeMode === 'replace' ? 'replace' : 'mix';
      const recordedVolume = Number(body.recordedVolume || 1.25) || 1.25;

      const videoPath = resolveConfinedStudioFile(STUDIO_OUTPUTS_DIR, videoName);
      if (!videoPath || !/\.(mp4|webm|mov)$/i.test(videoPath)) {
        res.status(400).json({ error: 'ملف الفيديو المطلوب دمج الصوت معه غير موجود أو غير مدعوم' });
        return;
      }

      const audioPath = resolveConfinedStudioFile(STUDIO_AUDIO_DIR, audioId);
      if (!audioPath) {
        res.status(400).json({ error: 'ملف الصوت المسجل غير موجود — يرجى تسجيل الصوت والموافقة عليه أولاً' });
        return;
      }

      const merged = await mergeAudioIntoReadyVideo({
        outputDir: STUDIO_OUTPUTS_DIR,
        videoPath,
        audioPath,
        mergeMode,
        recordedVolume,
      });
      res.json(merged);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg || 'فشل دمج الصوت المسجل مع الفيديو' });
    }
  });

  app.post('/api/studio/html_to_video/generate_audio', async (req, res) => {
    const body = req.body || {};
    try {
      const generated = await generateStudioAudioPreview({
        audioDir: STUDIO_AUDIO_DIR,
        html: String(body.html || ''),
        duration: Number(body.duration || 10) || 10,
        autoAudioType: String(body.autoAudioType || body.auto_audio_type || 'voice_and_music'),
        voiceName: String(body.voiceName || body.voice_name || 'Kore'),
        voiceScript: String(body.voiceScript || body.voice_script || ''),
        notes: String(body.notes || ''),
      });
      res.json({ success: true, ...generated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/studio/html_to_video/start', async (req, res) => {
    const body = req.body || {};
    const html = String(body.html || '').trim();
    if (!html) {
      res.status(400).json({ error: 'محتوى HTML فارغ' });
      return;
    }
    const audioMode = String(body.audioMode || body.audio_mode || 'none');
    const uploadedAudioId = String(body.uploadedAudioId || body.uploaded_audio_id || '').trim();
    const pregeneratedAudioId = String(body.pregeneratedAudioId || body.pregenerated_audio_id || '').trim();
    const duration = Number(body.duration || 10) || 10;

    let audioFilePath: string | undefined;
    if (audioMode === 'upload' && uploadedAudioId) {
      audioFilePath = resolveConfinedStudioFile(STUDIO_AUDIO_DIR, uploadedAudioId) || undefined;
    } else if (audioMode === 'auto_ai' && pregeneratedAudioId) {
      audioFilePath = resolveConfinedStudioFile(STUDIO_AUDIO_DIR, pregeneratedAudioId) || undefined;
    }

    const jobId = await startHtmlToVideoRender({
      outputDir: STUDIO_OUTPUTS_DIR,
      audioDir: STUDIO_AUDIO_DIR,
      html,
      filename: String(body.filename || 'studio_video'),
      width: Number(body.width || 1080) || 1080,
      height: Number(body.height || 1080) || 1080,
      fps: Number(body.fps || 30) || 30,
      duration,
      format: String(body.format || 'mp4'),
      quality: String(body.quality || 'standard'),
      audioFilePath,
      autoAudio: audioMode === 'auto_ai' && !audioFilePath,
      autoAudioType: String(body.autoAudioType || body.auto_audio_type || 'voice_and_music'),
      voiceName: String(body.voiceName || body.voice_name || 'Charon'),
      voiceScript: String(body.voiceScript || body.voice_script || ''),
      notes: String(body.aiNotes || body.notes || ''),
      audioFitMode: String(body.audioFitMode || 'fit_pad_trim'),
      audioVolume: Number(body.audioVolume || 1.0) || 1.0,
    });
    res.json({ success: true, job_id: jobId });
  });

  app.post('/api/studio/edf_lab_video/start', async (req, res) => {
    try {
      const body = req.body || {};
      let activeRun: RunResult;
      if (Array.isArray(body.jobs) && body.jobs.length > 0) {
        activeRun = await executeRealEdfRun({
          jobs: body.jobs,
          baseCpus: Number(body.baseCpus || 3) || 3,
          mode: body.mode || 'non_preemptive',
          strategy: body.strategy || 'deadline_relaxation',
        });
        latestRun = activeRun;
      } else {
        activeRun = await ensureInitialRun();
      }
      const silent = body.silent !== false;
      const targetDurationSec = Number(body.durationSeconds || (silent ? 120 : 0)) || (silent ? 120 : 0);
      const jobId = await startLiveEdfLabVideoRender({
        outputDir: STUDIO_OUTPUTS_DIR,
        audioDir: STUDIO_AUDIO_DIR,
        run: activeRun,
        silent,
        targetDurationSec,
        youtubeHd: body.youtubeHd !== false,
      });
      res.json({
        success: true,
        job_id: jobId,
        summary: {
          cpus: activeRun.baseCpus,
          jobsCount: activeRun.jobs.length,
          missedBefore: activeRun.attempt1.missed.length,
          missedAfter: activeRun.solution.missed.length,
          makespan: activeRun.solution.makespan,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg || 'تعذر بدء توليد فيديو بيئة EDF' });
    }
  });

  app.get('/api/studio/html_to_video/status/:job_id', (req, res) => {
    const st = getVideoJob(String(req.params.job_id || ''));
    if (!st) {
      res.status(404).json({ error: 'المهمة غير موجودة أو انتهت صلاحيتها' });
      return;
    }
    res.json(st);
  });

  app.post(['/api/studio/html_to_video', '/api/render'], async (req, res) => {
    const body = req.body || {};
    const html = String(body.html || '').trim();
    if (!html) {
      res.status(400).json({ error: "الحقل 'html' مطلوب." });
      return;
    }
    const jobId = await startHtmlToVideoRender({
      outputDir: STUDIO_OUTPUTS_DIR,
      audioDir: STUDIO_AUDIO_DIR,
      html,
      filename: String(body.filename || 'studio_video'),
      width: Number(body.width || 1280) || 1280,
      height: Number(body.height || 720) || 720,
      fps: Number(body.fps || 30) || 30,
      duration: Number(body.duration || 6) || 6,
      format: String(body.format || 'mp4'),
      quality: String(body.quality || 'standard'),
      autoAudio: String(body.audioMode || body.audio_mode || '') === 'auto_ai',
      autoAudioType: String(body.autoAudioType || body.auto_audio_type || 'voice_and_music'),
      voiceName: String(body.voiceName || body.voice_name || 'Charon'),
      voiceScript: String(body.voiceScript || body.voice_script || ''),
      notes: String(body.aiNotes || body.notes || ''),
    });
    for (let i = 0; i < 200; i++) {
      const st = getVideoJob(jobId);
      if (st?.status === 'done') {
        res.json({ success: true, ...st });
        return;
      }
      if (st?.status === 'error') {
        res.status(500).json({ error: st.error || 'فشل تصيير الفيديو' });
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    res.json({ success: true, job_id: jobId, status: 'running' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`EDF Real-Time Workbench running on http://localhost:${PORT}`);
    void ensureInitialRun()
      .then((run) =>
        generateReadyYoutubeEdfVideo({
          outputDir: STUDIO_OUTPUTS_DIR,
          audioDir: STUDIO_AUDIO_DIR,
          run,
        })
      )
      .catch(() => {});
  });
}

startServer();
