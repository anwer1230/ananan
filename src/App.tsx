import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  Film,
  Play,
  Plus,
  RotateCcw,
  Share2,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  ApiStateResponse,
  ApplyFixResponse,
  ArtifactInfo,
  DetectorId,
  JobInput,
  ProjectFileInfo,
  RunResult,
  SchedulingMode,
  SingleDetectorResult,
  SolutionStrategy,
  UnifiedVerificationResult,
} from './types';
import { InteractiveGantt } from './components/InteractiveGantt';
import { VerificationTables } from './components/VerificationTables';
import { TerminalAndFiles } from './components/TerminalAndFiles';
import {
  DetectorSubView,
  PlagiarismDetectorsSuite,
  RemediationComparisonEntry,
} from './components/PlagiarismDetectorsSuite';
import { ShareReportModal } from './components/ShareReportModal';

type WorkspaceTab = 'jobs' | 'gantt' | 'terminal' | 'report' | 'detectors';
type MenuKey = 'file' | 'edit' | 'view' | 'tools' | 'help';
type NotificationTone = 'info' | 'success' | 'warning';

const STRATEGY_DESCRIPTIONS: Record<
  SolutionStrategy,
  { arTitle: string; enTitle: string; arDetail: string; enDetail: string }
> = {
  deadline_relaxation: {
    arTitle: 'تعديل المواعيد النهائية (على نفس 3 معالجات)',
    enTitle: 'Deadline Relaxation (3 CPUs)',
    arDetail:
      'الإبقاء على المهام العشر وأوقات الوصول والتنفيذ (r, p) كما هي على 3 معالجات، وتمديد المواعيد المستحيلة إلى الحد الأدنى الممكن تحت EDF.',
    enDetail:
      'Keep all 10 jobs and original (r, p) on 3 CPUs, extending only the infeasible deadlines to their minimal EDF-achievable values.',
  },
  admission_control: {
    arTitle: 'استبعاد المهام المسببة للاختناق (على نفس 3 معالجات)',
    enTitle: 'Admission Control / Job Shedding (3 CPUs)',
    arDetail:
      'الحفاظ على القيم الأصلية الصارمة (r, p, d) على 3 معالجات عبر تأجيل أو استبعاد المهام المسببة للاختناق ({j1, j5}) لضمان نجاح باقي المهام.',
    enDetail:
      'Keep exact original (r, p, d) on 3 CPUs by deferring/shedding the overloading bottleneck jobs so all admitted jobs meet strict deadlines.',
  },
  burst_compression: {
    arTitle: 'تحسين أزمنة المعالجة (مع الحفاظ التام على r و d)',
    enTitle: 'Burst-Time Reduction / Task Optimization (3 CPUs)',
    arDetail:
      'الحفاظ على جميع المهام العشر والمواعيد النهائية (d) وأوقات الوصول (r) الأصلية دون تغيير على 3 معالجات، مع تقليص أزمنة المعالجة للمهام المختنقة (j1: 10→3، j2: 15→10، j4: 7→5، j5: 9→4، j8: 8→6، j9: 11→10) لتحقيق نجاح 10/10 بنسبة 100% (Makespan = 20).',
    enDetail:
      'Keep all 10 jobs and exact original (r, d) unchanged on 3 CPUs while optimizing bottleneck burst times (j1: 10->3, j2: 15->10, j4: 7->5, j5: 9->4, j8: 8->6, j9: 11->10) so total work drops from 71 to 49 and all 10 jobs succeed (Makespan = 20).',
  },
  add_cpu_moldable: {
    arTitle: 'توسيع العتاد (4 معالجات) + تقطيع EDF',
    enTitle: 'Hardware Scaling (4 CPUs) + Moldable EDF',
    arDetail:
      'مقارنة عبر إضافة معالج رابع مع السماح بتقطيع المهمة الواحدة عبر المعالجات المتاحة لكل وحدة زمنية.',
    enDetail:
      'Alternative hardware comparison adding a 4th identical CPU with unit-quantum parallel slicing across CPUs.',
  },
};

