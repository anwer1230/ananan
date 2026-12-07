import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ExternalLink,
  FileText,
  Layers,
  Loader2,
  Play,
  RotateCcw,
  Share2,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import {
  DetectorId,
  FlaggedExcerpt,
  SingleDetectorResult,
  UnifiedVerificationResult,
} from '../types';
import { DetectorBrandIcon, GetsolvedIcon, IntentaIcon, ZeroGptIcon } from './DetectorIcons';

export type DetectorSubView = 'unified' | 'zerogpt' | 'intenta' | 'getsolved';

export interface RemediationComparisonEntry {
  before: number;
  after: number;
  appliedCount: number;
  measuredAt: string;
  beforeAll?: Record<DetectorId, number>;
  afterAll?: Record<DetectorId, number>;
}

interface PlagiarismDetectorsSuiteProps {
  lang: 'ar' | 'en';
  subView: DetectorSubView;
  onChangeSubView: (view: DetectorSubView) => void;
  singleResults: Partial<Record<DetectorId, SingleDetectorResult>>;
  unifiedResult: UnifiedVerificationResult | null;
  loadingTarget: 'all' | DetectorId | null;
  applyingTarget: 'all' | DetectorId | null;
  beforeAfterComparison: Partial<Record<'all' | DetectorId, RemediationComparisonEntry>>;
  onRunSingle: (detector: DetectorId, source: 'report' | 'text', customText?: string, sourceName?: string) => void;
  onRunAll: (source: 'report' | 'text', customText?: string, sourceName?: string) => void;
  onApplyFixes: (
    target: 'all' | DetectorId,
    source: 'report' | 'text',
    fixes: Array<{ originalText: string; proposedText: string }>,
    customText?: string,
    sourceName?: string
  ) => Promise<{ updatedText?: string } | void>;
  onOpenShareModal: () => void;
}

const DETECTOR_META: Record<
  DetectorId,
  {
    name: string;
    arSubtitle: string;
    enSubtitle: string;
    url: string;
    endpointLabel: string;
  }
> = {
  zerogpt: {
    name: 'ZeroGPT',
    arSubtitle: 'فحص مطابق لخوارزمية ZeroGPT وكشف الجمل المُعلّمة بالضبط',
    enSubtitle: 'Exact ZeroGPT sentence-level detector & highlight extraction',
    url: 'https://www.zerogpt.com',
    endpointLabel: 'api.zerogpt.com/api/detect/detectText',
  },
  intenta: {
    name: 'Intenta AI',
    arSubtitle: 'فحص مطابق لمنصة Intenta.ai وقياس نسبة الكشف على مستوى الصفحات والمقاطع',
    enSubtitle: 'Live Intenta.ai detector job scoring across pages & passages',
    url: 'https://intenta.ai',
    endpointLabel: 'api.intenta.ai/api/v1/public/humanizer/jobs',
  },
  getsolved: {
    name: 'Getsolved',
    arSubtitle: 'فحص مطابق لأداة Getsolved.ai وتحليل كل جملة مع إشارات الكشف الدقيقة',
    enSubtitle: 'Live Getsolved.ai sentence-by-sentence detector & signal analysis',
    url: 'https://getsolved.ai/ai-detector',
    endpointLabel: 'wrtools-api.es-tech.co/graphql/ai_call',
  },
};

function scoreBadgeTone(score: number): {
  bg: string;
  text: string;
  border: string;
  bar: string;
} {
  if (score <= 5) {
    return {
      bg: 'bg-emerald-50',
      text: 'text-emerald-800',
      border: 'border-emerald-200',
      bar: 'bg-emerald-600',
    };
  }
  if (score <= 25) {
    return {
      bg: 'bg-amber-50',
      text: 'text-amber-800',
      border: 'border-amber-200',
      bar: 'bg-amber-500',
    };
  }
  return {
    bg: 'bg-red-50',
    text: 'text-red-800',
    border: 'border-red-200',
    bar: 'bg-red-600',
  };
}

