import React, { useState } from 'react';
import { Check, Copy, Layers, Loader2, Play, Share2, ShieldCheck, X } from 'lucide-react';
import { DetectorId } from '../types';
import { GetsolvedIcon, IntentaIcon, WhatsAppIcon, ZeroGptIcon } from './DetectorIcons';

interface ShareReportModalProps {
  open: boolean;
  lang: 'ar' | 'en';
  reportName: string;
  reportUrl: string;
  onClose: () => void;
  onShareToSingleDetector: (detector: DetectorId) => void;
  onShareToAllDetectors: () => void;
}

export function ShareReportModal({
  open,
  lang,
  reportName,
  reportUrl,
  onClose,
  onShareToSingleDetector,
  onShareToAllDetectors,
}: ShareReportModalProps) {
  const isAr = lang === 'ar';
  const [sharingPdfFile, setSharingPdfFile] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [shareHint, setShareHint] = useState<string | null>(null);

  if (!open) return null;

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const absoluteDownloadUrl = reportUrl.startsWith('http') ? reportUrl : `${origin}${reportUrl}`;

  const whatsappMessage = isAr
    ? `تقرير مشروع نظم التشغيل: جدولة EDF على 3 معالجات (${reportName})\nرابط تنزيل ملف PDF:\n${absoluteDownloadUrl}`
    : `Operating Systems EDF Report (3 CPUs) — ${reportName}\nDownload PDF:\n${absoluteDownloadUrl}`;

  const whatsappDirectUrl = `https://wa.me/?text=${encodeURIComponent(whatsappMessage)}`;

  const handleNativePdfShare = async () => {
    setSharingPdfFile(true);
    setShareHint(null);
    try {
      const res = await fetch(reportUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const file = new File([blob], reportName, { type: 'application/pdf' });

      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: reportName,
          text: isAr ? 'تقرير جدولة EDF على 3 معالجات (PDF)' : 'EDF 3-CPU Real-Time Scheduling Report (PDF)',
          files: [file],
        });
        onClose();
        return;
      }

      if (navigator.share) {
        await navigator.share({
          title: reportName,
          text: whatsappMessage,
          url: absoluteDownloadUrl,
        });
        onClose();
        return;
      }

      setShareHint(
        isAr
          ? 'المتصفح الحالي لا يدعم إرسال الملف مباشرة من واجهة المشاركة — استخدم زر واتساب المباشر أو انسخ الرابط.'
          : 'This browser does not support native file sharing — use the direct WhatsApp link or copy link below.'
      );
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setShareHint(
          isAr
            ? 'تعذر فتح نافذة مشاركة الجهاز — يمكنك الإرسال مباشرة عبر رابط واتساب أدناه.'
            : 'Could not open native share sheet — use the WhatsApp contact button below.'
        );
      }
    } finally {
      setSharingPdfFile(false);
    }
  };

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(whatsappMessage);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      setShareHint(absoluteDownloadUrl);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'مشاركة التقرير والتحقق من الاقتباس' : 'Share Report & Plagiarism Verification'}
    >
      <div
        className="w-full max-w-xl bg-white rounded-xl border border-edf-border shadow-2xl overflow-hidden menu-anim"
        onClick={(e) => e.stopPropagation()}
      >
        {/* الرأس */}
        <div className="bg-gradient-to-r from-edf-navy via-edf-blue to-edf-navy text-white px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-white/15 flex items-center justify-center">
              <Share2 className="w-4 h-4 text-sky-300" />
            </div>
            <div>
              <h3 className="text-sm font-bold">
                {isAr ? 'مشاركة التقرير أو إرساله لفحص الاقتباس' : 'Share Report or Verify Plagiarism'}
              </h3>
              <p className="text-[11px] text-sky-100 font-mono-tabular truncate max-w-[320px]">{reportName}</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={isAr ? 'إغلاق' : 'Close'}
            className="w-7 h-7 rounded-md hover:bg-white/15 flex items-center justify-center transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4 max-h-[82vh] overflow-y-auto">
          {/* 1. المشاركة إلى جهات اتصال واتساب */}
          <section className="border border-slate-200 rounded-lg p-3.5 bg-edf-surface/40 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <WhatsAppIcon className="w-6 h-6 shrink-0" />
                <div>
                  <h4 className="text-xs sm:text-sm font-bold text-edf-navy">
                    {isAr ? '1. مشاركة إلى جهات اتصال واتساب' : '1. Share to WhatsApp Contacts'}
                  </h4>
                  <p className="text-[11px] text-edf-muted">
                    {isAr
                      ? 'إرسال ملف PDF مباشرة أو فتح محادثة واتساب مع رابط تنزيل التقرير.'
                      : 'Send the PDF file directly or open WhatsApp with the report download link.'}
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <a
                href={whatsappDirectUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#25D366] hover:bg-[#1ebe5d] text-white text-xs font-bold transition shadow-2xs"
              >
                <WhatsAppIcon className="w-4 h-4" />
                <span>{isAr ? 'إرسال عبر واتساب الآن' : 'Send via WhatsApp'}</span>
              </a>

              <button
                type="button"
                disabled={sharingPdfFile}
                onClick={handleNativePdfShare}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-edf-navy text-xs font-semibold transition cursor-pointer"
              >
                {sharingPdfFile ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Share2 className="w-3.5 h-3.5" />
                )}
                <span>{isAr ? 'مشاركة ملف PDF عبر تطبيقات الجهاز' : 'Share PDF File (Device Sheet)'}</span>
              </button>

              <button
                type="button"
                onClick={handleCopyLink}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-medium transition cursor-pointer"
              >
                {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedLink ? (isAr ? 'تم النسخ' : 'Copied') : isAr ? 'نسخ الرابط' : 'Copy Link'}</span>
              </button>
            </div>

            {shareHint && (
              <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                {shareHint}
              </div>
            )}
          </section>

          {/* 2. إرسال إلى وظيفة كشف محددة */}
          <section className="border border-slate-200 rounded-lg p-3.5 space-y-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-edf-blue shrink-0" />
              <div>
                <h4 className="text-xs sm:text-sm font-bold text-edf-navy">
                  {isAr ? '2. إرسال التقرير إلى وظيفة كشف محددة' : '2. Send Report to an Individual Detector'}
                </h4>
                <p className="text-[11px] text-edf-muted">
                  {isAr
                    ? 'افحص التقرير داخل واجهة الوظيفة المختارة واعرض النسبة الدقيقة والعبارات المُعلّمة.'
                    : 'Inspect the report inside a specific detector interface with its exact score and flagged spans.'}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onShareToSingleDetector('zerogpt');
                }}
                className="p-3 rounded-lg border border-slate-200 hover:border-slate-400 hover:bg-slate-50 transition text-start flex items-center gap-2.5 cursor-pointer"
              >
                <ZeroGptIcon className="w-8 h-8 shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-bold text-edf-navy">ZeroGPT</div>
                  <div className="text-[10.5px] text-edf-muted truncate">
                    {isAr ? 'فحص ومتابعة' : 'Scan & Verify'}
                  </div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onShareToSingleDetector('intenta');
                }}
                className="p-3 rounded-lg border border-slate-200 hover:border-indigo-400 hover:bg-indigo-50/40 transition text-start flex items-center gap-2.5 cursor-pointer"
              >
                <IntentaIcon className="w-8 h-8 shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-bold text-edf-navy">Intenta AI</div>
                  <div className="text-[10.5px] text-edf-muted truncate">
                    {isAr ? 'فحص ومتابعة' : 'Scan & Verify'}
                  </div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onShareToSingleDetector('getsolved');
                }}
                className="p-3 rounded-lg border border-slate-200 hover:border-emerald-500 hover:bg-emerald-50/40 transition text-start flex items-center gap-2.5 cursor-pointer"
              >
                <GetsolvedIcon className="w-8 h-8 shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-bold text-edf-navy">Getsolved</div>
                  <div className="text-[10.5px] text-edf-muted truncate">
                    {isAr ? 'فحص ومتابعة' : 'Scan & Verify'}
                  </div>
                </div>
              </button>
            </div>
          </section>

          {/* 3. مشاركة إلى الثلاث وظائف معاً — متابعة وتحقق في واجهة موحدة */}
          <section className="border border-sky-200 bg-sky-50/60 rounded-lg p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <h4 className="text-xs sm:text-sm font-bold text-edf-navy flex items-center gap-2">
                  <Layers className="w-4 h-4 text-edf-blue shrink-0" />
                  <span>
                    {isAr
                      ? '3. مشاركة إلى الثلاث وظائف معاً (متابعة وتحقق)'
                      : '3. Share to All 3 Detectors Together (Verify All)'}
                  </span>
                </h4>
                <p className="text-[11px] text-slate-700 leading-relaxed">
                  {isAr
                    ? 'يقوم بفحص التقرير فعلياً عبر ZeroGPT و Intenta و Getsolved في آنٍ واحد وعرض النتائج في واجهة موحدة مع أيقونة كل وظيفة أسفل نتيجتها وتحديد الاقتباس بالضبط.'
                    : 'Runs live scans across ZeroGPT, Intenta, and Getsolved simultaneously and presents all scores with service icons and exact flagged passages in a unified view.'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-2">
                <ZeroGptIcon className="w-6 h-6" />
                <IntentaIcon className="w-6 h-6" />
                <GetsolvedIcon className="w-6 h-6" />
              </div>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onShareToAllDetectors();
                }}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-edf-blue hover:bg-edf-navy text-white text-xs font-bold transition shadow-xs cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isAr ? 'متابعة وتحقق عبر الثلاث وظائف' : 'Continue & Verify All 3'}</span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
