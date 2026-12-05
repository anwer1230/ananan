import React, { useEffect, useState } from 'react';
import { FileCode2, FileText, Image as ImageIcon, Play, Terminal } from 'lucide-react';
import { ProjectFileInfo } from '../types';

interface TerminalAndFilesProps {
  logs: string[];
  command: string;
  durationMs: number;
  exitCode: number;
  files: ProjectFileInfo[];
  lang: 'ar' | 'en';
  onArtifactsRefresh?: () => void;
}

const PRESET_COMMANDS = [
  'python3 main.py',
  'ls -lh output/',
  'python3 --version',
  'cat requirements.txt',
  'wc -l main.py',
  'cat README.md',
];

export const TerminalAndFiles: React.FC<TerminalAndFilesProps> = ({
  logs,
  command,
  durationMs,
  exitCode,
  files,
  lang,
  onArtifactsRefresh,
}) => {
  const [selectedFile, setSelectedFile] = useState<string>('main.py');
  const [fileContent, setFileContent] = useState<string>('');
  const [fileLoading, setFileLoading] = useState<boolean>(false);

  const [terminalEntries, setTerminalEntries] = useState<
    Array<{ cmd: string; exitCode: number; output: string[]; durationMs?: number }>
  >([]);
  const [runningCmd, setRunningCmd] = useState<string | null>(null);

  useEffect(() => {
    setTerminalEntries([
      {
        cmd: command,
        exitCode,
        output: logs,
        durationMs,
      },
    ]);
  }, [logs, command, exitCode, durationMs]);

  const loadFile = async (relPath: string) => {
    setSelectedFile(relPath);
    if (relPath.endsWith('.png') || relPath.endsWith('.pdf')) {
      setFileContent('');
      return;
    }
    setFileLoading(true);
    try {
      const res = await fetch(`/api/file?path=${encodeURIComponent(relPath)}`);
      const data = await res.json();
      setFileContent(data.content || data.error || '');
    } catch {
      setFileContent('Failed to read file.');
    } finally {
      setFileLoading(false);
    }
  };

  useEffect(() => {
    loadFile('main.py');
  }, []);

  const runShellCommand = async (cmd: string) => {
    setRunningCmd(cmd);
    try {
      const res = await fetch('/api/terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd }),
      });
      const data = await res.json();
      setTerminalEntries((prev) => [
        ...prev,
        {
          cmd: data.command || cmd,
          exitCode: data.exitCode ?? 0,
          output: data.output || [],
          durationMs: data.durationMs,
        },
      ]);
      if (cmd === 'python3 main.py' && onArtifactsRefresh) {
        onArtifactsRefresh();
      }
    } catch (err: any) {
      setTerminalEntries((prev) => [
        ...prev,
        {
          cmd,
          exitCode: 1,
          output: [err?.message || 'Execution failed'],
        },
      ]);
    } finally {
      setRunningCmd(null);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
      {/* Real Terminal Console */}
      <div className="lg:col-span-7 bg-slate-900 border border-slate-800 rounded-lg flex flex-col overflow-hidden" dir="ltr">
        <div className="px-4 py-3 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-slate-100 text-xs font-semibold">
            <Terminal className="w-4 h-4 text-blue-400 shrink-0" />
            <span>edf_project — Real Process Console</span>
          </div>
          <span className="text-xs text-slate-400 font-mono-tabular">
            exit={exitCode} · {durationMs}ms
          </span>
        </div>

        {/* Executable Command Buttons */}
        <div className="px-4 py-2.5 border-b border-slate-800 bg-slate-950/60 flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-slate-400 mr-1">
            {lang === 'ar' ? 'تنفيذ أمر حقيقي:' : 'Run real command:'}
          </span>
          {PRESET_COMMANDS.map((cmd) => (
            <button
              key={cmd}
              type="button"
              disabled={runningCmd !== null}
              onClick={() => runShellCommand(cmd)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono-tabular bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Play className="w-3 h-3 text-blue-400 shrink-0" />
              <span>{cmd}</span>
            </button>
          ))}
        </div>

        {/* Log Output */}
        <div className="p-4 font-mono-tabular text-xs leading-6 overflow-y-auto max-h-[380px] flex-1 space-y-4">
          {terminalEntries.map((entry, idx) => (
            <div key={idx} className="space-y-1">
              <div className="text-blue-300 font-semibold">
                <span className="text-emerald-400">edf_project$</span> {entry.cmd}
                {typeof entry.durationMs === 'number' && (
                  <span className="text-slate-500 font-normal ml-2">
                    ({entry.durationMs}ms, exit {entry.exitCode})
                  </span>
                )}
              </div>
              {entry.output.map((line, lIdx) => {
                const isWarn = line.includes('WARNING') || line.includes('MISSED');
                const isErr = line.includes('ERROR');
                return (
                  <div
                    key={lIdx}
                    className={`whitespace-pre-wrap break-all ${
                      isErr
                        ? 'text-red-400'
                        : isWarn
                        ? 'text-amber-300'
                        : 'text-slate-300'
                    }`}
                  >
                    {line}
                  </div>
                );
              })}
            </div>
          ))}
          {runningCmd && (
            <div className="text-slate-400">Running {runningCmd}...</div>
          )}
        </div>
      </div>

      {/* Real Project File Tree & Source Viewer */}
      <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg flex flex-col overflow-hidden" dir="ltr">
        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-900">
            edf_project/ ({files.length} files on disk)
          </span>
          <span className="text-xs text-slate-500 font-mono-tabular">
            {selectedFile}
          </span>
        </div>

        <div className="divide-y divide-slate-100 border-b border-slate-200 max-h-[175px] overflow-y-auto">
          {files.map((f) => {
            const isActive = selectedFile === f.relPath;
            const isImg = f.relPath.endsWith('.png');
            const isPdf = f.relPath.endsWith('.pdf');
            return (
              <button
                key={f.relPath}
                type="button"
                onClick={() => loadFile(f.relPath)}
                className={`w-full px-4 py-2 flex items-center justify-between text-xs text-left transition-colors ${
                  isActive ? 'bg-blue-50 text-blue-900 font-semibold' : 'hover:bg-slate-50 text-slate-700'
                }`}
              >
                <span className="flex items-center gap-2 truncate">
                  {isImg ? (
                    <ImageIcon className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  ) : isPdf ? (
                    <FileText className="w-3.5 h-3.5 text-red-600 shrink-0" />
                  ) : (
                    <FileCode2 className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                  )}
                  <span className="font-mono-tabular truncate">{f.relPath}</span>
                </span>
                <span className="font-mono-tabular text-slate-500 shrink-0 ml-3">
                  {f.sizeHuman}
                </span>
              </button>
            );
          })}
        </div>

        <div className="p-3 bg-slate-50 flex-1 overflow-auto max-h-[250px]">
          {selectedFile.endsWith('.png') ? (
            <div className="flex flex-col items-center justify-center h-full gap-2">
              <img
                src={`/api/output/${selectedFile.split('/').pop()}`}
                alt={selectedFile}
                referrerPolicy="no-referrer"
                className="max-h-[190px] w-auto border border-slate-200 bg-white rounded"
              />
              <a
                href={`/api/output/${selectedFile.split('/').pop()}?download=1`}
                className="text-xs font-medium text-blue-700 hover:underline"
              >
                Download {selectedFile}
              </a>
            </div>
          ) : selectedFile.endsWith('.pdf') ? (
            <div className="flex flex-col items-center justify-center h-full gap-3 py-6 text-center">
              <FileText className="w-8 h-8 text-red-600" />
              <div className="text-xs text-slate-700">
                Real 7-page A4 PDF compiled on disk at <span className="font-mono-tabular font-semibold">edf_project/{selectedFile}</span>
              </div>
              <a
                href="/api/output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf?download=1"
                className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded transition-colors whitespace-nowrap"
              >
                Download EDF_Real_Time_Scheduling_3CPUs_Report.pdf
              </a>
            </div>
          ) : fileLoading ? (
            <div className="text-xs text-slate-500 font-mono-tabular">Loading {selectedFile}...</div>
          ) : (
            <pre className="text-[11.5px] leading-5 font-mono-tabular text-slate-800 whitespace-pre overflow-x-auto">
              {fileContent}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};
