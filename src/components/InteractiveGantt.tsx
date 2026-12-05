import React, { useMemo, useState } from 'react';
import { AttemptResult, JobInput, JOB_PALETTE, getContrastText } from '../types';

interface InteractiveGanttProps {
  title: string;
  attempt: AttemptResult;
  jobs: JobInput[];
  pngUrl?: string;
  viewMode: 'interactive' | 'png';
  lang: 'ar' | 'en';
}

export const InteractiveGantt: React.FC<InteractiveGanttProps> = ({
  title,
  attempt,
  jobs,
  pngUrl,
  viewMode,
  lang,
}) => {
  const [hoveredSlice, setHoveredSlice] = useState<{
    cpu: number;
    start: number;
    end: number;
    jobName: string;
    job?: JobInput;
  } | null>(null);

  const colorMap = useMemo(() => {
    const map: Record<string, string> = {};
    jobs.forEach((j, idx) => {
      map[j.name] = JOB_PALETTE[idx % JOB_PALETTE.length];
    });
    return map;
  }, [jobs]);

  const jobMap = useMemo(() => {
    const m: Record<string, JobInput> = {};
    jobs.forEach((j) => {
      m[j.name] = j;
    });
    return m;
  }, [jobs]);

  if (viewMode === 'png' && pngUrl) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-4">
        <div className="flex items-center justify-between mb-3">
          <h4 className="text-sm font-semibold text-slate-900">{title}</h4>
          <a
            href={`${pngUrl}${pngUrl.includes('?') ? '&' : '?'}download=1`}
            className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
          >
            {lang === 'ar' ? 'تنزيل PNG' : 'Download PNG'}
          </a>
        </div>
        <div className="bg-slate-50 border border-slate-200 rounded p-2 flex items-center justify-center">
          <img
            src={pngUrl}
            alt={title}
            referrerPolicy="no-referrer"
            className="w-full h-auto max-h-[340px] object-contain"
          />
        </div>
      </div>
    );
  }

  const width = 960;
  const nCpu = attempt.cpus;
  const padLeft = 72;
  const padRight = 24;
  const padTop = 64;
  const padBottom = 38;
  const rowH = 44;
  const height = padTop + nCpu * rowH + padBottom;
  const plotW = width - padLeft - padRight;
  const maxD = Math.max(...jobs.map((j) => j.d), attempt.makespan, 25);
  const xMax = maxD + 1;
  const xScale = (t: number) => padLeft + (t / xMax) * plotW;

  const tickStep = xMax > 30 ? 5 : xMax > 18 ? 2 : 1;
  const ticks: number[] = [];
  for (let t = 0; t <= xMax; t += tickStep) ticks.push(t);

  const deadlineGroups: Record<number, string[]> = {};
  jobs.forEach((j) => {
    if (!deadlineGroups[j.d]) deadlineGroups[j.d] = [];
    deadlineGroups[j.d].push(`${j.name}=${j.d}`);
  });

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4" dir="ltr">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h4 className="text-sm font-semibold text-slate-900">{title}</h4>
        <div className="text-xs text-slate-500 font-mono-tabular min-h-[18px]">
          {hoveredSlice ? (
            <span className="text-slate-900 font-semibold">
              CPU {hoveredSlice.cpu + 1}: [{hoveredSlice.start}–{hoveredSlice.end}] {hoveredSlice.jobName}
              {hoveredSlice.job
                ? ` (r=${hoveredSlice.job.r}, p=${hoveredSlice.job.p}, d=${hoveredSlice.job.d})`
                : ''}
            </span>
          ) : (
            <span>
              {lang === 'ar'
                ? 'مرر المؤشر على أي شريحة زمنية لعرض التفاصيل'
                : 'Hover any slice to inspect interval details'}
            </span>
          )}
        </div>
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-auto min-w-[640px] select-none"
          role="img"
          aria-label={title}
        >
          <rect
            x={padLeft}
            y={padTop}
            width={plotW}
            height={nCpu * rowH}
            fill="#f8fafc"
            stroke="#cbd5e1"
            strokeWidth={1}
          />

          {ticks.map((t) => {
            const x = xScale(t);
            return (
              <g key={`tick-${t}`}>
                <line
                  x1={x}
                  y1={padTop}
                  x2={x}
                  y2={padTop + nCpu * rowH}
                  stroke="#e2e8f0"
                  strokeDasharray="3,4"
                />
                <text
                  x={x}
                  y={padTop + nCpu * rowH + 18}
                  textAnchor="middle"
                  fontSize="11"
                  fill="#475569"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {t}
                </text>
              </g>
            );
          })}

          {Array.from({ length: nCpu }).map((_, cpu) => {
            const cy = padTop + cpu * rowH + rowH / 2;
            const slices = attempt.schedule[String(cpu)] || [];
            return (
              <g key={`cpu-${cpu}`}>
                {cpu > 0 && (
                  <line
                    x1={padLeft}
                    y1={padTop + cpu * rowH}
                    x2={padLeft + plotW}
                    y2={padTop + cpu * rowH}
                    stroke="#e2e8f0"
                  />
                )}
                <text
                  x={padLeft - 10}
                  y={cy + 4}
                  textAnchor="end"
                  fontSize="12"
                  fontWeight="600"
                  fill="#0f172a"
                  fontFamily="JetBrains Mono, monospace"
                >
                  CPU {cpu + 1}
                </text>
                {slices.map(([s, e, name], idx) => {
                  const bx = xScale(s);
                  const bw = Math.max(2, xScale(e) - bx);
                  const barH = 28;
                  const by = cy - barH / 2;
                  const bg = colorMap[name] || '#64748b';
                  const fg = getContrastText(bg);
                  const isHovered =
                    hoveredSlice &&
                    hoveredSlice.cpu === cpu &&
                    hoveredSlice.start === s &&
                    hoveredSlice.jobName === name;

                  return (
                    <g
                      key={`${cpu}-${idx}-${s}-${name}`}
                      onMouseEnter={() =>
                        setHoveredSlice({
                          cpu,
                          start: s,
                          end: e,
                          jobName: name,
                          job: jobMap[name],
                        })
                      }
                      onMouseLeave={() => setHoveredSlice(null)}
                      className="cursor-pointer"
                    >
                      <rect
                        x={bx}
                        y={by}
                        width={bw}
                        height={barH}
                        fill={bg}
                        stroke={isHovered ? '#1d4ed8' : '#0f172a'}
                        strokeWidth={isHovered ? 2 : 0.75}
                        rx={2}
                      />
                      {bw >= 18 && (
                        <text
                          x={bx + bw / 2}
                          y={cy + 4}
                          textAnchor="middle"
                          fontSize={bw >= 30 ? 11 : 9}
                          fontWeight="700"
                          fill={fg}
                          fontFamily="JetBrains Mono, monospace"
                        >
                          {name}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            );
          })}

          {Object.entries(deadlineGroups).map(([dStr, labels]) => {
            const d = Number(dStr);
            const x = xScale(d);
            return (
              <g key={`dl-${d}`}>
                <line
                  x1={x}
                  y1={padTop - 6}
                  x2={x}
                  y2={padTop + nCpu * rowH}
                  stroke="#dc2626"
                  strokeWidth={1.2}
                  strokeDasharray="4,4"
                  opacity={0.75}
                />
                <text
                  x={x}
                  y={padTop - 10}
                  transform={`rotate(-42 ${x} ${padTop - 10})`}
                  fontSize="9.5"
                  fontWeight="600"
                  fill="#b91c1c"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {labels.join(', ')}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};