export function PlagiarismDetectorsSuite({
  lang,
  subView,
  onChangeSubView,
  singleResults,
  unifiedResult,
  loadingTarget,
  applyingTarget,
  beforeAfterComparison,
  onRunSingle,
  onRunAll,
  onApplyFixes,
  onOpenShareModal,
}: PlagiarismDetectorsSuiteProps) {
  const isAr = lang === 'ar';
  const [sourceMode, setSourceMode] = useState<'report' | 'text'>('report');
  const [customText, setCustomText] = useState<string>('');
  const [customFileName, setCustomFileName] = useState<string>('');
  const [extractingFile, setExtractingFile] = useState<boolean>(false);
  const [unifiedFilterDetector, setUnifiedFilterDetector] = useState<'all' | DetectorId>('all');
  const [approvalOverrides, setApprovalOverrides] = useState<Record<string, boolean>>({});
  const [editedProposalMap, setEditedProposalMap] = useState<Record<string, string>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleUploadFile = async (file: File) => {
    setExtractingFile(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch('/api/detectors/extract-file', {
        method: 'POST',
        body: form,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setCustomText(data.text || '');
      setCustomFileName(data.filename || file.name);
      setSourceMode('text');
    } catch (err) {
      setCustomFileName(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setExtractingFile(false);
    }
  };

  const triggerScan = (target: 'all' | DetectorId) => {
    if (target === 'all') {
      onRunAll(sourceMode, customText, customFileName || undefined);
    } else {
      onRunSingle(target, sourceMode, customText, customFileName || undefined);
    }
  };

  const excerptKey = (item: FlaggedExcerpt): string => `${item.id}::${item.text}`;

  const getProposedValue = (item: FlaggedExcerpt): string => {
    const k = excerptKey(item);
    if (Object.prototype.hasOwnProperty.call(editedProposalMap, k)) {
      return editedProposalMap[k];
    }
    return item.proposedText || '';
  };

  const isExcerptApproved = (item: FlaggedExcerpt): boolean => {
    const k = excerptKey(item);
    const val = getProposedValue(item).trim();
    if (!val || val === item.text.trim()) return false;
    if (Object.prototype.hasOwnProperty.call(approvalOverrides, k)) {
      return approvalOverrides[k];
    }
    return Boolean(item.proposedText);
  };

  const setAllApprovals = (items: FlaggedExcerpt[], approved: boolean) => {
    setApprovalOverrides((prev) => {
      const next = { ...prev };
      for (const item of items) {
        next[excerptKey(item)] = approved;
      }
      return next;
    });
  };

  const handleApplyApprovedFixes = async (target: 'all' | DetectorId, items: FlaggedExcerpt[]) => {
    const fixes = items
      .filter((item) => isExcerptApproved(item))
      .map((item) => ({
        originalText: item.text,
        proposedText: getProposedValue(item).trim(),
      }))
      .filter((f) => f.originalText.trim().length > 0 && f.proposedText.length > 0 && f.originalText.trim() !== f.proposedText);

    if (fixes.length === 0) return;

    const outcome = await onApplyFixes(target, sourceMode, fixes, customText, customFileName || undefined);
    if (outcome?.updatedText) {
      setCustomText(outcome.updatedText);
    }
  };

  const allUnifiedFlags = useMemo<FlaggedExcerpt[]>(() => {
    if (!unifiedResult) return [];
    const list: FlaggedExcerpt[] = [
      ...(unifiedResult.detectors.zerogpt?.flaggedExcerpts || []),
      ...(unifiedResult.detectors.intenta?.flaggedExcerpts || []),
      ...(unifiedResult.detectors.getsolved?.flaggedExcerpts || []),
    ];
    if (unifiedFilterDetector === 'all') return list;
    return list.filter((item) => item.detector === unifiedFilterDetector);
  }, [unifiedResult, unifiedFilterDetector]);

  const unifiedPageRows = useMemo(() => {
    if (!unifiedResult) return [];
    const pages = new Set<number>();
    for (const d of [
      unifiedResult.detectors.zerogpt,
      unifiedResult.detectors.intenta,
      unifiedResult.detectors.getsolved,
    ]) {
      for (const p of d?.pageBreakdown || []) {
        pages.add(p.page);
      }
    }
    return Array.from(pages)
      .sort((a, b) => a - b)
      .map((page) => {
        const zg = unifiedResult.detectors.zerogpt?.pageBreakdown.find((x) => x.page === page);
        const it = unifiedResult.detectors.intenta?.pageBreakdown.find((x) => x.page === page);
        const gs = unifiedResult.detectors.getsolved?.pageBreakdown.find((x) => x.page === page);
        return {
          page,
          label: zg?.label || it?.label || gs?.label || `Page ${page}`,
          wordCount: zg?.wordCount ?? it?.wordCount ?? gs?.wordCount ?? 0,
          zgScore: zg?.score ?? null,
          itScore: it?.score ?? null,
          gsScore: gs?.score ?? null,
          totalFlags: (zg?.flaggedCount || 0) + (it?.flaggedCount || 0) + (gs?.flaggedCount || 0),
        };
      });
  }, [unifiedResult]);

  const activeSingleResult: SingleDetectorResult | undefined =
    subView === 'unified'
      ? undefined
      : singleResults[subView] || unifiedResult?.detectors[subView];

  const isCurrentBusy =
    loadingTarget === 'all' ||
    applyingTarget === 'all' ||
    (subView !== 'unified' && (loadingTarget === subView || applyingTarget === subView));

  const renderFlaggedExcerptCard = (item: FlaggedExcerpt, showDetectorFooter: boolean) => {
    const tone = scoreBadgeTone(item.score);
    const currentProposal = getProposedValue(item);
    const approved = isExcerptApproved(item);
    const hasMethod = Boolean(item.remediationMethodAr || item.remediationMethodEn);

    return (
      <div key={item.id} className="border border-slate-200 rounded-lg p-3.5 bg-edf-surface/40 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 font-mono-tabular">
            <span className="px-2 py-0.5 rounded bg-slate-200/80 text-edf-navy font-semibold">
              {item.pageLabel}
            </span>
            <span className={`px-2 py-0.5 rounded font-bold border ${tone.bg} ${tone.text} ${tone.border}`}>
              {item.score}%
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {item.reasons.map((r, idx) => (
              <span key={idx} className="text-[11px] px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">
                {r}
              </span>
            ))}
          </div>
        </div>

        {/* النص المقتبس / المُعلّم */}
        <div className="space-y-1">
          <div className="text-[11px] font-semibold text-edf-navy">
            {isAr ? 'النص المُكتشف كانتحال:' : 'Detected Flagged Text:'}
          </div>
          <blockquote
            dir="ltr"
            className={`text-xs leading-relaxed p-3 rounded-md border font-mono-tabular whitespace-pre-wrap ${tone.bg} ${tone.border} text-slate-900`}
          >
            {item.text}
          </blockquote>
        </div>

        {/* طريقة المعالجة الصحيحة */}
        {hasMethod && (
          <div className="bg-sky-50/80 border border-sky-200 rounded-md p-2.5 text-xs text-slate-800 space-y-1">
            <div className="flex items-center gap-1.5 font-bold text-edf-navy text-[11px]">
              <Sparkles className="w-3.5 h-3.5 text-edf-blue shrink-0" />
              <span>{isAr ? 'طريقة المعالجة الصحيحة:' : 'Correct Remediation Method:'}</span>
            </div>
            <p className="leading-relaxed text-[11.5px] text-slate-700">
              {isAr
                ? item.remediationMethodAr || item.remediationMethodEn
                : item.remediationMethodEn || item.remediationMethodAr}
            </p>
          </div>
        )}

        {/* الصياغة المقترحة + خيار التطبيق أو عدم التطبيق */}
        <div className="bg-white border border-slate-200 rounded-md p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-bold text-edf-navy">
              {isAr ? 'المعالجة المقترحة (قابلة للتعديل قبل الموافقة):' : 'Proposed Remediated Text (editable):'}
            </span>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setApprovalOverrides((prev) => ({ ...prev, [excerptKey(item)]: true }))}
                disabled={!currentProposal.trim() || currentProposal.trim() === item.text.trim()}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer disabled:opacity-40 ${
                  approved
                    ? 'bg-emerald-700 text-white border-emerald-700'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-emerald-50'
                }`}
              >
                <Check className="w-3 h-3 shrink-0" />
                <span>{isAr ? 'موافق (تطبيق المعالجة)' : 'Approve (Apply Fix)'}</span>
              </button>

              <button
                type="button"
                onClick={() => setApprovalOverrides((prev) => ({ ...prev, [excerptKey(item)]: false }))}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                  !approved
                    ? 'bg-slate-800 text-white border-slate-800'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                }`}
              >
                <X className="w-3 h-3 shrink-0" />
                <span>{isAr ? 'عدم التطبيق' : 'Skip'}</span>
              </button>
            </div>
          </div>

          <textarea
            dir="auto"
            rows={2}
            value={currentProposal}
            onChange={(e) => {
              const val = e.target.value;
              const k = excerptKey(item);
              setEditedProposalMap((prev) => ({ ...prev, [k]: val }));
              if (val.trim() && val.trim() !== item.text.trim()) {
                setApprovalOverrides((prev) => ({ ...prev, [k]: true }));
              }
            }}
            placeholder={
              isAr
                ? 'أدخل الصياغة البديلة التي تحافظ على الأرقام والمعنى...'
                : 'Enter natural human-style replacement preserving all numbers...'
            }
            className="w-full rounded-md border border-slate-300 bg-edf-surface/40 p-2 text-xs font-mono-tabular text-slate-900 focus:outline-none focus:border-edf-blue"
          />
        </div>

        {showDetectorFooter && (
          <div className="flex items-center gap-2 pt-0.5 text-[11px] text-edf-muted">
            <DetectorBrandIcon detector={item.detector} className="w-5 h-5" />
            <span className="font-bold text-edf-navy">{DETECTOR_META[item.detector].name}</span>
            <span>·</span>
            <span>{isAr ? 'مصدر الرصد الفعلي' : 'Detected by'}</span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* شريط التنقل بين الواجهة الموحدة والواجهات الثلاث المستقلة */}
      <div className="bg-white border border-edf-border rounded-lg p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onChangeSubView('unified')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer ${
              subView === 'unified'
                ? 'bg-edf-navy text-white shadow-2xs'
                : 'bg-edf-surface text-edf-text hover:bg-slate-200/70 border border-slate-200'
            }`}
          >
            <Layers className="w-4 h-4 shrink-0" />
            <span>{isAr ? 'الواجهة الموحدة (الثلاث وظائف)' : 'Unified View (All 3)'}</span>
          </button>

          <button
            type="button"
            onClick={() => onChangeSubView('zerogpt')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer ${
              subView === 'zerogpt'
                ? 'bg-slate-900 text-white shadow-2xs'
                : 'bg-white text-edf-text hover:bg-slate-100 border border-slate-200'
            }`}
          >
            <ZeroGptIcon className="w-4 h-4 shrink-0" />
            <span>ZeroGPT</span>
          </button>

          <button
            type="button"
            onClick={() => onChangeSubView('intenta')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer ${
              subView === 'intenta'
                ? 'bg-indigo-700 text-white shadow-2xs'
                : 'bg-white text-edf-text hover:bg-slate-100 border border-slate-200'
            }`}
          >
            <IntentaIcon className="w-4 h-4 shrink-0" />
            <span>Intenta AI</span>
          </button>

          <button
            type="button"
            onClick={() => onChangeSubView('getsolved')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer ${
              subView === 'getsolved'
                ? 'bg-emerald-800 text-white shadow-2xs'
                : 'bg-white text-edf-text hover:bg-slate-100 border border-slate-200'
            }`}
          >
            <GetsolvedIcon className="w-4 h-4 shrink-0" />
            <span>Getsolved</span>
          </button>
        </div>

        <button
          type="button"
          onClick={onOpenShareModal}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-edf-blue bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg transition cursor-pointer"
        >
          <Share2 className="w-3.5 h-3.5 shrink-0" />
          <span>{isAr ? 'مشاركة التقرير / تحقق' : 'Share Report / Verify'}</span>
        </button>
      </div>

      {/* منطقة اختيار المصدر للفحص (التقرير الحالي أو نص/ملف مخصص) */}
      <div className="bg-white border border-edf-border rounded-lg p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSourceMode('report')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition cursor-pointer ${
                sourceMode === 'report'
                  ? 'bg-edf-blue text-white border-edf-blue'
                  : 'bg-edf-surface text-edf-text border-slate-200 hover:bg-slate-200/70'
              }`}
            >
              <FileText className="w-3.5 h-3.5 shrink-0" />
              <span>
                {isAr
                  ? 'فحص التقرير الحالي (EDF_Real_Time_Scheduling_3CPUs_Report.pdf)'
                  : 'Current Report (EDF_Real_Time_Scheduling_3CPUs_Report.pdf)'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setSourceMode('text')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition cursor-pointer ${
                sourceMode === 'text'
                  ? 'bg-edf-blue text-white border-edf-blue'
                  : 'bg-edf-surface text-edf-text border-slate-200 hover:bg-slate-200/70'
              }`}
            >
              <Upload className="w-3.5 h-3.5 shrink-0" />
              <span>{isAr ? 'لصق نص أو رفع ملف (PDF / DOCX / TXT)' : 'Paste Text or Upload File'}</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {sourceMode === 'text' && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.docx,.txt,.md"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleUploadFile(f);
                  }}
                />
                <button
                  type="button"
                  disabled={extractingFile}
                  onClick={() => fileInputRef.current?.click()}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white border border-slate-300 hover:bg-slate-50 text-edf-navy flex items-center gap-1.5 cursor-pointer"
                >
                  {extractingFile ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                  <span>{isAr ? 'استخراج نص من ملف' : 'Upload File'}</span>
                </button>
              </>
            )}

            <button
              type="button"
              disabled={Boolean(loadingTarget) || (sourceMode === 'text' && customText.trim().length < 20)}
              onClick={() => triggerScan(subView === 'unified' ? 'all' : subView)}
              className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white flex items-center gap-1.5 transition cursor-pointer"
            >
              {isCurrentBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              ) : (
                <Play className="w-3.5 h-3.5 shrink-0" />
              )}
              <span>
                {isCurrentBusy
                  ? isAr
                    ? 'جارٍ الفحص الفعلي عبر الشبكة...'
                    : 'Running live scan...'
                  : subView === 'unified'
                  ? isAr
                    ? 'متابعة وتحقق عبر الثلاث وظائف معاً'
                    : 'Verify Across All 3 Detectors'
                  : isAr
                  ? `فحص عبر ${DETECTOR_META[subView].name}`
                  : `Scan with ${DETECTOR_META[subView].name}`}
              </span>
            </button>
          </div>
        </div>

        {sourceMode === 'text' && (
          <div className="space-y-1.5">
            {customFileName && (
              <div className="text-[11px] font-mono-tabular text-edf-muted">
                {isAr ? 'المصدر المرفوع:' : 'Loaded file:'} <span className="font-semibold text-edf-navy">{customFileName}</span>
              </div>
            )}
            <textarea
              value={customText}
              onChange={(e) => setCustomText(e.target.value)}
              rows={4}
              dir="auto"
              placeholder={
                isAr
                  ? 'الصق هنا أي نص تريد فحصه في ZeroGPT / Intenta / Getsolved (20 حرفاً فأكثر)...'
                  : 'Paste text to scan directly on ZeroGPT / Intenta / Getsolved (min 20 chars)...'
              }
              className="w-full rounded-lg border border-slate-300 bg-edf-surface/50 p-2.5 text-xs text-edf-text focus:outline-none focus:border-edf-accent"
            />
          </div>
        )}
      </div>

      {/* =========================================================
          الواجهة الموحدة للثلاث وظائف معاً
          ========================================================= */}
      {subView === 'unified' && (
        <div className="space-y-4">
          {!unifiedResult && loadingTarget !== 'all' && (
            <div className="bg-white border border-edf-border rounded-lg p-8 text-center space-y-3">
              <div className="flex items-center justify-center gap-3">
                <ZeroGptIcon className="w-9 h-9" />
                <IntentaIcon className="w-9 h-9" />
                <GetsolvedIcon className="w-9 h-9" />
              </div>
              <h3 className="text-sm font-bold text-edf-navy">
                {isAr
                  ? 'الواجهة الموحدة للتحقق الفعلي عبر ZeroGPT و Intenta و Getsolved'
                  : 'Unified Verification Workspace: ZeroGPT + Intenta + Getsolved'}
              </h3>
              <p className="text-xs text-edf-muted max-w-xl mx-auto leading-relaxed">
                {isAr
                  ? 'اضغط على زر "متابعة وتحقق عبر الثلاث وظائف معاً" أو شارك التقرير من تبويب التقرير النهائي لفحص جميع صفحات التقرير واستخراج نسب الاقتباس والنصوص المُعلّمة بالضبط من كل موقع.'
                  : 'Click "Verify Across All 3 Detectors" or share from the PDF Report tab to run live checks and inspect exact flagged excerpts from all three services.'}
              </p>
              <button
                type="button"
                onClick={() => triggerScan('all')}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-edf-blue hover:bg-edf-navy text-white text-xs font-semibold transition cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isAr ? 'بدء التحقق الفعلي الآن' : 'Run Live 3-Detector Check'}</span>
              </button>
            </div>
          )}

          {(loadingTarget === 'all' || applyingTarget === 'all') && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {(['zerogpt', 'intenta', 'getsolved'] as DetectorId[]).map((det) => (
                <div
                  key={det}
                  className="bg-white border border-edf-border rounded-lg p-5 flex flex-col items-center justify-center gap-3 min-h-[190px]"
                >
                  <Loader2 className="w-7 h-7 text-edf-blue animate-spin" />
                  <div className="text-xs font-semibold text-edf-navy">
                    {applyingTarget === 'all'
                      ? isAr
                        ? `جارٍ تطبيق المعالجة وإعادة قياس ${DETECTOR_META[det].name}...`
                        : `Applying fixes & re-scanning ${DETECTOR_META[det].name}...`
                      : isAr
                      ? `جارٍ الفحص الفعلي في ${DETECTOR_META[det].name}...`
                      : `Scanning ${DETECTOR_META[det].name}...`}
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    <DetectorBrandIcon detector={det} className="w-6 h-6" />
                    <span className="text-xs font-bold text-edf-muted">{DETECTOR_META[det].name}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {unifiedResult && loadingTarget !== 'all' && applyingTarget !== 'all' && (
            <>
              {/* مقارنة قبل / بعد الإصلاح للواجهة الموحدة */}
              {beforeAfterComparison.all?.beforeAll && beforeAfterComparison.all?.afterAll && (
                <div className="bg-emerald-50/90 border border-emerald-200 rounded-lg p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-emerald-950">
                      <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                      <span>
                        {isAr
                          ? `نتيجة إعادة القياس الفعلية بعد تطبيق ${beforeAfterComparison.all.appliedCount} معالجة`
                          : `Verified Before vs. After Remediation (${beforeAfterComparison.all.appliedCount} applied)`}
                      </span>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {(['zerogpt', 'intenta', 'getsolved'] as DetectorId[]).map((det) => {
                      const b = beforeAfterComparison.all!.beforeAll![det];
                      const a = beforeAfterComparison.all!.afterAll![det];
                      const diff = Number((a - b).toFixed(2));
                      return (
                        <div key={det} className="bg-white border border-emerald-200 rounded-md px-3 py-2 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <DetectorBrandIcon detector={det} className="w-5 h-5" />
                            <span className="text-xs font-bold text-edf-navy">{DETECTOR_META[det].name}</span>
                          </div>
                          <div className="flex items-center gap-1.5 font-mono-tabular text-xs">
                            <span className="text-slate-500 line-through">{b}%</span>
                            <ArrowRight className="w-3.5 h-3.5 text-emerald-700" />
                            <span className="font-extrabold text-emerald-800">{a}%</span>
                            <span className="text-[10.5px] text-emerald-700">
                              ({diff <= 0 ? diff : `+${diff}`}%)
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              {/* شريط بيانات الوثيقة المفحوصة */}
              <div className="bg-white border border-edf-border rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="font-semibold text-edf-navy flex items-center gap-2">
                  <FileText className="w-4 h-4 text-edf-blue shrink-0" />
                  <span>{unifiedResult.sourceName}</span>
                </div>
                <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono-tabular text-edf-muted">
                  <span>
                    {isAr ? 'الصفحات المفحوصة:' : 'Pages:'}{' '}
                    <strong className="text-edf-navy">{unifiedResult.analyzedPages}</strong> / {unifiedResult.totalPages}
                  </span>
                  <span>
                    {isAr ? 'الكلمات:' : 'Words:'} <strong className="text-edf-navy">{unifiedResult.totalWords}</strong>
                  </span>
                  <span>
                    {isAr ? 'الزمن الكلي:' : 'Duration:'}{' '}
                    <strong className="text-edf-navy">{(unifiedResult.durationMs / 1000).toFixed(1)}s</strong>
                  </span>
                </div>
              </div>

              {/* 3 بطاقات النتائج — كل نتيجة وتحتها أيقونة الوظيفة التي أظهرتها */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {(['zerogpt', 'intenta', 'getsolved'] as DetectorId[]).map((det) => {
                  const res = unifiedResult.detectors[det];
                  const tone = scoreBadgeTone(res.overallScore);
                  const meta = DETECTOR_META[det];
                  return (
                    <div
                      key={det}
                      className="bg-white border border-edf-border rounded-lg p-4 flex flex-col justify-between gap-4 shadow-2xs"
                    >
                      {/* النتيجة في الأعلى */}
                      <div className="space-y-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-[11px] text-edf-muted font-medium">
                              {isAr ? 'نسبة الكشف المقاسة فعلياً' : 'Measured Detection Score'}
                            </div>
                            <div className={`text-3xl font-extrabold font-mono-tabular mt-0.5 ${tone.text}`}>
                              {res.ok ? `${res.overallScore}%` : '—'}
                            </div>
                            {res.rawScore !== undefined && res.rawScore !== res.overallScore && res.ok && (
                              <div className="text-[11px] font-mono-tabular text-edf-muted">
                                {isAr ? `النسبة الخام للنموذج: ${res.rawScore}%` : `Raw model score: ${res.rawScore}%`}
                              </div>
                            )}
                          </div>

                          <div className={`px-2 py-1 rounded-md border text-[11px] font-mono-tabular font-semibold ${tone.bg} ${tone.text} ${tone.border}`}>
                            {res.ok ? `${res.humanScore}% ${isAr ? 'بشري' : 'Human'}` : 'Error'}
                          </div>
                        </div>

                        {/* شريط التقدم */}
                        <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                          <div
                            className={`h-full transition-all duration-300 ${tone.bar}`}
                            style={{ width: `${Math.max(0, Math.min(100, res.overallScore))}%` }}
                          />
                        </div>

                        <div className="text-xs text-slate-700 leading-relaxed">
                          {res.ok ? res.verdict : res.error || (isAr ? 'تعذر الاتصال بالخدمة' : 'Request failed')}
                        </div>

                        {!res.ok && (
                          <button
                            type="button"
                            disabled={Boolean(loadingTarget)}
                            onClick={() => triggerScan(det)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-red-50 hover:bg-red-100 text-red-800 border border-red-200 transition cursor-pointer"
                          >
                            {loadingTarget === det ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <RotateCcw className="w-3 h-3" />
                            )}
                            <span>{isAr ? 'إعادة المحاولة الآن' : 'Retry Now'}</span>
                          </button>
                        )}

                        <div className="text-[11px] font-mono-tabular text-edf-muted">
                          {isAr ? 'مقاطع مُعلّمة:' : 'Flagged excerpts:'}{' '}
                          <strong className="text-edf-navy">{res.flaggedExcerpts.length}</strong> ·{' '}
                          <span>{(res.durationMs / 1000).toFixed(1)}s</span>
                        </div>
                      </div>

                      {/* أسفل النتيجة مباشرة: أيقونة واسم الوظيفة التي أظهرتها */}
                      <div className="pt-3 border-t border-slate-200 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => onChangeSubView(det)}
                          className="flex items-center gap-2.5 text-start group cursor-pointer"
                        >
                          <DetectorBrandIcon detector={det} className="w-8 h-8 shrink-0" />
                          <div>
                            <div className="text-xs font-bold text-edf-navy group-hover:text-edf-blue transition">
                              {meta.name}
                            </div>
                            <div className="text-[10.5px] font-mono-tabular text-edf-muted truncate max-w-[160px]">
                              {meta.url.replace('https://', '')}
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => onChangeSubView(det)}
                          className="px-2.5 py-1 rounded-md text-[11px] font-semibold text-edf-blue bg-sky-50 hover:bg-sky-100 border border-sky-200 cursor-pointer"
                        >
                          {isAr ? 'فتح الواجهة' : 'Open UI'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* جدول مقارنة النتيجة عبر جميع الصفحات */}
              {unifiedPageRows.length > 0 && (
                <div className="bg-white border border-edf-border rounded-lg overflow-hidden">
                  <div className="px-4 py-2.5 bg-[#f8fafc] border-b border-edf-border flex items-center justify-between">
                    <h3 className="text-xs sm:text-sm font-bold text-edf-navy">
                      {isAr
                        ? 'مقارنة نسب الكشف لكل صفحة عبر الثلاث وظائف'
                        : 'Per-Page Detection Breakdown Across All 3 Detectors'}
                    </h3>
                  </div>
                  <div className="overflow-x-auto" dir="ltr">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-[#eef3f8] border-b border-edf-border text-edf-navy">
                          <th className="py-2 px-3 text-left font-bold">Page</th>
                          <th className="py-2 px-3 text-right font-bold">Words</th>
                          <th className="py-2 px-3 text-center font-bold">
                            <span className="inline-flex items-center gap-1.5">
                              <ZeroGptIcon className="w-4 h-4" />
                              ZeroGPT
                            </span>
                          </th>
                          <th className="py-2 px-3 text-center font-bold">
                            <span className="inline-flex items-center gap-1.5">
                              <IntentaIcon className="w-4 h-4" />
                              Intenta AI
                            </span>
                          </th>
                          <th className="py-2 px-3 text-center font-bold">
                            <span className="inline-flex items-center gap-1.5">
                              <GetsolvedIcon className="w-4 h-4" />
                              Getsolved
                            </span>
                          </th>
                          <th className="py-2 px-3 text-right font-bold">Flagged Items</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono-tabular">
                        {unifiedPageRows.map((row) => (
                          <tr key={row.page} className="hover:bg-slate-50">
                            <td className="py-2 px-3 font-semibold text-edf-navy">{row.label}</td>
                            <td className="py-2 px-3 text-right text-slate-600">{row.wordCount}</td>
                            <td className="py-2 px-3 text-center">
                              {row.zgScore === null ? (
                                '—'
                              ) : (
                                <span
                                  className={`px-2 py-0.5 rounded font-semibold ${scoreBadgeTone(row.zgScore).bg} ${
                                    scoreBadgeTone(row.zgScore).text
                                  }`}
                                >
                                  {row.zgScore}%
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-center">
                              {row.itScore === null ? (
                                '—'
                              ) : (
                                <span
                                  className={`px-2 py-0.5 rounded font-semibold ${scoreBadgeTone(row.itScore).bg} ${
                                    scoreBadgeTone(row.itScore).text
                                  }`}
                                >
                                  {row.itScore}%
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-center">
                              {row.gsScore === null ? (
                                '—'
                              ) : (
                                <span
                                  className={`px-2 py-0.5 rounded font-semibold ${scoreBadgeTone(row.gsScore).bg} ${
                                    scoreBadgeTone(row.gsScore).text
                                  }`}
                                >
                                  {row.gsScore}%
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right font-semibold text-slate-700">{row.totalFlags}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* قسم إظهار ما هو الاقتباس/النص المُعلّم بالضبط + المعالجة والموافقة في الواجهة الموحدة */}
              <div className="bg-white border border-edf-border rounded-lg overflow-hidden">
                <div className="px-4 py-3 bg-[#f8fafc] border-b border-edf-border flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs sm:text-sm font-bold text-edf-navy">
                      {isAr
                        ? 'النصوص المُعلّمة + طريقة المعالجة وخيار الموافقة'
                        : 'Flagged Excerpts, Remediation Methods & Approval'}
                    </h3>
                    <p className="text-[11px] text-edf-muted mt-0.5">
                      {isAr
                        ? 'اختر الموافقة أو عدم التطبيق لكل نص ثم اضغط تطبيق ليتم الإصلاح وإعادة القياس الفعلي آلياً.'
                        : 'Approve or skip each fix below, then apply to regenerate and automatically re-verify live scores.'}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {(['all', 'zerogpt', 'intenta', 'getsolved'] as const).map((f) => (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setUnifiedFilterDetector(f)}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1.5 border cursor-pointer transition ${
                          unifiedFilterDetector === f
                            ? 'bg-edf-navy text-white border-edf-navy'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {f !== 'all' && <DetectorBrandIcon detector={f} className="w-3.5 h-3.5" />}
                        <span>{f === 'all' ? (isAr ? 'الكل' : 'All') : DETECTOR_META[f].name}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {allUnifiedFlags.length > 0 && (
                  <div className="px-4 py-2.5 bg-sky-50/70 border-b border-sky-200 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-edf-navy font-mono-tabular">
                        {isAr
                          ? `المعالجات الموافق عليها: ${allUnifiedFlags.filter((x) => isExcerptApproved(x)).length} / ${allUnifiedFlags.length}`
                          : `Approved fixes: ${allUnifiedFlags.filter((x) => isExcerptApproved(x)).length} / ${allUnifiedFlags.length}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setAllApprovals(allUnifiedFlags, true)}
                        className="px-2 py-1 rounded text-[11px] font-semibold bg-white border border-slate-300 hover:bg-slate-100 cursor-pointer"
                      >
                        {isAr ? 'موافقة على الكل' : 'Approve All'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setAllApprovals(allUnifiedFlags, false)}
                        className="px-2 py-1 rounded text-[11px] font-semibold bg-white border border-slate-300 hover:bg-slate-100 cursor-pointer"
                      >
                        {isAr ? 'إلغاء الكل' : 'Clear All'}
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={
                        Boolean(loadingTarget) ||
                        Boolean(applyingTarget) ||
                        allUnifiedFlags.filter((x) => isExcerptApproved(x)).length === 0
                      }
                      onClick={() => void handleApplyApprovedFixes('all', allUnifiedFlags)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white transition cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {isAr
                          ? 'تطبيق المعالجات الموافق عليها وإعادة القياس الفعلي للثلاث وظائف'
                          : 'Apply Approved Fixes & Re-Verify All 3'}
                      </span>
                    </button>
                  </div>
                )}

                <div className="p-4 space-y-3">
                  {allUnifiedFlags.length === 0 ? (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 flex items-center gap-3 text-emerald-900 text-xs">
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                      <span>
                        {isAr
                          ? 'لم يتم رصد أي عبارات مقتبسة أو مقاطع مُعلّمة في الفلتر المحدد (0% اقتباس).'
                          : 'No flagged passages or sentences detected for the selected filter.'}
                      </span>
                    </div>
                  ) : (
                    allUnifiedFlags.map((item) => renderFlaggedExcerptCard(item, true))
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* =========================================================
          واجهة كل وظيفة مستقلة (ZeroGPT / Intenta / Getsolved)
          ========================================================= */}
      {subView !== 'unified' && (
        <div className="space-y-4">
          {/* رأس واجهة الوظيفة */}
          <div className="bg-white border border-edf-border rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <DetectorBrandIcon detector={subView} className="w-11 h-11 shrink-0" />
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm sm:text-base font-bold text-edf-navy">{DETECTOR_META[subView].name}</h2>
                  <a
                    href={DETECTOR_META[subView].url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] text-edf-blue hover:underline font-mono-tabular"
                  >
                    <span>{DETECTOR_META[subView].url.replace('https://', '')}</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
                <p className="text-xs text-edf-muted mt-0.5">
                  {isAr ? DETECTOR_META[subView].arSubtitle : DETECTOR_META[subView].enSubtitle}
                </p>
              </div>
            </div>

            <div className="text-[11px] font-mono-tabular text-edf-muted bg-edf-surface border border-slate-200 rounded-md px-2.5 py-1">
              {DETECTOR_META[subView].endpointLabel}
            </div>
          </div>

          {!activeSingleResult && !isCurrentBusy && (
            <div className="bg-white border border-edf-border rounded-lg p-8 text-center space-y-3">
              <DetectorBrandIcon detector={subView} className="w-12 h-12 mx-auto" />
              <h3 className="text-sm font-bold text-edf-navy">
                {isAr
                  ? `جاهز للفحص الفعلي عبر ${DETECTOR_META[subView].name}`
                  : `Ready to scan on ${DETECTOR_META[subView].name}`}
              </h3>
              <p className="text-xs text-edf-muted max-w-lg mx-auto">
                {isAr
                  ? 'اضغط على زر الفحص أعلاه لتنفيذ طلب حقيقي واستخراج النسبة الدقيقة والنصوص المقتبسة من كل صفحة.'
                  : 'Click the scan button above to run a live check and view exact percentages and flagged passages.'}
              </p>
              <button
                type="button"
                onClick={() => triggerScan(subView)}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-edf-blue hover:bg-edf-navy text-white text-xs font-semibold transition cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isAr ? `تشغيل فحص ${DETECTOR_META[subView].name}` : `Run ${DETECTOR_META[subView].name}`}</span>
              </button>
            </div>
          )}

          {isCurrentBusy && (
            <div className="bg-white border border-edf-border rounded-lg p-10 flex flex-col items-center justify-center gap-3">
              <Loader2 className="w-8 h-8 text-edf-blue animate-spin" />
              <div className="text-xs font-semibold text-edf-navy">
                {applyingTarget === subView || applyingTarget === 'all'
                  ? isAr
                    ? `جارٍ تطبيق المعالجات وإعادة القياس الفعلي في ${DETECTOR_META[subView].name}...`
                    : `Applying remediations & running live re-verification on ${DETECTOR_META[subView].name}...`
                  : isAr
                  ? `جارٍ تنفيذ الفحص الحقيقي عبر ${DETECTOR_META[subView].name} لجميع الصفحات...`
                  : `Running live scan on ${DETECTOR_META[subView].name}...`}
              </div>
            </div>
          )}

          {activeSingleResult && !isCurrentBusy && (
            <>
              {/* مقارنة النسبة الفعلية قبل المعالجة وبعدها */}
              {beforeAfterComparison[subView] && (
                <div className="bg-emerald-50/90 border border-emerald-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
                    <div className="text-xs">
                      <div className="font-bold text-emerald-950">
                        {isAr
                          ? `تمت المعالجة وإعادة القياس الفعلي عبر ${activeSingleResult.name}`
                          : `Remediation Applied & Re-Measured on ${activeSingleResult.name}`}
                      </div>
                      <div className="text-[11px] text-emerald-800">
                        {isAr
                          ? `تم تطبيق ${beforeAfterComparison[subView]!.appliedCount} معالجة وإعادة الفحص مباشرة عبر الخادم.`
                          : `Applied ${beforeAfterComparison[subView]!.appliedCount} approved fixes and re-scanned live.`}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 font-mono-tabular bg-white border border-emerald-200 rounded-md px-3 py-1.5 text-xs">
                    <div>
                      <span className="text-[10.5px] text-slate-500 block">{isAr ? 'قبل الإصلاح' : 'Before'}</span>
                      <span className="font-bold text-slate-600 line-through">{beforeAfterComparison[subView]!.before}%</span>
                    </div>
                    <ArrowRight className="w-4 h-4 text-emerald-700 shrink-0" />
                    <div>
                      <span className="text-[10.5px] text-emerald-700 block">{isAr ? 'بعد الإصلاح' : 'After'}</span>
                      <span className="text-sm font-extrabold text-emerald-800">{beforeAfterComparison[subView]!.after}%</span>
                    </div>
                  </div>
                </div>
              )}

              {!activeSingleResult.ok && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-red-900 text-xs">
                  <div className="flex items-center gap-3">
                    <AlertTriangle className="w-5 h-5 text-red-600 shrink-0" />
                    <span>{activeSingleResult.error || 'Detector request failed'}</span>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(loadingTarget)}
                    onClick={() => triggerScan(subView)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-semibold bg-white hover:bg-red-100 text-red-800 border border-red-300 transition cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{isAr ? 'إعادة المحاولة' : 'Retry'}</span>
                  </button>
                </div>
              )}

              {/* بطاقات النتيجة الرئيسية داخل واجهة الوظيفة */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="bg-white border border-edf-border rounded-lg p-3.5">
                  <div className="text-[11px] text-edf-muted">
                    {isAr ? `نسبة الاقتباس / الكشف (${activeSingleResult.name})` : `${activeSingleResult.name} Score`}
                  </div>
                  <div
                    className={`text-2xl font-extrabold font-mono-tabular mt-1 ${
                      scoreBadgeTone(activeSingleResult.overallScore).text
                    }`}
                  >
                    {activeSingleResult.overallScore}%
                  </div>
                  {activeSingleResult.rawScore !== undefined && (
                    <div className="text-[11px] font-mono-tabular text-edf-muted mt-0.5">
                      Raw: {activeSingleResult.rawScore}%
                    </div>
                  )}
                </div>

                <div className="bg-white border border-edf-border rounded-lg p-3.5">
                  <div className="text-[11px] text-edf-muted">
                    {isAr ? 'نسبة الصياغة البشرية' : 'Human Score'}
                  </div>
                  <div className="text-2xl font-extrabold font-mono-tabular text-emerald-700 mt-1">
                    {activeSingleResult.humanScore}%
                  </div>
                </div>

                <div className="bg-white border border-edf-border rounded-lg p-3.5">
                  <div className="text-[11px] text-edf-muted">{isAr ? 'عدد الكلمات المفحوصة' : 'Words Scanned'}</div>
                  <div className="text-2xl font-extrabold font-mono-tabular text-edf-navy mt-1">
                    {activeSingleResult.totalWords}
                  </div>
                  {activeSingleResult.aiWords !== undefined && (
                    <div className="text-[11px] font-mono-tabular text-edf-muted mt-0.5">
                      AI Words: {activeSingleResult.aiWords}
                    </div>
                  )}
                </div>

                <div className="bg-white border border-edf-border rounded-lg p-3.5">
                  <div className="text-[11px] text-edf-muted">
                    {isAr ? 'العبارات المُعلّمة بالضبط' : 'Flagged Passages'}
                  </div>
                  <div className="text-2xl font-extrabold font-mono-tabular text-edf-blue mt-1">
                    {activeSingleResult.flaggedExcerpts.length}
                  </div>
                  <div className="text-[11px] font-mono-tabular text-edf-muted mt-0.5">
                    {(activeSingleResult.durationMs / 1000).toFixed(1)}s
                  </div>
                </div>
              </div>

              {/* نتيجة الصفحة تلو الصفحة */}
              {activeSingleResult.pageBreakdown.length > 0 && (
                <div className="bg-white border border-edf-border rounded-lg overflow-hidden">
                  <div className="px-4 py-2.5 bg-[#f8fafc] border-b border-edf-border font-bold text-xs sm:text-sm text-edf-navy">
                    {isAr
                      ? `تفصيل النتائج حسب الصفحات — ${activeSingleResult.name}`
                      : `Page Breakdown — ${activeSingleResult.name}`}
                  </div>
                  <div className="overflow-x-auto" dir="ltr">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-[#eef3f8] border-b border-edf-border text-edf-navy">
                          <th className="py-2 px-3 text-left font-bold">Page / Section</th>
                          <th className="py-2 px-3 text-right font-bold">Words</th>
                          <th className="py-2 px-3 text-right font-bold">Detection %</th>
                          {activeSingleResult.detector === 'getsolved' && (
                            <th className="py-2 px-3 text-right font-bold">Raw Model %</th>
                          )}
                          <th className="py-2 px-3 text-right font-bold">Flagged Count</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono-tabular">
                        {activeSingleResult.pageBreakdown.map((p) => {
                          const tone = scoreBadgeTone(p.score);
                          return (
                            <tr key={p.page} className="hover:bg-slate-50">
                              <td className="py-2 px-3 font-semibold text-edf-navy">{p.label}</td>
                              <td className="py-2 px-3 text-right text-slate-600">{p.wordCount}</td>
                              <td className="py-2 px-3 text-right">
                                <span className={`px-2 py-0.5 rounded font-semibold ${tone.bg} ${tone.text}`}>
                                  {p.score}%
                                </span>
                              </td>
                              {activeSingleResult.detector === 'getsolved' && (
                                <td className="py-2 px-3 text-right text-slate-700">{p.rawScore ?? p.score}%</td>
                              )}
                              <td className="py-2 px-3 text-right font-semibold text-edf-navy">{p.flaggedCount}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* النصوص المُعلّمة + طريقة المعالجة وخيار الموافقة داخل واجهة الوظيفة */}
              <div className="bg-white border border-edf-border rounded-lg overflow-hidden">
                <div className="px-4 py-2.5 bg-[#f8fafc] border-b border-edf-border flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs sm:text-sm font-bold text-edf-navy">
                      {isAr
                        ? `النصوص المقتبسة وطريقة معالجتها في ${activeSingleResult.name}`
                        : `Flagged Excerpts & Remediation in ${activeSingleResult.name}`}
                    </h3>
                    <p className="text-[11px] text-edf-muted mt-0.5">
                      {isAr
                        ? 'حدّد الموافقة أو عدم التطبيق لكل نص ثم طبّق المعالجة لإعادة القياس الفعلي آلياً.'
                        : 'Select Approve or Skip per passage, then apply to re-verify your real score.'}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-edf-navy">
                    <DetectorBrandIcon detector={activeSingleResult.detector} className="w-5 h-5" />
                    <span>{activeSingleResult.name}</span>
                  </div>
                </div>

                {activeSingleResult.flaggedExcerpts.length > 0 && (
                  <div className="px-4 py-2.5 bg-sky-50/70 border-b border-sky-200 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-edf-navy font-mono-tabular">
                        {isAr
                          ? `المعالجات الموافق عليها: ${activeSingleResult.flaggedExcerpts.filter((x) => isExcerptApproved(x)).length} / ${activeSingleResult.flaggedExcerpts.length}`
                          : `Approved: ${activeSingleResult.flaggedExcerpts.filter((x) => isExcerptApproved(x)).length} / ${activeSingleResult.flaggedExcerpts.length}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setAllApprovals(activeSingleResult.flaggedExcerpts, true)}
                        className="px-2 py-1 rounded text-[11px] font-semibold bg-white border border-slate-300 hover:bg-slate-100 cursor-pointer"
                      >
                        {isAr ? 'موافقة على الكل' : 'Approve All'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setAllApprovals(activeSingleResult.flaggedExcerpts, false)}
                        className="px-2 py-1 rounded text-[11px] font-semibold bg-white border border-slate-300 hover:bg-slate-100 cursor-pointer"
                      >
                        {isAr ? 'إلغاء الكل' : 'Clear All'}
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={
                        Boolean(loadingTarget) ||
                        Boolean(applyingTarget) ||
                        activeSingleResult.flaggedExcerpts.filter((x) => isExcerptApproved(x)).length === 0
                      }
                      onClick={() => void handleApplyApprovedFixes(activeSingleResult.detector, activeSingleResult.flaggedExcerpts)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white transition cursor-pointer"
                    >
                      {applyingTarget === activeSingleResult.detector ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>
                        {isAr
                          ? `موافق: تطبيق المعالجة وإعادة القياس (${activeSingleResult.name})`
                          : `Apply Approved Fixes & Re-Scan (${activeSingleResult.name})`}
                      </span>
                    </button>
                  </div>
                )}

                <div className="p-4 space-y-3">
                  {activeSingleResult.flaggedExcerpts.length === 0 ? (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 flex items-center gap-3 text-emerald-900 text-xs">
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                      <span>
                        {isAr
                          ? `لم يرصد ${activeSingleResult.name} أي جمل مقتبسة أو مقاطع آلية (0%).`
                          : `${activeSingleResult.name} flagged 0 passages in this document.`}
                      </span>
                    </div>
                  ) : (
                    activeSingleResult.flaggedExcerpts.map((item) => renderFlaggedExcerptCard(item, false))
                  )}
                </div>
              </div>

              {/* تحليل كل الجمل بالتفصيل (خاص بـ Getsolved) */}
              {activeSingleResult.allSentences && activeSingleResult.allSentences.length > 0 && (
                <div className="bg-white border border-edf-border rounded-lg overflow-hidden">
                  <div className="px-4 py-2.5 bg-[#f8fafc] border-b border-edf-border font-bold text-xs sm:text-sm text-edf-navy">
                    {isAr
                      ? `تحليل كل جملة على حدة (${activeSingleResult.allSentences.length} جملة) — Getsolved Sentence Matrix`
                      : `Sentence-by-Sentence Matrix (${activeSingleResult.allSentences.length} sentences)`}
                  </div>
                  <div className="divide-y divide-slate-100 max-h-[380px] overflow-y-auto" dir="ltr">
                    {activeSingleResult.allSentences.map((sent, idx) => {
                      const tone = scoreBadgeTone(sent.score);
                      return (
                        <div key={idx} className="p-3 flex flex-col sm:flex-row sm:items-start justify-between gap-2 hover:bg-slate-50">
                          <div className="space-y-1 flex-1">
                            <div className="text-[11px] font-mono-tabular text-edf-muted">Page {sent.page}</div>
                            <p className="text-xs text-slate-800 font-mono-tabular leading-relaxed">{sent.text}</p>
                            {sent.signals.length > 0 && (
                              <div className="flex flex-wrap gap-1 pt-0.5">
                                {sent.signals.map((sig, sIdx) => (
                                  <span
                                    key={sIdx}
                                    className="text-[10.5px] px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-700"
                                  >
                                    {sig}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                          <span
                            className={`px-2 py-0.5 rounded text-xs font-bold font-mono-tabular shrink-0 border ${tone.bg} ${tone.text} ${tone.border}`}
                          >
                            {sent.score}%
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
