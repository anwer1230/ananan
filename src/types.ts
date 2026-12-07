export type SchedulingMode = 'non_preemptive' | 'preemptive' | 'edf_main';
export type SolutionStrategy =
  | 'deadline_relaxation'
  | 'admission_control'
  | 'burst_compression'
  | 'add_cpu_moldable';

export interface JobInput {
  name: string;
  r: number;
  p: number;
  d: number;
}

export interface DispatchTraceItem {
  time: number;
  cpu: number;
  job: string;
  start: number;
  end: number;
  deadline: number;
  ok: boolean;
}

export interface DeadlineCheck {
  name: string;
  r: number;
  p: number;
  d: number;
  start: number | null;
  completion: number | null;
  cpu: number | null;
  ok: boolean;
}

export interface AttemptResult {
  cpus: number;
  makespan: number;
  missed: Array<{ name: string; finished: number; deadline: number }>;
  schedule: Record<string, Array<[number, number, string]>>;
  trace: DispatchTraceItem[];
  checks: DeadlineCheck[];
}

export interface FeasibilityInfo {
  totalWork: number;
  maxDeadline: number;
  totalCapacity: number;
  capacityDeficit: number;
  individuallyInfeasible: Array<{
    name: string;
    r: number;
    p: number;
    d: number;
    window: number;
  }>;
  criticalWindow: {
    windowEnd: number;
    demand: number;
    baseCapacity: number;
    deficit: number;
    jobsIncluded: string[];
  } | null;
}

export interface ArtifactInfo {
  name: string;
  path: string;
  sizeBytes: number;
  sizeHuman: string;
  mtime: string;
  url: string;
}

export interface ProjectFileInfo {
  name: string;
  relPath: string;
  sizeBytes: number;
  sizeHuman: string;
  mtime: string;
}

export interface RunResult {
  runId: string;
  timestamp: string;
  durationMs: number;
  exitCode: number;
  command: string;
  pythonVersion: string;
  mode: SchedulingMode;
  strategy: SolutionStrategy;
  baseCpus: number;
  solCpus: number;
  solMode: SchedulingMode;
  droppedJobs: string[];
  jobs: JobInput[];
  solutionJobs: JobInput[];
  feasibility: FeasibilityInfo;
  attempt1: AttemptResult;
  solution: AttemptResult;
  logs: string[];
  artifacts: ArtifactInfo[];
}

export interface ApiStateResponse {
  run: RunResult;
  files: ProjectFileInfo[];
  artifacts: ArtifactInfo[];
}

export const JOB_PALETTE = [
  '#1f77b4', '#aec7e8', '#ff7f0e', '#ffbb78', '#2ca02c',
  '#98df8a', '#d62728', '#ff9896', '#9467bd', '#c5b0d5',
  '#8c564b', '#c49c94', '#e377c2', '#f7b6d2', '#7f7f7f',
  '#c7c7c7', '#bcbd22', '#dbdb8d', '#17becf', '#9edae5',
];

export function getContrastText(hex: string): string {
  const c = hex.replace('#', '');
  const r = parseInt(c.substring(0, 2), 16);
  const g = parseInt(c.substring(2, 4), 16);
  const b = parseInt(c.substring(4, 6), 16);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 145 ? '#0f172a' : '#ffffff';
}

export type DetectorId = 'zerogpt' | 'intenta' | 'getsolved';

export interface FlaggedExcerpt {
  id: string;
  detector: DetectorId;
  page: number;
  pageLabel: string;
  text: string;
  score: number;
  reasons: string[];
  remediationMethodAr?: string;
  remediationMethodEn?: string;
  proposedText?: string;
}

export interface PageDetectionBreakdown {
  page: number;
  label: string;
  wordCount: number;
  score: number;
  rawScore?: number;
  flaggedCount: number;
}

export interface SingleDetectorResult {
  detector: DetectorId;
  name: string;
  url: string;
  ok: boolean;
  error?: string;
  checkedAt: string;
  durationMs: number;
  overallScore: number;
  rawScore?: number;
  humanScore: number;
  totalWords: number;
  aiWords?: number;
  detectedLanguage?: string;
  verdict: string;
  flaggedExcerpts: FlaggedExcerpt[];
  pageBreakdown: PageDetectionBreakdown[];
  allSentences?: Array<{
    page: number;
    text: string;
    score: number;
    signals: string[];
  }>;
}

export interface UnifiedVerificationResult {
  sourceName: string;
  totalPages: number;
  analyzedPages: number;
  totalWords: number;
  totalChars: number;
  checkedAt: string;
  durationMs: number;
  detectors: {
    zerogpt: SingleDetectorResult;
    intenta: SingleDetectorResult;
    getsolved: SingleDetectorResult;
  };
}

export interface ApplyFixResponse {
  success: boolean;
  source: 'report' | 'text';
  target: DetectorId | 'all';
  appliedCount: number;
  updatedText?: string;
  result?: SingleDetectorResult;
  unified?: UnifiedVerificationResult;
}


