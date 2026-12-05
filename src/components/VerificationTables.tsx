import React from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import { AttemptResult } from '../types';

interface VerificationTablesProps {
  title: string;
  attempt: AttemptResult;
  lang: 'ar' | 'en';
}

export const VerificationTables: React.FC<VerificationTablesProps> = ({
  title,
  attempt,
  lang,
}) => {
  const cpuKeys = Object.keys(attempt.schedule).sort((a, b) => Number(a) - Number(b));
  const isOk = attempt.missed.length === 0;

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="text-sm font-semibold text-slate-900">{title}</h4>
          <p className="text-xs text-slate-500 mt-0.5 font-mono-tabular">
            Makespan = {attempt.makespan} {lang === 'ar' ? 'وحدة' : 'units'} ·{' '}
            {lang === 'ar' ? `فائت: ${attempt.missed.length}` : `Missed: ${attempt.missed.length}`}
          </p>
        </div>
        <div
          className={`flex items-center gap-1.5 text-xs font-semibold ${
            isOk ? 'text-emerald-700' : 'text-red-700'
          }`}
        >
          {isOk ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
          <span>
            {isOk
              ? lang === 'ar'
                ? 'نجاح — كل المهام قبل الموعد'
                : 'PASSED — All deadlines met'
              : lang === 'ar'
              ? `فشل EDF — ${attempt.missed.length} تجاوز`
              : `EDF FAILED — ${attempt.missed.length} missed`}
          </span>
        </div>
      </div>

      {/* CPU Intervals */}
      <div className="p-4 border-b border-slate-200" dir="ltr">
        <div className="text-xs font-semibold text-slate-700 mb-2">
          {lang === 'ar' ? 'خريطة توزيع المعالجات (CPU Intervals)' : 'CPU Dispatch Intervals'}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 border-y border-slate-200 text-slate-600">
                <th className="py-2 px-3 text-left font-semibold w-24">CPU</th>
                <th className="py-2 px-3 text-left font-semibold">Intervals</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono-tabular">
              {cpuKeys.map((cpu) => {
                const slices = attempt.schedule[cpu] || [];
                const formatted = slices.map(([s, e, n]) => `[${s}-${e}] ${n}`).join(', ');
                return (
                  <tr key={cpu} className="hover:bg-slate-50">
                    <td className="py-2 px-3 font-semibold text-slate-900 whitespace-nowrap">
                      CPU {Number(cpu) + 1}
                    </td>
                    <td className="py-2 px-3 text-slate-700 leading-relaxed">
                      {formatted || '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Deadline Verification Table */}
      <div className="p-4 border-b border-slate-200" dir="ltr">
        <div className="text-xs font-semibold text-slate-700 mb-2">
          {lang === 'ar' ? 'جدول التحقق من المواعيد النهائية' : 'Deadline Verification'}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 border-y border-slate-200 text-slate-600">
                <th className="py-2 px-2 text-left font-semibold">Job</th>
                <th className="py-2 px-2 text-right font-semibold">r</th>
                <th className="py-2 px-2 text-right font-semibold">p</th>
                <th className="py-2 px-2 text-right font-semibold">d</th>
                <th className="py-2 px-2 text-center font-semibold">CPU</th>
                <th className="py-2 px-2 text-right font-semibold">Window</th>
                <th className="py-2 px-2 text-left font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono-tabular">
              {attempt.checks.map((c) => (
                <tr key={c.name} className="hover:bg-slate-50">
                  <td className="py-1.5 px-2 font-semibold text-slate-900">{c.name}</td>
                  <td className="py-1.5 px-2 text-right text-slate-600">{c.r}</td>
                  <td className="py-1.5 px-2 text-right text-slate-600">{c.p}</td>
                  <td className="py-1.5 px-2 text-right text-slate-600">{c.d}</td>
                  <td className="py-1.5 px-2 text-center text-slate-700">
                    {c.cpu ? `CPU ${c.cpu}` : '-'}
                  </td>
                  <td className="py-1.5 px-2 text-right font-semibold text-slate-900">
                    {c.start !== null && c.completion !== null ? `[${c.start}, ${c.completion}]` : '-'}
                  </td>
                  <td className="py-1.5 px-2">
                    <span
                      className={`inline-flex items-center gap-1 font-semibold ${
                        c.ok ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {c.ok ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>OK</span>
                        </>
                      ) : (
                        <>
                          <XCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>MISSED</span>
                        </>
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Step-by-Step Dispatch Trace */}
      {attempt.trace && attempt.trace.length > 0 && (
        <div className="p-4" dir="ltr">
          <div className="text-xs font-semibold text-slate-700 mb-2">
            {lang === 'ar'
              ? 'تتبع قرارات الجدولة خطوة بخطوة (First-Available-CPU EDF)'
              : 'Step-by-Step EDF Dispatch Trace'}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11.5px] font-mono-tabular">
            {attempt.trace.map((step, i) => (
              <div
                key={i}
                className="flex items-center justify-between px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded"
              >
                <span className="text-slate-800">
                  <span className="font-semibold">t={step.time}</span>: {step.job} (d={step.deadline}) → CPU {step.cpu} [{step.start}–{step.end}]
                </span>
                <span className={`font-semibold ${step.ok ? 'text-emerald-700' : 'text-red-700'}`}>
                  {step.ok ? 'OK' : 'MISS'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