export default function App() {
  const [lang, setLang] = useState<'ar' | 'en'>('ar');
  const [loading, setLoading] = useState<boolean>(true);
  const [running, setRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [runData, setRunData] = useState<RunResult | null>(null);
  const [files, setFiles] = useState<ProjectFileInfo[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactInfo[]>([]);

  const [jobsDraft, setJobsDraft] = useState<JobInput[]>([]);
  const [baseCpus, setBaseCpus] = useState<number>(3);
  const [mode, setMode] = useState<SchedulingMode>('non_preemptive');
  const [strategy, setStrategy] = useState<SolutionStrategy>('deadline_relaxation');
  const [chartView, setChartView] = useState<'interactive' | 'png'>('interactive');

  // Desktop Window & Chrome State (matching EDF Studio Pro structure)
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('jobs');
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null);
  const [sidebarVisible, setSidebarVisible] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isMaximized, setIsMaximized] = useState<boolean>(false);
  const [isMinimized, setIsMinimized] = useState<boolean>(false);
  const [isClosed, setIsClosed] = useState<boolean>(false);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{ active: boolean; startX: number; startY: number }>({
    active: false,
    startX: 0,
    startY: 0,
  });

  const [notification, setNotification] = useState<{ message: string; tone: NotificationTone } | null>(null);
  const [clockDisplay, setClockDisplay] = useState<string>('--:--:--');
  const [selectedJobIndex, setSelectedJobIndex] = useState<number>(0);

  // Separate Desktop App Window: HTML to Video (MP4)
  const [videoWindowOpen, setVideoWindowOpen] = useState<boolean>(false);
  const [videoWindowMinimized, setVideoWindowMinimized] = useState<boolean>(false);
  const [videoWindowMaximized, setVideoWindowMaximized] = useState<boolean>(false);
  const [videoDragOffset, setVideoDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [activeDesktopWindow, setActiveDesktopWindow] = useState<'edf' | 'video'>('edf');
  const videoDragRef = useRef<{ active: boolean; startX: number; startY: number }>({
    active: false,
    startX: 0,
    startY: 0,
  });
  const videoIframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingAutoEdfVideoRef = useRef<Record<string, unknown> | null>(null);

  // Real Plagiarism & AI Detectors State (ZeroGPT, Intenta, Getsolved)
  const [detectorSubView, setDetectorSubView] = useState<DetectorSubView>('unified');
  const [singleDetectorResults, setSingleDetectorResults] = useState<Partial<Record<DetectorId, SingleDetectorResult>>>({});
  const [unifiedDetectorResult, setUnifiedDetectorResult] = useState<UnifiedVerificationResult | null>(null);
  const [detectorLoadingTarget, setDetectorLoadingTarget] = useState<'all' | DetectorId | null>(null);
  const [detectorApplyingTarget, setDetectorApplyingTarget] = useState<'all' | DetectorId | null>(null);
  const [beforeAfterComparison, setBeforeAfterComparison] = useState<
    Partial<Record<'all' | DetectorId, RemediationComparisonEntry>>
  >({});
  const [shareModalOpen, setShareModalOpen] = useState<boolean>(false);

  const showNotification = useCallback((message: string, tone: NotificationTone = 'info') => {
    setNotification({ message, tone });
  }, []);

  const applyResponse = useCallback((data: ApiStateResponse) => {
    setRunData(data.run);
    setFiles(data.files);
    setArtifacts(data.artifacts);
    setJobsDraft(data.run.jobs);
    setBaseCpus(data.run.baseCpus);
    setMode(data.run.mode);
    setStrategy(data.run.strategy);
  }, []);

  const fetchState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/state');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: ApiStateResponse = await res.json();
      applyResponse(data);
    } catch (err: any) {
      setError(err?.message || 'Failed to connect to execution backend');
    } finally {
      setLoading(false);
    }
  }, [applyResponse]);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  }, [lang]);

  useEffect(() => {
    const tick = () => {
      setClockDisplay(
        new Date().toLocaleTimeString(lang === 'ar' ? 'ar-EG' : 'en-GB', { hour12: false })
      );
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [lang]);

  useEffect(() => {
    const handleGlobalClick = () => setOpenMenu(null);
    document.addEventListener('click', handleGlobalClick);
    return () => document.removeEventListener('click', handleGlobalClick);
  }, []);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (dragRef.current.active) {
        const nx = Math.max(-180, Math.min(180, e.clientX - dragRef.current.startX));
        const ny = Math.max(-60, Math.min(140, e.clientY - dragRef.current.startY));
        setDragOffset({ x: nx, y: ny });
      }
      if (videoDragRef.current.active) {
        const nx = Math.max(-180, Math.min(180, e.clientX - videoDragRef.current.startX));
        const ny = Math.max(-60, Math.min(140, e.clientY - videoDragRef.current.startY));
        setVideoDragOffset({ x: nx, y: ny });
      }
    };
    const onUp = () => {
      dragRef.current.active = false;
      videoDragRef.current.active = false;
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
  }, []);

  const handleTitleMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    setActiveDesktopWindow('edf');
    if ((e.target as HTMLElement).closest('button') || isMaximized || window.innerWidth < 768) return;
    dragRef.current.active = true;
    dragRef.current.startX = e.clientX - dragOffset.x;
    dragRef.current.startY = e.clientY - dragOffset.y;
  };

  const handleVideoTitleMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    setActiveDesktopWindow('video');
    if ((e.target as HTMLElement).closest('button') || videoWindowMaximized || window.innerWidth < 768) return;
    videoDragRef.current.active = true;
    videoDragRef.current.startX = e.clientX - videoDragOffset.x;
    videoDragRef.current.startY = e.clientY - videoDragOffset.y;
  };

  const isDirty = useMemo(() => {
    if (!runData) return false;
    return (
      JSON.stringify(jobsDraft) !== JSON.stringify(runData.jobs) ||
      baseCpus !== runData.baseCpus ||
      mode !== runData.mode ||
      strategy !== runData.strategy
    );
  }, [jobsDraft, baseCpus, mode, strategy, runData]);

  const executeWithParams = async (
    nextJobs = jobsDraft,
    nextCpus = baseCpus,
    nextMode = mode,
    nextStrategy = strategy
  ) => {
    setRunning(true);
    setError(null);
    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobs: nextJobs,
          baseCpus: nextCpus,
          mode: nextMode,
          strategy: nextStrategy,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      applyResponse(data);
      showNotification(
        lang === 'ar'
          ? `تم حساب جدولة EDF بنجاح (${data.run.solution.missed.length} تجاوز بعد الحل، Makespan = ${data.run.solution.makespan}).`
          : `Schedule computed cleanly (${data.run.solution.missed.length} missed after solution, Makespan = ${data.run.solution.makespan}).`,
        'success'
      );
    } catch (err: any) {
      setError(err?.message || 'Execution failed');
      showNotification(err?.message || 'Execution failed', 'warning');
    } finally {
      setRunning(false);
    }
  };

  const handleReset = async () => {
    setRunning(true);
    setError(null);
    try {
      const res = await fetch('/api/reset', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      applyResponse(data);
      setBeforeAfterComparison({});
      showNotification(
        lang === 'ar'
          ? 'تمت استعادة المسألة الأصلية (10 مهام على 3 معالجات) وإعادة التوليد.'
          : 'Restored original problem (10 jobs on 3 CPUs) and regenerated deliverables.',
        'info'
      );
    } catch (err: any) {
      setError(err?.message || 'Reset failed');
    } finally {
      setRunning(false);
    }
  };

  const updateJobField = (index: number, field: keyof JobInput, value: string) => {
    setJobsDraft((prev) =>
      prev.map((j, idx) => {
        if (idx !== index) return j;
        if (field === 'name') return { ...j, name: value };
        const parsed = Math.max(field === 'r' ? 0 : 1, parseInt(value || '0', 10) || 0);
        return { ...j, [field]: parsed };
      })
    );
  };

  const addJob = () => {
    const nextNum = jobsDraft.length + 1;
    setJobsDraft((prev) => [...prev, { name: `j${nextNum}`, r: 0, p: 4, d: 12 }]);
    setSelectedJobIndex(jobsDraft.length);
    setActiveTab('jobs');
    showNotification(
      lang === 'ar'
        ? `تمت إضافة المهمة j${nextNum}. اضغط تشغيل لإعادة الحساب.`
        : `Added job j${nextNum}. Click Run to recompute schedules.`,
      'info'
    );
  };

  const removeJob = (index: number) => {
    if (jobsDraft.length <= 1) return;
    setJobsDraft((prev) => prev.filter((_, idx) => idx !== index));
    setSelectedJobIndex((prevIdx) => Math.max(0, prevIdx >= index ? prevIdx - 1 : prevIdx));
  };

  const exportCsvReport = () => {
    const sourceJobs = runData?.jobs || jobsDraft;
    const headers = ['Job', 'Release (r)', 'Burst (p)', 'Deadline (d)', 'Window (d-r)', 'Slack (d-r-p)'];
    const rows = sourceJobs.map((j) => [j.name, j.r, j.p, j.d, j.d - j.r, j.d - j.r - j.p].join(','));
    const csvContent = [headers.join(','), ...rows].join('\n');
    const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'edf_jobs_dataset.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showNotification(
      lang === 'ar' ? 'تم تصدير جدول المهام بصيغة CSV.' : 'Exported job set to CSV.',
      'success'
    );
  };

  const refreshFiles = async () => {
    try {
      const res = await fetch('/api/files');
      if (res.ok) {
        const data = await res.json();
        setFiles(data.files);
        setArtifacts(data.artifacts);
      }
    } catch {
      // ignore transient error
    }
  };

  const restoreOrFocusWindow = () => {
    setIsClosed(false);
    setIsMinimized(false);
    setDragOffset({ x: 0, y: 0 });
    setActiveDesktopWindow('edf');
  };

  const openVideoWindow = () => {
    setVideoWindowOpen(true);
    setVideoWindowMinimized(false);
    setVideoDragOffset({ x: 0, y: 0 });
    setActiveDesktopWindow('video');
  };

  const triggerLiveEdfVideoGeneration = () => {
    const payload = {
      jobs: jobsDraft,
      baseCpus,
      mode,
      strategy,
    };
    const wasAlreadyOpen = videoWindowOpen;
    openVideoWindow();
    if (wasAlreadyOpen && videoIframeRef.current?.contentWindow) {
      videoIframeRef.current.contentWindow.postMessage(
        { type: 'GENERATE_EDF_LIVE_VIDEO', payload },
        window.location.origin
      );
    } else {
      pendingAutoEdfVideoRef.current = payload;
    }
    showNotification(
      lang === 'ar'
        ? 'جارٍ فتح استوديو الفيديو وبدء توليد فيديو HD (1080p) لبيئة عمل EDF الحالية...'
        : 'Opening Video Studio to generate 1080p HD video of live EDF environment...',
      'info'
    );
  };

  const runSingleDetectorCheck = useCallback(
    async (
      detector: DetectorId,
      source: 'report' | 'text' = 'report',
      customText?: string,
      sourceName?: string
    ) => {
      setDetectorLoadingTarget(detector);
      setBeforeAfterComparison((prev) => {
        const next = { ...prev };
        delete next[detector];
        return next;
      });
      setError(null);
      try {
        const res = await fetch(`/api/detectors/${detector}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            source === 'text'
              ? { source: 'text', text: customText || '', sourceName }
              : { source: 'report' }
          ),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        const result = data.result as SingleDetectorResult;
        setSingleDetectorResults((prev) => ({ ...prev, [detector]: result }));
        setUnifiedDetectorResult((prev) =>
          prev
            ? {
                ...prev,
                detectors: {
                  ...prev.detectors,
                  [detector]: result,
                },
              }
            : prev
        );
        if (result.ok) {
          showNotification(
            lang === 'ar'
              ? `تم فحص ${result.name}: نسبة الاقتباس ${result.overallScore}% (${result.flaggedExcerpts.length} مقاطع مُعلّمة).`
              : `${result.name} check complete: ${result.overallScore}% detected (${result.flaggedExcerpts.length} flagged).`,
            result.overallScore <= 5 ? 'success' : 'warning'
          );
        } else {
          showNotification(result.error || `${result.name} failed`, 'warning');
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Detector check failed';
        setError(msg);
        showNotification(msg, 'warning');
      } finally {
        setDetectorLoadingTarget(null);
      }
    },
    [lang, showNotification]
  );

  const runAllDetectorsCheck = useCallback(
    async (source: 'report' | 'text' = 'report', customText?: string, sourceName?: string) => {
      setDetectorLoadingTarget('all');
      setBeforeAfterComparison((prev) => {
        const next = { ...prev };
        delete next.all;
        return next;
      });
      setError(null);
      try {
        const res = await fetch('/api/detectors/verify-all', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            source === 'text'
              ? { source: 'text', text: customText || '', sourceName }
              : { source: 'report' }
          ),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        const unified = data as UnifiedVerificationResult;
        setUnifiedDetectorResult(unified);
        setSingleDetectorResults((prev) => ({
          ...prev,
          zerogpt: unified.detectors.zerogpt,
          intenta: unified.detectors.intenta,
          getsolved: unified.detectors.getsolved,
        }));
        showNotification(
          lang === 'ar'
            ? `اكتمل الفحص الموحد: ZeroGPT (${unified.detectors.zerogpt.overallScore}%) · Intenta (${unified.detectors.intenta.overallScore}%) · Getsolved (${unified.detectors.getsolved.overallScore}%).`
            : `Unified scan complete: ZeroGPT (${unified.detectors.zerogpt.overallScore}%) · Intenta (${unified.detectors.intenta.overallScore}%) · Getsolved (${unified.detectors.getsolved.overallScore}%).`,
          'info'
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unified verification failed';
        setError(msg);
        showNotification(msg, 'warning');
      } finally {
        setDetectorLoadingTarget(null);
      }
    },
    [lang, showNotification]
  );

  const applyRemediationFixes = useCallback(
    async (
      target: 'all' | DetectorId,
      source: 'report' | 'text',
      fixes: Array<{ originalText: string; proposedText: string }>,
      customText?: string,
      sourceName?: string
    ): Promise<{ updatedText?: string } | void> => {
      setDetectorApplyingTarget(target);
      setError(null);

      const prevUnified = unifiedDetectorResult;
      const prevSingle = target !== 'all' ? singleDetectorResults[target] || prevUnified?.detectors[target] : undefined;

      try {
        const res = await fetch('/api/detectors/apply-fix', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target,
            source,
            fixes,
            text: source === 'text' ? customText || '' : undefined,
            sourceName,
          }),
        });
        const data = (await res.json()) as ApplyFixResponse & {
          error?: string;
          run?: RunResult;
          files?: ProjectFileInfo[];
          artifacts?: ArtifactInfo[];
        };
        if (!res.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }

        if (data.run) setRunData(data.run);
        if (data.files) setFiles(data.files);
        if (data.artifacts) setArtifacts(data.artifacts);

        if (target === 'all' && data.unified) {
          const afterUnified = data.unified;
          setUnifiedDetectorResult(afterUnified);
          setSingleDetectorResults((prev) => ({
            ...prev,
            zerogpt: afterUnified.detectors.zerogpt,
            intenta: afterUnified.detectors.intenta,
            getsolved: afterUnified.detectors.getsolved,
          }));

          const beforeAll: Record<DetectorId, number> = {
            zerogpt: prevUnified?.detectors.zerogpt.overallScore ?? singleDetectorResults.zerogpt?.overallScore ?? 0,
            intenta: prevUnified?.detectors.intenta.overallScore ?? singleDetectorResults.intenta?.overallScore ?? 0,
            getsolved: prevUnified?.detectors.getsolved.overallScore ?? singleDetectorResults.getsolved?.overallScore ?? 0,
          };
          const afterAll: Record<DetectorId, number> = {
            zerogpt: afterUnified.detectors.zerogpt.overallScore,
            intenta: afterUnified.detectors.intenta.overallScore,
            getsolved: afterUnified.detectors.getsolved.overallScore,
          };
          setBeforeAfterComparison((prev) => ({
            ...prev,
            all: {
              before: Number(((beforeAll.zerogpt + beforeAll.intenta + beforeAll.getsolved) / 3).toFixed(2)),
              after: Number(((afterAll.zerogpt + afterAll.intenta + afterAll.getsolved) / 3).toFixed(2)),
              appliedCount: data.appliedCount,
              measuredAt: afterUnified.checkedAt,
              beforeAll,
              afterAll,
            },
          }));
          showNotification(
            lang === 'ar'
              ? `تم تطبيق ${data.appliedCount} معالجة وإعادة القياس الفعلي: ZeroGPT (${afterAll.zerogpt}%) · Intenta (${afterAll.intenta}%) · Getsolved (${afterAll.getsolved}%).`
              : `Applied ${data.appliedCount} fixes and re-scanned: ZeroGPT (${afterAll.zerogpt}%) · Intenta (${afterAll.intenta}%) · Getsolved (${afterAll.getsolved}%).`,
            'success'
          );
        } else if (target !== 'all' && data.result) {
          const afterResult = data.result;
          const beforeScore = prevSingle?.overallScore ?? 0;
          setSingleDetectorResults((prev) => ({ ...prev, [target]: afterResult }));
          setUnifiedDetectorResult((prev) =>
            prev
              ? {
                  ...prev,
                  detectors: {
                    ...prev.detectors,
                    [target]: afterResult,
                  },
                }
              : prev
          );
          setBeforeAfterComparison((prev) => ({
            ...prev,
            [target]: {
              before: beforeScore,
              after: afterResult.overallScore,
              appliedCount: data.appliedCount,
              measuredAt: afterResult.checkedAt,
            },
          }));
          showNotification(
            lang === 'ar'
              ? `تم تطبيق ${data.appliedCount} معالجة وإعادة قياس ${afterResult.name}: من ${beforeScore}% إلى ${afterResult.overallScore}%.`
              : `Applied ${data.appliedCount} fixes and re-verified ${afterResult.name}: ${beforeScore}% -> ${afterResult.overallScore}%.`,
            afterResult.overallScore <= beforeScore ? 'success' : 'warning'
          );
        }

        return { updatedText: data.updatedText };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to apply remediations';
        setError(msg);
        showNotification(msg, 'warning');
      } finally {
        setDetectorApplyingTarget(null);
      }
    },
    [lang, showNotification, singleDetectorResults, unifiedDetectorResult]
  );

  const handleShareToSingleDetector = (detector: DetectorId) => {
    restoreOrFocusWindow();
    setActiveTab('detectors');
    setDetectorSubView(detector);
    void runSingleDetectorCheck(detector, 'report');
  };

  const handleShareToAllDetectors = () => {
    restoreOrFocusWindow();
    setActiveTab('detectors');
    setDetectorSubView('unified');
    void runAllDetectorsCheck('report');
  };

  const toggleMaximizeWindow = () => {
    setDragOffset({ x: 0, y: 0 });
    setIsMaximized((prev) => !prev);
  };

  const toggleMenu = (key: MenuKey, e: React.MouseEvent) => {
    e.stopPropagation();
    setOpenMenu((prev) => (prev === key ? null : key));
  };

  const filteredDraftJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return jobsDraft
      .map((job, idx) => ({ job, idx }))
      .filter(({ job }) => {
        if (!q) return true;
        return (
          job.name.toLowerCase().includes(q) ||
          String(job.r).includes(q) ||
          String(job.p).includes(q) ||
          String(job.d).includes(q)
        );
      });
  }, [jobsDraft, searchQuery]);

  const pdfArtifact = artifacts.find((a) => a.name === 'EDF_Real_Time_Scheduling_3CPUs_Report.pdf');
  const g1Artifact = artifacts.find((a) => a.name === 'g_1.png');
  const g2Artifact = artifacts.find((a) => a.name === 'g_2.png');

  const isAr = lang === 'ar';
  const activeStratMeta = STRATEGY_DESCRIPTIONS[runData?.strategy || strategy];
  const selectedJob = jobsDraft[selectedJobIndex] || jobsDraft[0];

  return (
    <div className="min-h-screen w-full relative flex flex-col justify-between text-edf-text">
      {/* طبقة شبكة سطح المكتب */}
      <div className="fixed inset-0 desktop-grid-overlay pointer-events-none z-0" />

      {/* أيقونات سطح المكتب على الجانب الأيمن */}
      <aside
        className="fixed top-4 right-4 z-10 flex flex-col gap-3 max-w-[110px]"
        aria-label={isAr ? 'أيقونات سطح المكتب' : 'Desktop icons'}
      >
        <button
          type="button"
          onClick={restoreOrFocusWindow}
          className="group flex flex-col items-center gap-1 p-2 rounded-xl hover:bg-white/15 active:bg-white/25 transition text-center focus:outline-none focus:ring-2 focus:ring-sky-400 cursor-pointer"
          title={isAr ? 'فتح مجدول EDF' : 'Open EDF Real-Time Scheduler'}
        >
          <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-sky-400 via-blue-600 to-indigo-900 shadow-lg flex items-center justify-center border border-white/30 group-hover:scale-105 transition">
            <svg className="w-6 h-6 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M4 19V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14" />
              <path d="M8 9h8M8 13h6M8 17h4" />
              <circle cx="18" cy="18" r="3.5" className="fill-sky-400 stroke-slate-950" />
            </svg>
          </div>
          <span className="text-[11px] font-medium text-white drop-shadow leading-tight">EDF Scheduler</span>
        </button>

        <button
          type="button"
          onClick={() => {
            restoreOrFocusWindow();
            setActiveTab('terminal');
          }}
          className="group flex flex-col items-center gap-1 p-2 rounded-xl hover:bg-white/15 active:bg-white/25 transition text-center focus:outline-none focus:ring-2 focus:ring-sky-400 cursor-pointer"
          title={isAr ? 'فتح الطرفية وملف main.py' : 'Open Terminal & main.py'}
        >
          <div className="w-11 h-11 rounded-xl bg-white/95 shadow-md flex items-center justify-center border border-slate-300 group-hover:scale-105 transition">
            <svg className="w-6 h-6 text-edf-blue" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <path d="M8 13h8M8 17h5" />
            </svg>
          </div>
          <span className="text-[11px] font-medium text-white/95 drop-shadow leading-tight break-all">main.py</span>
        </button>

        <button
          type="button"
          onClick={() => {
            restoreOrFocusWindow();
            setActiveTab('report');
          }}
          className="group flex flex-col items-center gap-1 p-2 rounded-xl hover:bg-white/15 active:bg-white/25 transition text-center focus:outline-none focus:ring-2 focus:ring-sky-400 cursor-pointer"
          title={isAr ? 'عرض التقرير النهائي PDF' : 'Open 7-Page PDF Report'}
        >
          <div className="w-11 h-11 rounded-xl bg-white/95 shadow-md flex items-center justify-center border border-slate-300 group-hover:scale-105 transition">
            <FileText className="w-6 h-6 text-red-700" />
          </div>
          <span className="text-[11px] font-medium text-white/95 drop-shadow leading-tight">Report PDF</span>
        </button>

        <button
          type="button"
          onClick={() => {
            restoreOrFocusWindow();
            executeWithParams();
          }}
          className="group flex flex-col items-center gap-1 p-2 rounded-xl hover:bg-white/15 active:bg-white/25 transition text-center focus:outline-none focus:ring-2 focus:ring-sky-400 cursor-pointer"
          title={isAr ? 'تشغيل وفحص جدولة EDF' : 'Run & Verify EDF'}
        >
          <div className="w-11 h-11 rounded-xl bg-emerald-600/90 shadow-md flex items-center justify-center border border-emerald-300/40 group-hover:scale-105 transition">
            <svg className="w-6 h-6 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
            </svg>
          </div>
          <span className="text-[11px] font-medium text-white/95 drop-shadow leading-tight">
            {isAr ? 'تشغيل EDF' : 'Run EDF'}
          </span>
        </button>
        <button
          type="button"
          onClick={openVideoWindow}
          className="group flex flex-col items-center gap-1 p-2 rounded-xl hover:bg-white/15 active:bg-white/25 transition text-center focus:outline-none focus:ring-2 focus:ring-rose-400 cursor-pointer"
          title={isAr ? 'فتح أداة تحويل HTML إلى فيديو (MP4)' : 'Open HTML to Video (MP4) Converter'}
        >
          <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-rose-500 via-red-600 to-amber-600 shadow-lg flex items-center justify-center border border-white/30 group-hover:scale-105 transition">
            <Film className="w-6 h-6 text-white" />
          </div>
          <span className="text-[11px] font-medium text-white/95 drop-shadow leading-tight">
            {isAr ? 'تحويل HTML إلى فيديو' : 'HTML to Video'}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            restoreOrFocusWindow();
            setActiveTab('detectors');
          }}
          className="group flex flex-col items-center gap-1 p-2 rounded-xl hover:bg-white/15 active:bg-white/25 transition text-center focus:outline-none focus:ring-2 focus:ring-emerald-400 cursor-pointer"
          title={isAr ? 'كاشفات الاقتباس (ZeroGPT / Intenta / Getsolved)' : 'Plagiarism Detectors (ZeroGPT / Intenta / Getsolved)'}
        >
          <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-emerald-500 via-teal-600 to-cyan-800 shadow-lg flex items-center justify-center border border-white/30 group-hover:scale-105 transition">
            <ShieldCheck className="w-6 h-6 text-white" />
          </div>
          <span className="text-[11px] font-medium text-white/95 drop-shadow leading-tight">
            {isAr ? 'فحص الاقتباس' : 'AI Detectors'}
          </span>
        </button>
      </aside>

      {/* منطقة عرض النافذة الرئيسية */}
      <main className="relative z-20 flex-1 flex items-center justify-center p-2 sm:p-5 md:p-7">
        {/* نافذة برنامج EDF الرئيسية */}
        {!isClosed && !isMinimized && (
          <section
            id="edfWindow"
            onMouseDown={() => setActiveDesktopWindow('edf')}
            aria-label={isAr ? 'نافذة مجدول EDF' : 'EDF Real-Time Scheduler Window'}
            className={`window-shadow bg-edf-surface flex flex-col transition-all duration-150 overflow-hidden ${
              activeDesktopWindow === 'edf' ? 'relative z-30' : 'relative z-20'
            } ${
              isMaximized
                ? 'max-w-none w-full min-h-[calc(100vh-56px)] rounded-none'
                : 'w-full max-w-[1260px] rounded-xl min-h-[620px]'
            }`}
            style={{
              transform: isMaximized ? 'translate(0px, 0px)' : `translate(${dragOffset.x}px, ${dragOffset.y}px)`,
            }}
          >
            {/* شريط العنوان العلوي للنافذة */}
            <header
              id="windowTitleBar"
              onMouseDown={handleTitleMouseDown}
              className="bg-gradient-to-r from-edf-navy via-edf-blue to-edf-navy text-white px-3 py-2 flex items-center justify-between gap-2 cursor-move select-none border-b border-white/10"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-6 h-6 rounded-md bg-sky-400/20 border border-sky-300/40 flex items-center justify-center shrink-0">
                  <svg className="w-4 h-4 text-sky-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
                  </svg>
                </div>
                <div className="flex items-center gap-2 truncate">
                  <span className="font-bold text-xs sm:text-sm tracking-wide truncate">EDF Real-Time Scheduler</span>
                  <span className="hidden sm:inline-block text-sky-200/80 text-xs">—</span>
                  <span className="hidden sm:inline-block text-xs text-sky-100 font-mono-tabular truncate">
                    edf_project ({baseCpus} CPUs)
                  </span>
                  {isDirty && (
                    <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-amber-400/25 text-amber-200 border border-amber-300/40">
                      {isAr ? 'معدّل' : 'Modified'}
                    </span>
                  )}
                </div>
              </div>

              {/* أزرار التحكم بالنافذة (تصغير، تكبير، إغلاق) */}
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setIsMinimized(true);
                    showNotification(
                      isAr ? 'تم تصغير النافذة إلى شريط المهام السفلي.' : 'Window minimized to taskbar.',
                      'info'
                    );
                  }}
                  aria-label={isAr ? 'تصغير النافذة' : 'Minimize window'}
                  title={isAr ? 'تصغير إلى شريط المهام' : 'Minimize'}
                  className="w-7 h-7 rounded-md hover:bg-white/15 active:bg-white/25 flex items-center justify-center transition focus:outline-none focus:ring-2 focus:ring-sky-300 cursor-pointer"
                >
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                </button>

                <button
                  type="button"
                  onClick={toggleMaximizeWindow}
                  aria-label={isAr ? 'تكبير أو استعادة النافذة' : 'Maximize or restore window'}
                  title={isAr ? 'تكبير / استعادة' : 'Maximize / Restore'}
                  className="w-7 h-7 rounded-md hover:bg-white/15 active:bg-white/25 flex items-center justify-center transition focus:outline-none focus:ring-2 focus:ring-sky-300 cursor-pointer"
                >
                  {isMaximized ? (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <rect x="7" y="4" width="13" height="13" rx="1.5" />
                      <path d="M4 9v11h11" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <rect x="4" y="4" width="16" height="16" rx="2" />
                    </svg>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setIsClosed(true)}
                  aria-label={isAr ? 'إغلاق النافذة' : 'Close window'}
                  title={isAr ? 'إغلاق النافذة' : 'Close'}
                  className="w-7 h-7 rounded-md hover:bg-red-600 active:bg-red-700 flex items-center justify-center transition focus:outline-none focus:ring-2 focus:ring-red-300 cursor-pointer"
                >
                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
            </header>

            {/* شريط القوائم المنسدلة (ملف، تحرير، عرض، أدوات، مساعدة) */}
            <nav
              aria-label={isAr ? 'القائمة الرئيسية للبرنامج' : 'Main menu'}
              className="bg-[#e9eff6] border-b border-edf-border px-2 py-1 flex flex-wrap items-center gap-1 relative z-30 text-xs sm:text-[13px]"
            >
              {/* قائمة ملف */}
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => toggleMenu('file', e)}
                  className="px-2.5 py-1 rounded-md font-medium text-edf-text hover:bg-white hover:shadow-sm transition cursor-pointer"
                >
                  {isAr ? 'ملف' : 'File'}
                </button>
                {openMenu === 'file' && (
                  <div className="menu-anim absolute top-full right-0 mt-1 w-64 rounded-lg bg-white border border-edf-border shadow-xl py-1 z-40">
                    <button
                      type="button"
                      onClick={() => {
                        executeWithParams();
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'تشغيل الجدولة الآن' : 'Run Scheduler Now'}</span>
                      <span className="text-[11px] text-edf-muted font-mono-tabular">EDF</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        handleReset();
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'استعادة المسألة الأصلية (10 مهام)' : 'Reset Original 10 Jobs'}</span>
                      <span className="text-[11px] text-edf-muted">Reset</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        exportCsvReport();
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'تصدير المهام CSV' : 'Export Jobs CSV'}</span>
                      <span className="text-[11px] text-edf-muted">CSV</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('report');
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'فتح تقرير PDF (7 صفحات)' : 'Open 7-Page PDF Report'}</span>
                      <span className="text-[11px] text-edf-accent font-semibold">PDF</span>
                    </button>
                    <div className="my-1 border-t border-slate-200" />
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        setIsClosed(true);
                      }}
                      className="w-full px-3 py-1.5 text-start text-red-700 hover:bg-red-50 flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'إغلاق النافذة' : 'Close Window'}</span>
                      <span className="text-[11px] font-mono-tabular">Alt+F4</span>
                    </button>
                  </div>
                )}
              </div>

              {/* قائمة تحرير */}
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => toggleMenu('edit', e)}
                  className="px-2.5 py-1 rounded-md font-medium text-edf-text hover:bg-white hover:shadow-sm transition cursor-pointer"
                >
                  {isAr ? 'تحرير' : 'Edit'}
                </button>
                {openMenu === 'edit' && (
                  <div className="menu-anim absolute top-full right-0 mt-1 w-60 rounded-lg bg-white border border-edf-border shadow-xl py-1 z-40">
                    <button
                      type="button"
                      onClick={() => {
                        addJob();
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'إضافة مهمة جديدة' : 'Add New Job'}</span>
                      <span className="text-[11px] text-edf-muted">+ Job</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('jobs');
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'تعديل جدول المهام (r, p, d)' : 'Edit Jobs Table (r, p, d)'}</span>
                      <span className="text-[11px] text-edf-muted">Tab 1</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        handleReset();
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'إرجاع القيم الأصلية' : 'Restore Defaults'}</span>
                      <span className="text-[11px] text-edf-muted">j1–j10</span>
                    </button>
                  </div>
                )}
              </div>

              {/* قائمة عرض */}
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => toggleMenu('view', e)}
                  className="px-2.5 py-1 rounded-md font-medium text-edf-text hover:bg-white hover:shadow-sm transition cursor-pointer"
                >
                  {isAr ? 'عرض' : 'View'}
                </button>
                {openMenu === 'view' && (
                  <div className="menu-anim absolute top-full right-0 mt-1 w-64 rounded-lg bg-white border border-edf-border shadow-xl py-1 z-40">
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('jobs');
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? '1. المسألة والإثبات والحل' : '1. Problem, Proof & Solution'}</span>
                      <span className="text-[11px] text-edf-accent font-semibold">1</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('gantt');
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? '2. مخططات جانت وجداول التحقق' : '2. Gantt Charts & Verification'}</span>
                      <span className="text-[11px] text-edf-accent font-semibold">2</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('terminal');
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? '3. الطرفية وملفات المشروع' : '3. Terminal & Repository'}</span>
                      <span className="text-[11px] text-edf-accent font-semibold">3</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTab('report');
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? '4. التقرير PDF (7 صفحات)' : '4. Final 7-Page PDF Report'}</span>
                      <span className="text-[11px] text-edf-accent font-semibold">4</span>
                    </button>
                    <div className="my-1 border-t border-slate-200" />
                    <button
                      type="button"
                      onClick={() => {
                        setSidebarVisible((v) => !v);
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'إظهار / إخفاء الشجرة الجانبية' : 'Toggle Sidebar Tree'}</span>
                      <span className="text-[11px] text-edf-muted">{sidebarVisible ? 'ON' : 'OFF'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLang((l) => (l === 'ar' ? 'en' : 'ar'));
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'تبديل اللغة إلى English' : 'Switch Language to العربية'}</span>
                      <span className="text-[11px] text-edf-muted">{isAr ? 'EN' : 'AR'}</span>
                    </button>
                  </div>
                )}
              </div>

              {/* قائمة أدوات */}
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => toggleMenu('tools', e)}
                  className="px-2.5 py-1 rounded-md font-medium text-edf-text hover:bg-white hover:shadow-sm transition cursor-pointer"
                >
                  {isAr ? 'أدوات' : 'Tools'}
                </button>
                {openMenu === 'tools' && (
                  <div className="menu-anim absolute top-full right-0 mt-1 w-64 rounded-lg bg-white border border-edf-border shadow-xl py-1 z-40">
                    <button
                      type="button"
                      onClick={() => {
                        executeWithParams();
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'إعادة تشغيل خوارزمية EDF' : 'Re-run EDF Scheduler'}</span>
                      <span className="text-[11px] text-emerald-700 font-semibold">Run</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setChartView((v) => (v === 'interactive' ? 'png' : 'interactive'));
                        setActiveTab('gantt');
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>
                        {chartView === 'interactive'
                          ? isAr
                            ? 'عرض صور PNG (g_1 / g_2)'
                            : 'Switch to PNG Charts'
                          : isAr
                          ? 'عرض مخطط جانت التفاعلي'
                          : 'Switch to Interactive Gantt'}
                      </span>
                      <span className="text-[11px] text-edf-muted">Gantt</span>
                    </button>
                    <div className="my-1 border-t border-slate-200" />
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        triggerLiveEdfVideoGeneration();
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-rose-50 text-rose-700 font-semibold flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'توليد فيديو للعمل الحالي (HD)' : 'Generate Current Work Video (HD)'}</span>
                      <span className="text-[11px] text-rose-600 font-mono-tabular">MP4</span>
                    </button>
                  </div>
                )}
              </div>

              {/* قائمة مساعدة */}
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => toggleMenu('help', e)}
                  className="px-2.5 py-1 rounded-md font-medium text-edf-text hover:bg-white hover:shadow-sm transition cursor-pointer"
                >
                  {isAr ? 'مساعدة' : 'Help'}
                </button>
                {openMenu === 'help' && (
                  <div className="menu-anim absolute top-full right-0 mt-1 w-64 rounded-lg bg-white border border-edf-border shadow-xl py-1 z-40">
                    <button
                      type="button"
                      onClick={() => {
                        showNotification(
                          isAr
                            ? 'مشروع نظم التشغيل: جدولة 10 مهام زمن حقيقي بخوارزمية EDF على 3 معالجات متماثلة مع توليد g_1.png و g_2.png وتقرير PDF من 7 صفحات (بما في ذلك صفحة الغلاف).'
                            : 'OS Mini Project: Real-time EDF scheduling for 10 jobs on 3 identical CPUs with real Python execution, PNG charts, and 7-page PDF deliverable (including cover page).',
                          'info'
                        );
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'حول مشروع EDF' : 'About EDF Mini Project'}</span>
                      <span className="text-[11px] text-edf-muted font-mono-tabular">OS</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        showNotification(
                          isAr
                            ? 'يمكنك تعديل قيم r و p و d أو استراتيجية الحل ثم الضغط على تشغيل الجدولة لتحديث المخططات وتقرير PDF فوراً.'
                            : 'Edit r/p/d values or switch the solution strategy, then click Run to regenerate all charts and the 7-page PDF.',
                          'info'
                        );
                        setOpenMenu(null);
                      }}
                      className="w-full px-3 py-1.5 text-start hover:bg-edf-surface flex items-center justify-between cursor-pointer"
                    >
                      <span>{isAr ? 'دليل الاستخدام السريع' : 'Quick Usage Guide'}</span>
                      <span className="text-[11px] text-edf-muted">?</span>
                    </button>
                  </div>
                )}
              </div>
            </nav>

            {/* شريط الأدوات السريعة */}
            <div
              aria-label={isAr ? 'شريط الأدوات السريعة' : 'Quick toolbar'}
              className="bg-[#f8fafc] border-b border-edf-border px-3 py-2 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {/* تشغيل main.py */}
                <button
                  type="button"
                  disabled={running || loading}
                  onClick={() => executeWithParams()}
                  title={isAr ? 'تشغيل الجدولة' : 'Run EDF Scheduler'}
                  className="px-2.5 py-1.5 rounded-lg bg-edf-blue hover:bg-edf-navy text-white border border-edf-navy transition flex items-center gap-1.5 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-sky-400 disabled:opacity-60 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 shrink-0" />
                  <span>{running ? (isAr ? 'جارٍ التشغيل...' : 'Running...') : isAr ? 'تشغيل الجدولة' : 'Run'}</span>
                </button>

                {/* استعادة المسألة الأصلية */}
                <button
                  type="button"
                  disabled={running}
                  onClick={handleReset}
                  title={isAr ? 'استعادة المسألة الأصلية' : 'Reset Original Problem'}
                  className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-blue-50 active:bg-blue-100 border border-slate-200 text-edf-blue transition flex items-center gap-1.5 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-sky-400 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden md:inline">{isAr ? 'استعادة الأصلية' : 'Reset'}</span>
                </button>

                <span className="h-5 w-px bg-slate-300 mx-0.5" />

                {/* إضافة مهمة */}
                <button
                  type="button"
                  onClick={addJob}
                  title={isAr ? 'إضافة مهمة جديدة' : 'Add Job'}
                  className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-emerald-50 active:bg-emerald-100 border border-slate-200 text-emerald-700 transition flex items-center gap-1.5 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-emerald-400 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">{isAr ? 'إضافة مهمة' : 'Add Job'}</span>
                </button>

                {/* مخططات جانت */}
                <button
                  type="button"
                  onClick={() => setActiveTab('gantt')}
                  title={isAr ? 'عرض مخططات جانت' : 'View Gantt Charts'}
                  className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-sky-50 border border-slate-200 text-edf-accent transition flex items-center gap-1.5 text-xs font-medium cursor-pointer"
                >
                  <span>{isAr ? 'مخططات جانت' : 'Gantt'}</span>
                </button>

                {/* التقرير PDF */}
                <button
                  type="button"
                  onClick={() => setActiveTab('report')}
                  title={isAr ? 'عرض تقرير PDF النهائي' : 'Open PDF Report'}
                  className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-red-50 border border-slate-200 text-red-700 transition flex items-center gap-1.5 text-xs font-medium cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">PDF (8p)</span>
                </button>

                {/* كاشفات الاقتباس */}
                <button
                  type="button"
                  onClick={() => setActiveTab('detectors')}
                  title={isAr ? 'كاشفات الاقتباس الثلاثة (ZeroGPT / Intenta / Getsolved)' : 'Plagiarism & AI Detectors'}
                  className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-emerald-50 border border-slate-200 text-emerald-800 transition flex items-center gap-1.5 text-xs font-semibold cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">{isAr ? 'كشف الاقتباس (3)' : 'Detectors (3)'}</span>
                </button>

                {/* توليد فيديو HD للعمل الحالي */}
                <button
                  type="button"
                  onClick={triggerLiveEdfVideoGeneration}
                  title={isAr ? 'توليد فيديو HD لبيئة عمل EDF الحالية ومخرجاتها فقط' : 'Generate 1080p HD Video of Current EDF Work'}
                  className="px-2.5 py-1.5 rounded-lg bg-gradient-to-r from-rose-600 to-red-600 hover:from-rose-700 hover:to-red-700 text-white border border-rose-700 shadow-xs transition flex items-center gap-1.5 text-xs font-semibold cursor-pointer"
                >
                  <Film className="w-3.5 h-3.5 shrink-0" />
                  <span>{isAr ? 'توليد فيديو للعمل الحالي (HD)' : 'EDF Video (HD)'}</span>
                </button>

                {/* تبديل اللغة */}
                <div className="flex items-center gap-0.5 p-0.5 bg-slate-200/70 border border-slate-300 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setLang('ar')}
                    className={`px-2 py-1 text-[11px] font-semibold rounded transition cursor-pointer ${
                      lang === 'ar' ? 'bg-white text-edf-navy shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    العربية
                  </button>
                  <button
                    type="button"
                    onClick={() => setLang('en')}
                    className={`px-2 py-1 text-[11px] font-semibold rounded transition cursor-pointer ${
                      lang === 'en' ? 'bg-white text-edf-navy shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    English
                  </button>
                </div>
              </div>

              {/* مربع بحث سريع في المهام */}
              <div className="relative w-full sm:w-52">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={isAr ? 'بحث عن مهمة (مثل j5 أو j8)...' : 'Filter jobs (e.g. j5, j8)...'}
                  aria-label={isAr ? 'بحث عن مهمة' : 'Filter jobs'}
                  className="w-full pr-8 pl-3 py-1.5 text-xs rounded-lg bg-white border border-slate-300 text-edf-text placeholder:text-slate-400 focus:outline-none focus:border-edf-accent focus:ring-2 focus:ring-sky-200"
                />
                <svg
                  className="w-3.5 h-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                >
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </div>
            </div>

            {/* شريط التنبيهات داخل النافذة */}
            {(notification || error) && (
              <div
                className={`px-4 py-2 text-xs font-medium flex items-center justify-between gap-2 border-b transition-all ${
                  error || notification?.tone === 'warning'
                    ? 'bg-amber-50 text-amber-900 border-amber-200'
                    : notification?.tone === 'success'
                    ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                    : 'bg-blue-50 text-blue-900 border-blue-200'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      error || notification?.tone === 'warning'
                        ? 'bg-amber-600'
                        : notification?.tone === 'success'
                        ? 'bg-emerald-600'
                        : 'bg-blue-600'
                    }`}
                  />
                  <span>{error || notification?.message}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setNotification(null);
                    setError(null);
                  }}
                  className="text-xs opacity-70 hover:opacity-100 px-1.5 py-0.5 rounded cursor-pointer"
                >
                  {isAr ? 'إغلاق' : 'Dismiss'}
                </button>
              </div>
            )}

            {/* جسم النافذة الرئيسي: الشجرة الجانبية + مساحة العمل */}
            <div className="flex-1 flex flex-col md:flex-row min-h-[460px]">
              {/* شجرة التنقل الجانبية */}
              {sidebarVisible && (
                <aside
                  id="sidebarTree"
                  aria-label={isAr ? 'شجرة مكونات مشروع EDF' : 'EDF Project Tree'}
                  className="w-full md:w-64 lg:w-72 bg-white border-b md:border-b-0 md:border-l border-edf-border p-3 flex flex-col justify-between shrink-0"
                >
                  <div className="space-y-3 overflow-y-auto max-h-[520px]">
                    <div>
                      <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-slate-100">
                        <span className="text-xs font-bold text-edf-navy tracking-wide">
                          {isAr ? 'هيكل مشروع EDF' : 'EDF PROJECT TREE'}
                        </span>
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-50 text-edf-blue font-semibold font-mono-tabular">
                          {jobsDraft.length} {isAr ? 'مهام' : 'jobs'}
                        </span>
                      </div>

                      {/* أقسام التبويبات */}
                      <ul className="space-y-1 text-xs">
                        <li>
                          <div className="px-2 py-1.5 rounded-lg bg-edf-navy/5 font-bold text-edf-navy flex items-center gap-2">
                            <svg className="w-4 h-4 text-edf-blue shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                            </svg>
                            <span className="truncate font-mono-tabular">edf_project/</span>
                          </div>
                        </li>
                        <li>
                          <ul className="mr-3 pr-2.5 border-r border-slate-200 space-y-1 mt-1">
                            {[
                              { key: 'jobs' as WorkspaceTab, ar: '1. المسألة والإثبات والحل', en: '1. Jobs, Proof & Solution' },
                              { key: 'gantt' as WorkspaceTab, ar: '2. مخططات جانت والتحقق', en: '2. Gantt & Verification' },
                              { key: 'terminal' as WorkspaceTab, ar: '3. الطرفية والملفات', en: '3. Terminal & Files' },
                              { key: 'report' as WorkspaceTab, ar: '4. التقرير PDF (8 صفحات)', en: '4. 8-Page PDF Report' },
                              { key: 'detectors' as WorkspaceTab, ar: '5. فحص الاقتباس (3 أنظمة)', en: '5. Plagiarism Detectors (3)' },
                            ].map((item) => {
                              const active = activeTab === item.key;
                              return (
                                <li key={item.key}>
                                  <button
                                    type="button"
                                    onClick={() => setActiveTab(item.key)}
                                    className={`w-full text-start px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 transition cursor-pointer ${
                                      active
                                        ? 'bg-edf-blue text-white font-semibold shadow-2xs'
                                        : 'text-edf-text hover:bg-edf-surface'
                                    }`}
                                  >
                                    <span className="truncate">{isAr ? item.ar : item.en}</span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </li>
                      </ul>
                    </div>

                    {/* قائمة المهام العشر في الشجرة */}
                    <div>
                      <div className="text-[11px] font-bold text-edf-muted mb-1.5 px-1">
                        {isAr ? 'المهام الحقيقية (r, p, d)' : 'REAL-TIME JOBS (r, p, d)'}
                      </div>
                      <ul className="space-y-0.5 text-xs max-h-56 overflow-y-auto pr-1">
                        {jobsDraft.map((job, idx) => {
                          const chkSol = runData?.solution.checks.find((c) => c.name === job.name);
                          const isSel = idx === selectedJobIndex;
                          return (
                            <li key={`${job.name}-${idx}`}>
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedJobIndex(idx);
                                  setActiveTab('jobs');
                                }}
                                className={`w-full px-2.5 py-1 rounded-md flex items-center justify-between gap-2 transition cursor-pointer ${
                                  isSel
                                    ? 'bg-sky-50 border border-sky-200 text-edf-navy font-semibold'
                                    : 'text-edf-text hover:bg-edf-surface'
                                }`}
                              >
                                <span className="font-mono-tabular font-semibold">{job.name}</span>
                                <span className="text-[10.5px] font-mono-tabular text-edf-muted">
                                  r={job.r} p={job.p} d={job.d}
                                </span>
                                <span
                                  className={`w-2 h-2 rounded-full shrink-0 ${
                                    chkSol ? (chkSol.ok ? 'bg-emerald-600' : 'bg-red-600') : 'bg-slate-400'
                                  }`}
                                />
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  </div>

                  {/* ملخص حالة وحدة EDF */}
                  <div className="mt-4 p-2.5 rounded-lg bg-edf-surface border border-slate-200 text-[11px] space-y-1 font-mono-tabular">
                    <div className="flex items-center justify-between text-edf-muted">
                      <span>{isAr ? 'المعالجات:' : 'CPUs:'}</span>
                      <span className="font-semibold text-edf-text">{baseCpus} Identical</span>
                    </div>
                    <div className="flex items-center justify-between text-edf-muted">
                      <span>{isAr ? 'إجمالي العمل:' : 'Sum(p):'}</span>
                      <span className="font-semibold text-edf-text">
                        {runData?.feasibility.totalWork ?? 71} / {runData?.feasibility.totalCapacity ?? 60}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-edf-muted">
                      <span>{isAr ? 'السياسة:' : 'Policy:'}</span>
                      <span className="font-semibold text-edf-text">{mode}</span>
                    </div>
                    <div className="flex items-center justify-between text-edf-muted">
                      <span>{isAr ? 'النتيجة بعد الحل:' : 'After Solution:'}</span>
                      <span
                        className={`font-semibold ${
                          (runData?.solution.missed.length ?? 0) === 0 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {runData ? `${runData.solution.missed.length} missed` : '0 missed'}
                      </span>
                    </div>
                  </div>
                </aside>
              )}

              {/* مساحة العمل الرئيسية */}
              <div className="flex-1 flex flex-col bg-edf-surface min-w-0">
                {/* التبويبات العلوية لمساحة العمل */}
                <div
                  className="bg-[#eef3f8] border-b border-edf-border px-3 pt-2 flex items-center gap-1.5 overflow-x-auto"
                  role="tablist"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'jobs'}
                    onClick={() => setActiveTab('jobs')}
                    className={`px-3.5 py-2 rounded-t-lg text-xs sm:text-[13px] flex items-center gap-2 shrink-0 cursor-pointer transition ${
                      activeTab === 'jobs'
                        ? 'font-semibold bg-white text-edf-navy border-t border-x border-edf-border -mb-px'
                        : 'font-medium text-edf-muted hover:text-edf-text hover:bg-white/60'
                    }`}
                  >
                    <svg className="w-4 h-4 text-edf-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <line x1="3" y1="9" x2="21" y2="9" />
                      <line x1="3" y1="15" x2="21" y2="15" />
                      <line x1="9" y1="3" x2="9" y2="21" />
                    </svg>
                    <span>{isAr ? '1. بيانات المهام والإثبات والحل' : '1. Jobs, Proof & Solution'}</span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'gantt'}
                    onClick={() => setActiveTab('gantt')}
                    className={`px-3.5 py-2 rounded-t-lg text-xs sm:text-[13px] flex items-center gap-2 shrink-0 cursor-pointer transition ${
                      activeTab === 'gantt'
                        ? 'font-semibold bg-white text-edf-navy border-t border-x border-edf-border -mb-px'
                        : 'font-medium text-edf-muted hover:text-edf-text hover:bg-white/60'
                    }`}
                  >
                    <svg className="w-4 h-4 text-emerald-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
                    </svg>
                    <span>{isAr ? '2. مخططات جانت وجداول التحقق' : '2. Gantt Charts & Verification'}</span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'terminal'}
                    onClick={() => setActiveTab('terminal')}
                    className={`px-3.5 py-2 rounded-t-lg text-xs sm:text-[13px] flex items-center gap-2 shrink-0 cursor-pointer transition ${
                      activeTab === 'terminal'
                        ? 'font-semibold bg-white text-edf-navy border-t border-x border-edf-border -mb-px'
                        : 'font-medium text-edf-muted hover:text-edf-text hover:bg-white/60'
                    }`}
                  >
                    <svg className="w-4 h-4 text-edf-blue" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <polyline points="4 17 10 11 4 5" />
                      <line x1="12" y1="19" x2="20" y2="19" />
                    </svg>
                    <span>{isAr ? '3. الطرفية وملفات المشروع' : '3. Terminal & Repository'}</span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'report'}
                    onClick={() => setActiveTab('report')}
                    className={`px-3.5 py-2 rounded-t-lg text-xs sm:text-[13px] flex items-center gap-2 shrink-0 cursor-pointer transition ${
                      activeTab === 'report'
                        ? 'font-semibold bg-white text-edf-navy border-t border-x border-edf-border -mb-px'
                        : 'font-medium text-edf-muted hover:text-edf-text hover:bg-white/60'
                    }`}
                  >
                    <FileText className="w-4 h-4 text-red-700" />
                    <span>{isAr ? '4. التقرير النهائي (PDF)' : '4. Final PDF Report'}</span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'detectors'}
                    onClick={() => setActiveTab('detectors')}
                    className={`px-3.5 py-2 rounded-t-lg text-xs sm:text-[13px] flex items-center gap-2 shrink-0 cursor-pointer transition ${
                      activeTab === 'detectors'
                        ? 'font-semibold bg-white text-edf-navy border-t border-x border-edf-border -mb-px'
                        : 'font-medium text-edf-muted hover:text-edf-text hover:bg-white/60'
                    }`}
                  >
                    <ShieldCheck className="w-4 h-4 text-emerald-700" />
                    <span>{isAr ? '5. كاشفات الاقتباس (3)' : '5. Plagiarism Detectors (3)'}</span>
                  </button>
                </div>

                {/* بطاقات KPI العلوية داخل مساحة العمل */}
                <div className="p-3 sm:p-4 space-y-4 flex-1 overflow-y-auto">
                  {loading || !runData ? (
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                      {[0, 1, 2, 3].map((k) => (
                        <div key={k} className="bg-white border border-slate-200 rounded-lg p-3 h-20 animate-pulse" />
                      ))}
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                      <div className="bg-white rounded-lg p-3 border border-slate-200 shadow-2xs">
                        <div className="text-[11px] text-edf-muted">
                          {isAr ? 'إجمالي العمل مقابل السعة (3 CPUs)' : 'Total Work vs Capacity (3 CPUs)'}
                        </div>
                        <div className="text-lg font-bold text-edf-navy mt-0.5 font-mono-tabular">
                          {runData.feasibility.totalWork} / {runData.feasibility.totalCapacity}{' '}
                          <span className="text-xs font-normal text-edf-muted">{isAr ? 'وحدة' : 'units'}</span>
                        </div>
                        <div className="text-[11px] text-red-700 font-mono-tabular font-medium">
                          {runData.feasibility.capacityDeficit > 0
                            ? isAr
                              ? `عجز = ${runData.feasibility.capacityDeficit} في [0, ${runData.feasibility.maxDeadline}]`
                              : `Deficit = ${runData.feasibility.capacityDeficit} in [0, ${runData.feasibility.maxDeadline}]`
                            : isAr
                            ? 'السعة كافية'
                            : 'Capacity sufficient'}
                        </div>
                      </div>

                      <div className="bg-white rounded-lg p-3 border border-slate-200 shadow-2xs">
                        <div className="text-[11px] text-edf-muted">
                          {isAr
                            ? `المحاولة 1 — EDF (${runData.attempt1.cpus} معالجات)`
                            : `Attempt 1 — EDF (${runData.attempt1.cpus} CPUs)`}
                        </div>
                        <div className="text-lg font-bold text-edf-blue mt-0.5 font-mono-tabular">
                          {runData.attempt1.makespan}{' '}
                          <span className="text-xs font-normal text-edf-muted">{isAr ? 'وحدة' : 'units'}</span>
                        </div>
                        <div
                          className={`flex items-center gap-1 text-[11px] font-semibold ${
                            runData.attempt1.missed.length === 0 ? 'text-emerald-700' : 'text-red-700'
                          }`}
                        >
                          {runData.attempt1.missed.length === 0 ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>{isAr ? 'ناجحة (0 فائت)' : 'Passed (0 missed)'}</span>
                            </>
                          ) : (
                            <>
                              <XCircle className="w-3.5 h-3.5 shrink-0" />
                              <span>
                                {isAr
                                  ? `فشل (${runData.attempt1.missed.length} فائتة)`
                                  : `Failed (${runData.attempt1.missed.length} missed)`}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="bg-white rounded-lg p-3 border border-slate-200 shadow-2xs">
                        <div className="text-[11px] text-edf-muted">
                          {isAr
                            ? `بعد الحل (${runData.solCpus} معالجات · ${runData.solutionJobs.length} مهام)`
                            : `Solution (${runData.solCpus} CPUs · ${runData.solutionJobs.length} jobs)`}
                        </div>
                        <div className="text-lg font-bold text-emerald-700 mt-0.5 font-mono-tabular">
                          {runData.solution.makespan}{' '}
                          <span className="text-xs font-normal text-edf-muted">{isAr ? 'وحدة' : 'units'}</span>
                        </div>
                        <div
                          className={`flex items-center gap-1 text-[11px] font-semibold ${
                            runData.solution.missed.length === 0 ? 'text-emerald-700' : 'text-red-700'
                          }`}
                        >
                          {runData.solution.missed.length === 0 ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>{isAr ? 'نجاح 100% (0 فائت)' : '100% Met (0 missed)'}</span>
                            </>
                          ) : (
                            <>
                              <XCircle className="w-3.5 h-3.5 shrink-0" />
                              <span>{`${runData.solution.missed.length} missed`}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="bg-white rounded-lg p-3 border border-slate-200 shadow-2xs">
                        <div className="text-[11px] text-edf-muted">
                          {isAr ? 'الملفات التسليمية على القرص' : 'Deliverable Artifacts'}
                        </div>
                        <div className="text-lg font-bold text-edf-navy mt-0.5 font-mono-tabular">
                          {artifacts.length}{' '}
                          <span className="text-xs font-normal text-edf-muted">{isAr ? 'ملفات' : 'files'}</span>
                        </div>
                        <div className="text-[10.5px] text-edf-muted font-mono-tabular truncate">
                          {artifacts.map((a) => `${a.name} (${a.sizeHuman})`).join(' · ')}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* محتوى التبويب 1: جدول المهام + الإثبات الرياضي + الحل المقترح */}
                  {activeTab === 'jobs' && (
                    <div className="space-y-4">
                      {/* شريط إعدادات المعالجات وسياسة EDF واستراتيجية الحل */}
                      <div className="bg-white border border-edf-border rounded-lg p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="font-semibold text-edf-navy">
                          {isAr
                            ? 'مشروع نظم التشغيل: جدولة مهام الزمن الحقيقي (EDF) على 3 معالجات متماثلة'
                            : 'Operating Systems Mini Project: Scheduling Real-Time Jobs with EDF on 3 CPUs'}
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5">
                          <label className="flex items-center gap-1.5 bg-edf-surface border border-slate-200 rounded-lg px-2.5 py-1">
                            <span className="text-edf-muted font-medium">{isAr ? 'المعالجات:' : 'CPUs:'}</span>
                            <input
                              type="number"
                              min={1}
                              max={12}
                              value={baseCpus}
                              onChange={(e) => setBaseCpus(Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
                              className="w-12 text-center font-mono-tabular font-semibold text-edf-navy bg-white border border-slate-300 rounded px-1 py-0.5"
                            />
                          </label>

                          <label className="flex items-center gap-1.5 bg-edf-surface border border-slate-200 rounded-lg px-2.5 py-1">
                            <span className="text-edf-muted font-medium">{isAr ? 'السياسة:' : 'Mode:'}</span>
                            <select
                              value={mode}
                              onChange={(e) => {
                                const m = e.target.value as SchedulingMode;
                                setMode(m);
                                executeWithParams(jobsDraft, baseCpus, m, strategy);
                              }}
                              className="font-medium text-edf-navy bg-transparent focus:outline-none cursor-pointer"
                            >
                              <option value="non_preemptive">
                                {isAr ? 'إسناد لأول معالج متاح (Non-Preemptive EDF)' : 'First Available CPU (Non-Preemptive EDF)'}
                              </option>
                              <option value="preemptive">
                                {isAr ? 'EDF استباقي (Preemptive)' : 'Preemptive EDF (1 CPU/job)'}
                              </option>
                              <option value="edf_main">
                                {isAr ? 'تقطيع مرن (Moldable Slice EDF)' : 'Moldable Unit-Slice EDF'}
                              </option>
                            </select>
                          </label>

                          <label className="flex items-center gap-1.5 bg-edf-surface border border-slate-200 rounded-lg px-2.5 py-1">
                            <span className="text-edf-muted font-medium">{isAr ? 'الحل:' : 'Solution:'}</span>
                            <select
                              value={strategy}
                              onChange={(e) => {
                                const s = e.target.value as SolutionStrategy;
                                setStrategy(s);
                                executeWithParams(jobsDraft, baseCpus, mode, s);
                              }}
                              className="font-semibold text-edf-blue bg-transparent focus:outline-none cursor-pointer"
                            >
                              <option value="deadline_relaxation">
                                {isAr ? '1) تمديد المواعيد النهائية (3 CPUs)' : '1) Deadline Relaxation (3 CPUs)'}
                              </option>
                              <option value="burst_compression">
                                {isAr ? '2) تحسين أزمنة المعالجة — حفظ المواعيد (3 CPUs)' : '2) Burst-Time Optimization — Keep d (3 CPUs)'}
                              </option>
                              <option value="admission_control">
                                {isAr ? '3) استبعاد المهام المختنقة (3 CPUs)' : '3) Admission Control / Shedding (3 CPUs)'}
                              </option>
                              <option value="add_cpu_moldable">
                                {isAr ? '4) إضافة معالج رابع (4 CPUs)' : '4) Add 4th CPU (Hardware Scaling)'}
                              </option>
                            </select>
                          </label>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                        {/* جدول المدخلات القابل للتعديل */}
                        <div className="lg:col-span-6 bg-white border border-edf-border rounded-lg overflow-hidden flex flex-col">
                          <div className="px-4 py-2.5 border-b border-edf-border bg-[#f8fafc] flex items-center justify-between">
                            <span className="text-xs sm:text-sm font-bold text-edf-navy">
                              {isAr ? 'المهام الأصلية (r, p, d)' : 'Original Input Jobs (r, p, d)'}
                            </span>
                            <button
                              type="button"
                              onClick={addJob}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-edf-blue bg-blue-50 hover:bg-blue-100 rounded transition whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Plus className="w-3.5 h-3.5 shrink-0" />
                              <span>{isAr ? 'إضافة مهمة' : 'Add Job'}</span>
                            </button>
                          </div>

                          <div className="overflow-x-auto flex-1" dir="ltr">
                            <table className="w-full text-xs border-collapse">
                              <thead>
                                <tr className="bg-[#eef3f8] border-b border-edf-border text-edf-navy">
                                  <th className="py-2 px-3 text-left font-bold">Job</th>
                                  <th className="py-2 px-3 text-right font-bold">Release (r)</th>
                                  <th className="py-2 px-3 text-right font-bold">Burst (p)</th>
                                  <th className="py-2 px-3 text-right font-bold">Deadline (d)</th>
                                  <th className="py-2 px-3 text-right font-bold">Window (d-r)</th>
                                  <th className="py-2 px-3 text-center font-bold w-10"></th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100 font-mono-tabular">
                                {filteredDraftJobs.map(({ job, idx }) => {
                                  const win = job.d - job.r;
                                  const impossible = win < job.p;
                                  const isSel = idx === selectedJobIndex;
                                  return (
                                    <tr
                                      key={idx}
                                      onClick={() => setSelectedJobIndex(idx)}
                                      className={`transition ${isSel ? 'bg-sky-50/90' : 'hover:bg-slate-50'}`}
                                    >
                                      <td className="py-1.5 px-3">
                                        <input
                                          type="text"
                                          value={job.name}
                                          onChange={(e) => updateJobField(idx, 'name', e.target.value)}
                                          className="w-14 font-semibold text-edf-navy bg-white border border-slate-200 rounded px-2 py-1 focus:border-edf-accent focus:outline-none"
                                        />
                                      </td>
                                      <td className="py-1.5 px-3 text-right">
                                        <input
                                          type="number"
                                          min={0}
                                          value={job.r}
                                          onChange={(e) => updateJobField(idx, 'r', e.target.value)}
                                          className="w-14 text-right text-slate-800 bg-white border border-slate-200 rounded px-2 py-1 focus:border-edf-accent focus:outline-none"
                                        />
                                      </td>
                                      <td className="py-1.5 px-3 text-right">
                                        <input
                                          type="number"
                                          min={1}
                                          value={job.p}
                                          onChange={(e) => updateJobField(idx, 'p', e.target.value)}
                                          className="w-14 text-right text-slate-800 bg-white border border-slate-200 rounded px-2 py-1 focus:border-edf-accent focus:outline-none"
                                        />
                                      </td>
                                      <td className="py-1.5 px-3 text-right">
                                        <input
                                          type="number"
                                          min={1}
                                          value={job.d}
                                          onChange={(e) => updateJobField(idx, 'd', e.target.value)}
                                          className="w-14 text-right text-slate-800 bg-white border border-slate-200 rounded px-2 py-1 focus:border-edf-accent focus:outline-none"
                                        />
                                      </td>
                                      <td
                                        className={`py-1.5 px-3 text-right font-semibold ${
                                          impossible ? 'text-red-700' : 'text-slate-600'
                                        }`}
                                      >
                                        {win} {impossible ? `(< p=${job.p})` : ''}
                                      </td>
                                      <td className="py-1.5 px-3 text-center">
                                        <button
                                          type="button"
                                          onClick={() => removeJob(idx)}
                                          disabled={jobsDraft.length <= 1}
                                          title={isAr ? 'حذف' : 'Remove'}
                                          className="p-1 text-slate-400 hover:text-red-600 disabled:opacity-30 cursor-pointer"
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                        </button>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        {/* الإثبات الرياضي والحل المقترح */}
                        <div className="lg:col-span-6 bg-white border border-edf-border rounded-lg p-4 flex flex-col justify-between space-y-4">
                          {runData && (
                            <div className="space-y-4">
                              <div className="space-y-2">
                                <h3 className="text-xs sm:text-sm font-bold text-edf-navy">
                                  {isAr
                                    ? 'الإثبات الرياضي لاستحالة الجدولة الأصلية على 3 معالجات'
                                    : 'Mathematical Proof of Original Infeasibility on 3 CPUs'}
                                </h3>
                                <ul className="space-y-2 text-xs text-slate-700 leading-relaxed">
                                  {runData.feasibility.individuallyInfeasible.length > 0 && (
                                    <li className="bg-red-50 border border-red-200 rounded p-2.5 text-red-900">
                                      <span className="font-semibold">
                                        {isAr ? '1) استحالة فردية (r + p > d): ' : '1) Individual Infeasibility (r + p > d): '}
                                      </span>
                                      <span className="font-mono-tabular">
                                        {runData.feasibility.individuallyInfeasible
                                          .map((x) => `${x.name}: [${x.r}, ${x.d}] window=${x.window} < p=${x.p}`)
                                          .join(' · ')}
                                      </span>
                                    </li>
                                  )}
                                  <li className="bg-edf-surface border border-slate-200 rounded p-2.5">
                                    <span className="font-semibold text-edf-navy">
                                      {isAr ? '2) عجز السعة الكلية: ' : '2) Aggregate Capacity Deficit: '}
                                    </span>
                                    <span className="font-mono-tabular">
                                      {isAr
                                        ? `مجموع العمل = ${runData.feasibility.totalWork} وحدة، بينما أقصى سعة لـ ${runData.baseCpus} معالجات حتى d=${runData.feasibility.maxDeadline} هي ${runData.feasibility.totalCapacity} وحدة (عجز ${runData.feasibility.capacityDeficit} وحدة).`
                                        : `Total work = ${runData.feasibility.totalWork} units > ${runData.baseCpus} × ${runData.feasibility.maxDeadline} = ${runData.feasibility.totalCapacity} max CPU-units (deficit = ${runData.feasibility.capacityDeficit}).`}
                                    </span>
                                  </li>
                                  <li className="bg-edf-surface border border-slate-200 rounded p-2.5">
                                    <span className="font-semibold text-edf-navy">
                                      {isAr ? '3) الحجب غير الاستباقي: ' : '3) Non-Preemptive Blocking: '}
                                    </span>
                                    <span>
                                      {isAr
                                        ? 'عند t=1 تنشغل المعالجات الثلاثة بمهام j1 وj7 وj4 حتى t=6، فتصل j6 عند t=2 بموعد d=5 وتنتظر حتى t=6 فتتجاوز موعدها.'
                                        : 'At t=1 all 3 CPUs become occupied until t=6, blocking j6 (r=2, p=2, d=5) past its deadline.'}
                                    </span>
                                  </li>
                                </ul>
                              </div>

                              <div className="border-t border-slate-200 pt-3 space-y-2">
                                <h3 className="text-xs sm:text-sm font-bold text-edf-blue">
                                  {isAr
                                    ? `الحل المطبق على مجموعة المهام: ${activeStratMeta.arTitle}`
                                    : `Applied Solution: ${activeStratMeta.enTitle}`}
                                </h3>
                                <p className="text-xs text-slate-700 leading-relaxed">
                                  {isAr ? activeStratMeta.arDetail : activeStratMeta.enDetail}
                                </p>

                                {runData.droppedJobs.length > 0 && (
                                  <div className="text-xs font-mono-tabular text-amber-800 bg-amber-50 border border-amber-200 rounded px-3 py-2">
                                    {isAr ? 'المهام المستبعدة / المؤجلة:' : 'Deferred / Shed Jobs:'}{' '}
                                    <span className="font-semibold">{runData.droppedJobs.join(', ')}</span>
                                  </div>
                                )}

                                {runData.strategy !== 'add_cpu_moldable' && (
                                  <div className="bg-emerald-50/70 border border-emerald-200 rounded p-2.5 text-xs font-mono-tabular text-emerald-950">
                                    <div className="font-semibold mb-1">
                                      {isAr ? 'التعديلات المطبقة على مجموعة المهام:' : 'Exact Modifications Applied to Job Set:'}
                                    </div>
                                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                                      {runData.solutionJobs.map((sj) => {
                                        const orig = runData.jobs.find((oj) => oj.name === sj.name);
                                        if (!orig) return null;
                                        const diffs: string[] = [];
                                        if (orig.d !== sj.d) diffs.push(`d: ${orig.d}→${sj.d}`);
                                        if (orig.p !== sj.p) diffs.push(`p: ${orig.p}→${sj.p}`);
                                        if (orig.r !== sj.r) diffs.push(`r: ${orig.r}→${sj.r}`);
                                        if (diffs.length === 0) return null;
                                        return (
                                          <span key={sj.name}>
                                            <strong>{sj.name}</strong> ({diffs.join(', ')})
                                          </span>
                                        );
                                      })}
                                      {runData.droppedJobs.length > 0 && (
                                        <span>
                                          {isAr ? 'استبعاد:' : 'Dropped:'} {runData.droppedJobs.join(', ')}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* محتوى التبويب 2: مخططات جانت وجداول التحقق */}
                  {activeTab === 'gantt' && runData && (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-edf-border rounded-lg px-4 py-2.5">
                        <h2 className="text-xs sm:text-sm font-bold text-edf-navy">
                          {isAr
                            ? 'مخططات جانت وجداول التحقق (قبل الحل وبعد الحل)'
                            : 'Gantt Charts & Verification Tables (Before & After Solution)'}
                        </h2>

                        <div className="flex items-center gap-1 p-1 bg-edf-surface border border-slate-200 rounded-lg">
                          <button
                            type="button"
                            onClick={() => setChartView('interactive')}
                            className={`px-3 py-1 text-xs font-semibold rounded transition cursor-pointer ${
                              chartView === 'interactive'
                                ? 'bg-white text-edf-navy shadow-2xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {isAr ? 'مخطط تفاعلي مباشر' : 'Interactive Timeline'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setChartView('png')}
                            className={`px-3 py-1 text-xs font-semibold rounded transition cursor-pointer ${
                              chartView === 'png'
                                ? 'bg-white text-edf-navy shadow-2xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {isAr ? 'صور PNG المولّدة (g_1 / g_2)' : 'Rendered PNGs (g_1 / g_2)'}
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                        <InteractiveGantt
                          title={`Attempt 1: EDF on ${runData.attempt1.cpus} CPUs (${runData.attempt1.missed.length} missed)`}
                          attempt={runData.attempt1}
                          jobs={runData.jobs}
                          pngUrl={g1Artifact?.url}
                          viewMode={chartView}
                          lang={lang}
                        />
                        <InteractiveGantt
                          title={`Solution (${STRATEGY_DESCRIPTIONS[runData.strategy].enTitle}): ${runData.solution.cpus} CPUs`}
                          attempt={runData.solution}
                          jobs={runData.solutionJobs}
                          pngUrl={g2Artifact?.url}
                          viewMode={chartView}
                          lang={lang}
                        />
                      </div>

                      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                        <VerificationTables
                          title={
                            isAr
                              ? `المحاولة 1 — EDF على ${runData.attempt1.cpus} معالجات (قبل الحل)`
                              : `Attempt 1 — EDF on ${runData.attempt1.cpus} CPUs (Original)`
                          }
                          attempt={runData.attempt1}
                          lang={lang}
                        />
                        <VerificationTables
                          title={
                            isAr
                              ? `بعد الحل — ${activeStratMeta.arTitle}`
                              : `After Solution — ${activeStratMeta.enTitle}`
                          }
                          attempt={runData.solution}
                          lang={lang}
                        />
                      </div>
                    </div>
                  )}

                  {/* محتوى التبويب 3: الطرفية الحقيقية وهيكل ملفات المشروع */}
                  {activeTab === 'terminal' && runData && (
                    <TerminalAndFiles
                      logs={runData.logs}
                      command={runData.command}
                      durationMs={runData.durationMs}
                      exitCode={runData.exitCode}
                      files={files}
                      lang={lang}
                      onArtifactsRefresh={refreshFiles}
                    />
                  )}

                  {/* محتوى التبويب 4: عارض التقرير الأكاديمي الكامل PDF */}
                  {activeTab === 'report' && (
                    <div className="space-y-3">
                      <div className="bg-white border border-edf-border rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <h2 className="text-xs sm:text-sm font-bold text-edf-navy">
                            {isAr
                              ? 'التقرير الأكاديمي الكامل للتسليم (output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf)'
                              : 'Final Submission PDF Report (output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf)'}
                          </h2>
                          <p className="text-[11px] text-edf-muted mt-0.5 font-mono-tabular">
                            {pdfArtifact
                              ? isAr
                                ? `output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf · ${pdfArtifact.sizeHuman} · 8 صفحات (الغلاف، المسألة والإثبات، المحاولة 1 + g_1، الحل والمقارنة، التتبع، إعادة الجدولة + g_2، الخلاصة)`
                                : `output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf · ${pdfArtifact.sizeHuman} · 8 pages (Cover, Problem & Proof, Attempt 1 + g_1, Solution, Step Trace, Reschedule + g_2, Summary)`
                              : 'output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf'}
                          </p>
                        </div>

                        {pdfArtifact && (
                          <div className="flex flex-wrap items-center gap-2">
                            <a
                              href={pdfArtifact.url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-edf-navy bg-white border border-slate-300 hover:bg-slate-100 rounded-lg transition whitespace-nowrap shrink-0"
                            >
                              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                              <span>{isAr ? 'فتح في نافذة مستقلة' : 'Open PDF'}</span>
                            </a>
                            <button
                              type="button"
                              onClick={() => setShareModalOpen(true)}
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Share2 className="w-3.5 h-3.5 shrink-0" />
                              <span>{isAr ? 'مشاركة التقرير' : 'Share Report'}</span>
                            </button>
                            <a
                              href={`/api/output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf?download=1`}
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-edf-blue hover:bg-edf-navy rounded-lg transition whitespace-nowrap shrink-0"
                            >
                              <Download className="w-3.5 h-3.5 shrink-0" />
                              <span>
                                {isAr
                                  ? 'تنزيل EDF_Real_Time_Scheduling_3CPUs_Report.pdf'
                                  : 'Download EDF_Real_Time_Scheduling_3CPUs_Report.pdf'}
                              </span>
                            </a>
                          </div>
                        )}
                      </div>

                      <div className="bg-white border border-edf-border rounded-lg overflow-hidden">
                        {pdfArtifact ? (
                          <iframe
                            key={pdfArtifact.url}
                            src={pdfArtifact.url}
                            title="EDF Generated PDF Report"
                            className="w-full h-[600px] border-0"
                          />
                        ) : (
                          <div className="p-12 text-center text-sm text-edf-muted flex flex-col items-center gap-2">
                            <FileText className="w-8 h-8 text-slate-400" />
                            <span>{isAr ? 'لم يتم إنشاء ملف PDF بعد.' : 'PDF report not generated yet.'}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* محتوى التبويب 5: وظائف كشف الاقتباس الثلاث (ZeroGPT / Intenta / Getsolved) */}
                  {activeTab === 'detectors' && (
                    <PlagiarismDetectorsSuite
                      lang={lang}
                      subView={detectorSubView}
                      onChangeSubView={setDetectorSubView}
                      singleResults={singleDetectorResults}
                      unifiedResult={unifiedDetectorResult}
                      loadingTarget={detectorLoadingTarget}
                      applyingTarget={detectorApplyingTarget}
                      beforeAfterComparison={beforeAfterComparison}
                      onRunSingle={runSingleDetectorCheck}
                      onRunAll={runAllDetectorsCheck}
                      onApplyFixes={applyRemediationFixes}
                      onOpenShareModal={() => setShareModalOpen(true)}
                    />
                  )}
                </div>
              </div>
            </div>

            {/* شريط الحالة السفلي للنافذة */}
            <footer className="bg-[#e2e8f0] border-t border-edf-border px-3 py-1.5 text-[11px] sm:text-xs text-edf-text flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1.5 font-medium">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      running ? 'bg-amber-500 animate-pulse' : 'bg-emerald-600'
                    }`}
                  />
                  <span>
                    {running
                      ? isAr
                        ? 'جارٍ حساب جدولة EDF وتحديث المخرجات...'
                        : 'Computing EDF schedule and updating deliverables...'
                      : isAr
                      ? `مجدول EDF — ${baseCpus} معالجات (${mode})`
                      : `EDF Scheduler — ${baseCpus} CPUs (${mode})`}
                  </span>
                </span>
                <span className="hidden sm:inline text-slate-400">|</span>
                {selectedJob && (
                  <span className="hidden sm:inline font-mono-tabular text-edf-blue">
                    {isAr ? 'المهمة المحددة:' : 'Selected:'} {selectedJob.name} (r={selectedJob.r}, p={selectedJob.p}, d={selectedJob.d})
                  </span>
                )}
              </div>

              <div className="flex items-center gap-3 font-mono-tabular text-edf-muted">
                <span>{clockDisplay}</span>
                <span>UTF-8</span>
                <span>EDF {baseCpus}-CPU</span>
              </div>
            </footer>
          </section>
        )}

        {/* بطاقة استعادة النافذة في حال إغلاقها */}
        {isClosed && (!videoWindowOpen || videoWindowMinimized) && (
          <div className="max-w-md w-full bg-white/95 backdrop-blur rounded-2xl p-6 text-center shadow-2xl border border-white/40 space-y-4">
            <div className="w-12 h-12 rounded-xl bg-edf-blue text-white mx-auto flex items-center justify-center shadow">
              <svg className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
            </div>
            <h2 className="text-lg font-bold text-edf-navy">
              {isAr ? 'تم إغلاق نافذة مجدول EDF' : 'EDF Real-Time Scheduler Closed'}
            </h2>
            <p className="text-xs sm:text-sm text-edf-muted">
              {isAr
                ? 'يمكنك إعادة فتح النافذة في أي وقت لمتابعة جدولة المهام العشر وتصفح المخططات والتقرير.'
                : 'Reopen the window anytime to continue scheduling the 10 real-time jobs, Gantt charts, and PDF report.'}
            </p>
            <button
              type="button"
              onClick={restoreOrFocusWindow}
              className="px-5 py-2.5 rounded-xl bg-edf-blue hover:bg-edf-navy text-white text-sm font-semibold transition shadow cursor-pointer"
            >
              {isAr ? 'إعادة فتح نافذة EDF' : 'Reopen EDF Window'}
            </button>
          </div>
        )}

        {isMinimized && !isClosed && (!videoWindowOpen || videoWindowMinimized) && (
          <div className="text-center text-white/80 text-xs sm:text-sm bg-slate-900/60 border border-white/15 px-4 py-2.5 rounded-xl backdrop-blur">
            {isAr
              ? 'النافذة مصغرة — اضغط على EDF Real-Time Scheduler في شريط المهام بالأسفل لاستعادتها.'
              : 'Window minimized — click EDF Real-Time Scheduler on the bottom taskbar to restore.'}
          </div>
        )}

        {/* نافذة برنامج تحويل HTML إلى فيديو (MP4) المنفصلة */}
        {videoWindowOpen && !videoWindowMinimized && (
          <div
            className={`fixed inset-x-2 top-2 bottom-12 md:right-[118px] flex items-center justify-center pointer-events-none ${
              activeDesktopWindow === 'video' ? 'z-40' : 'z-20'
            }`}
          >
            <section
              id="videoStudioWindow"
              onMouseDown={() => setActiveDesktopWindow('video')}
              aria-label={isAr ? 'نافذة تحويل HTML إلى فيديو (MP4)' : 'HTML to Video (MP4) Window'}
              className={`pointer-events-auto window-shadow bg-slate-100 flex flex-col transition-all duration-150 overflow-hidden ${
                videoWindowMaximized
                  ? 'w-full h-full rounded-none'
                  : 'w-full max-w-[1220px] h-[88vh] rounded-xl'
              }`}
              style={{
                transform: videoWindowMaximized
                  ? 'translate(0px, 0px)'
                  : `translate(${videoDragOffset.x}px, ${videoDragOffset.y}px)`,
              }}
            >
              <header
                onMouseDown={handleVideoTitleMouseDown}
                className="bg-gradient-to-r from-[#0f2942] via-[#1d4e89] to-[#008b94] text-white px-3 py-2 flex items-center justify-between gap-2 cursor-move select-none border-b border-white/15 shrink-0"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-6 h-6 rounded-md bg-rose-500/30 border border-rose-300/40 flex items-center justify-center shrink-0">
                    <Film className="w-4 h-4 text-amber-300" />
                  </div>
                  <div className="flex items-center gap-2 truncate">
                    <span className="font-bold text-xs sm:text-sm tracking-wide truncate">
                      {isAr ? 'تحويل HTML إلى فيديو (MP4)' : 'HTML to Video (MP4)'}
                    </span>
                    <span className="hidden sm:inline-block text-sky-200/80 text-xs">—</span>
                    <span className="hidden sm:inline-block text-xs text-sky-100 truncate">
                      FFmpeg + Neural Voice Studio
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setVideoWindowMinimized(true)}
                    aria-label={isAr ? 'تصغير نافذة الفيديو' : 'Minimize Video Window'}
                    title={isAr ? 'تصغير إلى شريط المهام' : 'Minimize'}
                    className="w-7 h-7 rounded-md hover:bg-white/15 active:bg-white/25 flex items-center justify-center transition cursor-pointer"
                  >
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <line x1="5" y1="12" x2="19" y2="12" />
                    </svg>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setVideoDragOffset({ x: 0, y: 0 });
                      setVideoWindowMaximized((prev) => !prev);
                    }}
                    aria-label={isAr ? 'تكبير أو استعادة نافذة الفيديو' : 'Maximize Video Window'}
                    title={isAr ? 'تكبير / استعادة' : 'Maximize / Restore'}
                    className="w-7 h-7 rounded-md hover:bg-white/15 active:bg-white/25 flex items-center justify-center transition cursor-pointer"
                  >
                    {videoWindowMaximized ? (
                      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                        <rect x="7" y="4" width="13" height="13" rx="1.5" />
                        <path d="M4 9v11h11" />
                      </svg>
                    ) : (
                      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                        <rect x="4" y="4" width="16" height="16" rx="2" />
                      </svg>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setVideoWindowOpen(false)}
                    aria-label={isAr ? 'إغلاق نافذة الفيديو' : 'Close Video Window'}
                    title={isAr ? 'إغلاق النافذة' : 'Close'}
                    className="w-7 h-7 rounded-md hover:bg-red-600 active:bg-red-700 flex items-center justify-center transition cursor-pointer"
                  >
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
              </header>

              <iframe
                ref={videoIframeRef}
                onLoad={() => {
                  if (pendingAutoEdfVideoRef.current && videoIframeRef.current?.contentWindow) {
                    const payload = pendingAutoEdfVideoRef.current;
                    pendingAutoEdfVideoRef.current = null;
                    setTimeout(() => {
                      videoIframeRef.current?.contentWindow?.postMessage(
                        { type: 'GENERATE_EDF_LIVE_VIDEO', payload },
                        window.location.origin
                      );
                    }, 150);
                  }
                }}
                src="/html_to_video.html"
                allow="microphone; autoplay"
                title={isAr ? 'استوديو تحويل HTML إلى فيديو (MP4)' : 'HTML to Video (MP4) Studio'}
                className="w-full flex-1 border-0 bg-[#f1f5f9]"
              />
            </section>
          </div>
        )}
      </main>

      {/* شريط مهام سطح المكتب السفلي */}
      <div className="relative z-30 bg-slate-950/85 backdrop-blur-md border-t border-white/15 px-3 py-1.5 flex items-center justify-between text-white text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={restoreOrFocusWindow}
            className="px-3 py-1 rounded-lg bg-edf-blue hover:bg-edf-accent font-semibold flex items-center gap-1.5 transition cursor-pointer"
          >
            <svg className="w-3.5 h-3.5 text-sky-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3">
              <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
            </svg>
            <span>EDF</span>
          </button>

          <button
            type="button"
            onClick={restoreOrFocusWindow}
            className={`px-3 py-1 rounded-lg border flex items-center gap-2 transition cursor-pointer ${
              activeDesktopWindow === 'edf' && !isClosed && !isMinimized
                ? 'bg-white/20 border-sky-400/60'
                : 'bg-white/10 hover:bg-white/20 border-white/20'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${isClosed ? 'bg-slate-400' : 'bg-sky-400'}`} />
            <span>EDF Real-Time Scheduler</span>
          </button>

          <button
            type="button"
            onClick={openVideoWindow}
            className={`px-3 py-1 rounded-lg border flex items-center gap-2 transition cursor-pointer ${
              activeDesktopWindow === 'video' && videoWindowOpen && !videoWindowMinimized
                ? 'bg-rose-600/35 border-rose-400/70'
                : 'bg-white/10 hover:bg-white/20 border-white/20'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${videoWindowOpen ? 'bg-rose-400' : 'bg-slate-400'}`} />
            <Film className="w-3.5 h-3.5 text-rose-300" />
            <span>{isAr ? 'تحويل HTML إلى فيديو (MP4)' : 'HTML to Video (MP4)'}</span>
          </button>
        </div>

        <div className="text-[11px] text-slate-300 font-mono-tabular hidden sm:block">
          {isAr
            ? 'بيئة عمل نظام التشغيل — جدولة EDF على 3 معالجات متماثلة'
            : 'Operating Systems Workbench — EDF Real-Time Scheduling (3 CPUs)'}
        </div>
      </div>

      <ShareReportModal
        open={shareModalOpen}
        lang={lang}
        reportName="EDF_Real_Time_Scheduling_3CPUs_Report.pdf"
        reportUrl="/api/output/EDF_Real_Time_Scheduling_3CPUs_Report.pdf?download=1"
        onClose={() => setShareModalOpen(false)}
        onShareToSingleDetector={handleShareToSingleDetector}
        onShareToAllDetectors={handleShareToAllDetectors}
      />
    </div>
  );
}
