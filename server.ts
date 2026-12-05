import express from 'express';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import {
  DEFAULT_JOBS,
  OUTPUT_DIR,
  PROJECT_DIR,
  RunResult,
  executeRealEdfRun,
  getOutputArtifacts,
  listProjectFiles,
} from './server/edfEngine.js';

const PORT = 3000;
let latestRun: RunResult | null = null;

async function ensureInitialRun(): Promise<RunResult> {
  if (!latestRun) {
    latestRun = await executeRealEdfRun({
      jobs: DEFAULT_JOBS,
      baseCpus: 3,
      mode: 'non_preemptive',
      strategy: 'deadline_relaxation',
    });
  }
  return latestRun;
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
  app.use(express.json({ limit: '1mb' }));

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
  });
}

startServer();
