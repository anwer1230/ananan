import fs from 'fs';
import path from 'path';
import { extractText } from 'unpdf';
import { OUTPUT_DIR } from './edfEngine.js';

export type DetectorId = 'zerogpt' | 'intenta' | 'getsolved';

export interface DocumentSegmentInput {
  page: number;
  label: string;
  text: string;
}

export interface DocumentExtractResult {
  sourceName: string;
  totalPages: number;
  analyzedPages: number;
  totalWords: number;
  totalChars: number;
  fullText: string;
  segments: DocumentSegmentInput[];
}

export interface FlaggedExcerpt {
  id: string;
  detector: DetectorId;
  page: number;
  pageLabel: string;
  text: string;
  score: number;
  reasons: string[];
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
  overallScore: number; // 0-100 AI / Plagiarism detection percentage
  rawScore?: number;
  humanScore: number; // 100 - overallScore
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

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Hardcoded allowlisted external endpoints (no user-controlled URLs -> prevents SSRF)
const ZEROGPT_DETECT_URL = 'https://api.zerogpt.com/api/detect/detectText';
const INTENTA_JOBS_URL = 'https://api.intenta.ai/api/v1/public/humanizer/jobs';
const GETSOLVED_AUTH_URL = 'https://getsolved.ai/graphql/ai_tool';
const GETSOLVED_DETECT_URL = 'https://wrtools-api.es-tech.co/graphql/ai_call';

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

export async function extractReportDocument(): Promise<DocumentExtractResult> {
  const pdfPath = path.join(OUTPUT_DIR, 'EDF_Real_Time_Scheduling_3CPUs_Report.pdf');
  if (!fs.existsSync(pdfPath)) {
    throw new Error('ملف التقرير PDF غير موجود على القرص بعد.');
  }
  const buf = fs.readFileSync(pdfPath);
  const { totalPages, text } = await extractText(new Uint8Array(buf), { mergePages: false });
  const pageArray = Array.isArray(text) ? text : [String(text || '')];

  const segments: DocumentSegmentInput[] = [];
  for (let i = 0; i < pageArray.length; i++) {
    const clean = String(pageArray[i] || '')
      .replace(/\r\n/g, '\n')
      .trim();
    if (clean.length >= 25) {
      segments.push({
        page: i + 1,
        label: `Page ${i + 1}`,
        text: clean,
      });
    }
  }

  const fullText = segments.map((s) => s.text).join('\n\n');
  if (fullText.trim().length < 20) {
    throw new Error('لم يتم استخراج نص كافٍ من التقرير للفحص.');
  }

  return {
    sourceName: 'EDF_Real_Time_Scheduling_3CPUs_Report.pdf',
    totalPages: totalPages || pageArray.length,
    analyzedPages: segments.length,
    totalWords: countWords(fullText),
    totalChars: fullText.length,
    fullText,
    segments,
  };
}

export function buildDocumentFromCustomText(rawText: string, sourceName = 'Custom Text Input'): DocumentExtractResult {
  const clean = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (clean.length < 20) {
    throw new Error('النص قصير جداً للفحص — يرجى إدخال 20 حرفاً على الأقل.');
  }
  if (clean.length > 50000) {
    throw new Error('حجم النص يتجاوز الحد المسموح (50,000 حرف).');
  }

  const rawBlocks = clean
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter((b) => b.length >= 20);

  const segments: DocumentSegmentInput[] =
    rawBlocks.length > 0
      ? rawBlocks.map((b, idx) => ({
          page: idx + 1,
          label: `Section ${idx + 1}`,
          text: b,
        }))
      : [{ page: 1, label: 'Section 1', text: clean }];

  return {
    sourceName,
    totalPages: segments.length,
    analyzedPages: segments.length,
    totalWords: countWords(clean),
    totalChars: clean.length,
    fullText: clean,
    segments,
  };
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => next());
  await Promise.all(workers);
  return results;
}

// ============================================================================
// 1. ZEROGPT REAL ENGINE (https://api.zerogpt.com/api/detect/detectText)
// ============================================================================
interface ZeroGptApiData {
  fakePercentage?: number;
  textWords?: number;
  aiWords?: number;
  isHuman?: number;
  h?: string[];
  hi?: string[];
  specialSentences?: string[];
  feedback?: string;
  detected_language?: string;
  sentences?: string[];
}

async function callZeroGptSingle(text: string): Promise<ZeroGptApiData> {
  const res = await fetch(ZEROGPT_DETECT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://www.zerogpt.com',
      Referer: 'https://www.zerogpt.com/',
      'User-Agent': BROWSER_UA,
    },
    body: JSON.stringify({ input_text: text }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    throw new Error(`ZeroGPT HTTP ${res.status}`);
  }
  const json = (await res.json()) as { success?: boolean; message?: string; data?: ZeroGptApiData };
  if (!json?.data && json?.success === false) {
    throw new Error(json.message || 'ZeroGPT returned an error');
  }
  return json.data || {};
}

export async function runZeroGptCheck(doc: DocumentExtractResult): Promise<SingleDetectorResult> {
  const startedAt = Date.now();
  try {
    const [fullData, segmentResults] = await Promise.all([
      callZeroGptSingle(doc.fullText),
      runWithConcurrency(doc.segments, 4, async (seg) => {
        const d = await callZeroGptSingle(seg.text);
        return { seg, d };
      }),
    ]);

    const overallScore = Number((fullData.fakePercentage ?? 0).toFixed(2));
    const humanScore = Number(Math.max(0, Math.min(100, 100 - overallScore)).toFixed(2));

    const flaggedExcerpts: FlaggedExcerpt[] = [];
    const seen = new Set<string>();

    const addFlag = (page: number, pageLabel: string, text: string, score: number, reason: string) => {
      const clean = String(text || '').trim();
      if (!clean) return;
      const key = `${page}::${clean}`;
      if (seen.has(key)) return;
      seen.add(key);
      flaggedExcerpts.push({
        id: `zg-${page}-${flaggedExcerpts.length + 1}`,
        detector: 'zerogpt',
        page,
        pageLabel,
        text: clean,
        score,
        reasons: [reason],
      });
    };

    const pageBreakdown: PageDetectionBreakdown[] = segmentResults.map(({ seg, d }) => {
      const pScore = Number((d.fakePercentage ?? 0).toFixed(2));
      const hList = Array.isArray(d.h) ? d.h : [];
      const hiList = Array.isArray(d.hi) ? d.hi : [];
      for (const s of hList) {
        addFlag(seg.page, seg.label, s, pScore > 0 ? pScore : 100, 'Flagged by ZeroGPT AI detector (primary highlight)');
      }
      for (const s of hiList) {
        addFlag(seg.page, seg.label, s, pScore > 0 ? pScore : 75, 'Flagged by ZeroGPT secondary highlight');
      }
      return {
        page: seg.page,
        label: seg.label,
        wordCount: d.textWords ?? countWords(seg.text),
        score: pScore,
        flaggedCount: hList.length + hiList.length,
      };
    });

    // Also include any full-document flagged sentence that wasn't caught at page granularity
    const fullH = [...(Array.isArray(fullData.h) ? fullData.h : []), ...(Array.isArray(fullData.hi) ? fullData.hi : [])];
    for (const s of fullH) {
      const clean = String(s || '').trim();
      if (!clean) continue;
      const matchedPage = doc.segments.find((seg) => seg.text.includes(clean));
      addFlag(
        matchedPage?.page ?? 0,
        matchedPage?.label ?? 'Full Document',
        clean,
        overallScore > 0 ? overallScore : 100,
        'Flagged in full-document ZeroGPT scan'
      );
    }

    return {
      detector: 'zerogpt',
      name: 'ZeroGPT',
      url: 'https://www.zerogpt.com',
      ok: true,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      overallScore,
      humanScore,
      totalWords: fullData.textWords ?? doc.totalWords,
      aiWords: fullData.aiWords ?? 0,
      detectedLanguage: fullData.detected_language || 'en',
      verdict:
        fullData.feedback ||
        (overallScore === 0 ? 'Your Text is Human Written (0% AI/GPT)' : `${overallScore}% AI/GPT Pattern Detected`),
      flaggedExcerpts,
      pageBreakdown,
    };
  } catch (err) {
    return {
      detector: 'zerogpt',
      name: 'ZeroGPT',
      url: 'https://www.zerogpt.com',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      overallScore: 0,
      humanScore: 0,
      totalWords: doc.totalWords,
      verdict: 'Check failed',
      flaggedExcerpts: [],
      pageBreakdown: [],
    };
  }
}

// ============================================================================
// 2. INTENTA REAL ENGINE (https://api.intenta.ai/api/v1/public/humanizer/jobs)
// ============================================================================
interface IntentaJobResponse {
  job_id?: string;
  job_token?: string;
  initial_score?: number;
  current_score?: number;
  status?: string;
  stage?: string;
  input_char_count?: number;
  detail?: string;
}

async function callIntentaSingle(text: string): Promise<IntentaJobResponse> {
  const createRes = await fetch(INTENTA_JOBS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://intenta.ai',
      Referer: 'https://intenta.ai/',
      'User-Agent': BROWSER_UA,
    },
    body: JSON.stringify({
      input_text: text,
      voice_preset: 'professor',
    }),
    signal: AbortSignal.timeout(20000),
  });

  if (!createRes.ok) {
    const errText = await createRes.text().catch(() => '');
    throw new Error(`Intenta HTTP ${createRes.status}${errText ? `: ${errText.slice(0, 120)}` : ''}`);
  }

  const job = (await createRes.json()) as IntentaJobResponse;
  if (!job.job_id || !job.job_token) {
    throw new Error(job.detail || 'Intenta did not return a valid job handle');
  }

  if (typeof job.initial_score === 'number') {
    return job;
  }

  const pollUrl = `${INTENTA_JOBS_URL}/${encodeURIComponent(job.job_id)}`;
  for (let attempt = 0; attempt < 22; attempt++) {
    await new Promise((r) => setTimeout(r, 550));
    const pollRes = await fetch(pollUrl, {
      headers: {
        Origin: 'https://intenta.ai',
        Referer: 'https://intenta.ai/',
        'User-Agent': BROWSER_UA,
        'X-Job-Token': job.job_token,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!pollRes.ok) continue;
    const polled = (await pollRes.json()) as IntentaJobResponse;
    if (typeof polled.initial_score === 'number' || polled.status === 'ready' || polled.status === 'completed') {
      return polled;
    }
    if (polled.status === 'failed' || polled.status === 'error') {
      throw new Error(polled.detail || 'Intenta analysis job failed');
    }
  }

  throw new Error('Intenta analysis timed out while polling job result');
}

function splitParagraphBlocks(text: string): string[] {
  const lines = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const blocks: string[] = [];
  let buf = '';
  for (const line of lines) {
    const candidate = buf ? `${buf}\n${line}` : line;
    if (candidate.length >= 160) {
      blocks.push(candidate);
      buf = '';
    } else {
      buf = candidate;
    }
  }
  if (buf) {
    if (blocks.length > 0 && buf.length < 70) {
      blocks[blocks.length - 1] = `${blocks[blocks.length - 1]}\n${buf}`;
    } else {
      blocks.push(buf);
    }
  }
  return blocks.filter((b) => b.length >= 45);
}

export async function runIntentaCheck(doc: DocumentExtractResult): Promise<SingleDetectorResult> {
  const startedAt = Date.now();
  try {
    const [fullRes, segResults] = await Promise.all([
      callIntentaSingle(doc.fullText),
      runWithConcurrency(doc.segments, 3, async (seg) => {
        const res = await callIntentaSingle(seg.text);
        return { seg, res };
      }),
    ]);

    const overallScore = Number((fullRes.initial_score ?? 0).toFixed(2));
    const humanScore = Number(Math.max(0, Math.min(100, 100 - overallScore)).toFixed(2));

    const flaggedExcerpts: FlaggedExcerpt[] = [];
    const pageBreakdown: PageDetectionBreakdown[] = [];

    // Inspect paragraphs inside any segment whose Intenta score > 0 so user sees exact flagged passages
    const subTasks: Array<{ page: number; label: string; block: string }> = [];
    for (const { seg, res } of segResults) {
      const pScore = Number((res.initial_score ?? 0).toFixed(2));
      let pageFlags = 0;

      if (pScore > 0) {
        const blocks = splitParagraphBlocks(seg.text);
        if (blocks.length > 1) {
          for (const b of blocks.slice(0, 4)) {
            subTasks.push({ page: seg.page, label: seg.label, block: b });
          }
        } else {
          pageFlags = 1;
          flaggedExcerpts.push({
            id: `intenta-p${seg.page}-1`,
            detector: 'intenta',
            page: seg.page,
            pageLabel: seg.label,
            text: seg.text,
            score: pScore,
            reasons: [`Intenta initial AI score: ${pScore}%`],
          });
        }
      }

      pageBreakdown.push({
        page: seg.page,
        label: seg.label,
        wordCount: countWords(seg.text),
        score: pScore,
        flaggedCount: pageFlags,
      });
    }

    if (subTasks.length > 0) {
      const blockResults = await runWithConcurrency(subTasks, 3, async (task) => {
        try {
          const r = await callIntentaSingle(task.block);
          return { task, score: Number((r.initial_score ?? 0).toFixed(2)) };
        } catch {
          return { task, score: -1 };
        }
      });

      const pageFlagCounts = new Map<number, number>();
      for (const { task, score } of blockResults) {
        if (score > 0) {
          pageFlagCounts.set(task.page, (pageFlagCounts.get(task.page) || 0) + 1);
          flaggedExcerpts.push({
            id: `intenta-p${task.page}-${flaggedExcerpts.length + 1}`,
            detector: 'intenta',
            page: task.page,
            pageLabel: task.label,
            text: task.block,
            score,
            reasons: [`Intenta passage AI score: ${score}%`],
          });
        }
      }

      // Fallback if page scored > 0 overall but individual split blocks failed or scored 0
      for (const pb of pageBreakdown) {
        const count = pageFlagCounts.get(pb.page) || 0;
        if (count > 0) {
          pb.flaggedCount = count;
        } else if (pb.score > 0 && pb.flaggedCount === 0) {
          const seg = doc.segments.find((s) => s.page === pb.page);
          if (seg) {
            pb.flaggedCount = 1;
            flaggedExcerpts.push({
              id: `intenta-p${pb.page}-fallback`,
              detector: 'intenta',
              page: pb.page,
              pageLabel: pb.label,
              text: seg.text,
              score: pb.score,
              reasons: [`Intenta section AI score: ${pb.score}%`],
            });
          }
        }
      }
    }

    flaggedExcerpts.sort((a, b) => b.score - a.score || a.page - b.page);

    return {
      detector: 'intenta',
      name: 'Intenta AI',
      url: 'https://intenta.ai',
      ok: true,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      overallScore,
      humanScore,
      totalWords: doc.totalWords,
      verdict:
        overallScore === 0
          ? '0% AI Detected by Intenta'
          : `${overallScore}% AI Probability Detected by Intenta (${flaggedExcerpts.length} flagged passages)`,
      flaggedExcerpts,
      pageBreakdown,
    };
  } catch (err) {
    return {
      detector: 'intenta',
      name: 'Intenta AI',
      url: 'https://intenta.ai',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      overallScore: 0,
      humanScore: 0,
      totalWords: doc.totalWords,
      verdict: 'Check failed',
      flaggedExcerpts: [],
      pageBreakdown: [],
    };
  }
}

// ============================================================================
// 3. GETSOLVED REAL ENGINE (getsolved.ai + wrtools-api.es-tech.co)
// ============================================================================
interface GetsolvedSentence {
  text?: string;
  signals?: string[];
  ai_probability_percent?: number;
}

interface GetsolvedDetectPayload {
  sentences?: GetsolvedSentence[];
  average_ai_probability_percent?: number;
  average_ai_probability_percent_reel?: number;
}

async function fetchGetsolvedClientHash(): Promise<string> {
  const res = await fetch(GETSOLVED_AUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://getsolved.ai',
      Referer: 'https://getsolved.ai/ai-detector',
      'User-Agent': BROWSER_UA,
    },
    body: JSON.stringify({
      query:
        'query AiTools($currentUserUrl: String!) { aiTools { userDataAiToolsAccessV2(currentUserUrl: $currentUserUrl) { clientHash userId status { code } } } }',
      variables: { currentUserUrl: 'https://getsolved.ai/ai-detector' },
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Getsolved session HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    data?: { aiTools?: { userDataAiToolsAccessV2?: { clientHash?: string } } };
  };
  const clientHash = json?.data?.aiTools?.userDataAiToolsAccessV2?.clientHash;
  if (!clientHash) {
    throw new Error('Getsolved did not return an active clientHash');
  }
  return clientHash;
}

async function callGetsolvedSingle(clientHash: string, text: string): Promise<GetsolvedDetectPayload> {
  const res = await fetch(GETSOLVED_DETECT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://getsolved.ai',
      Referer: 'https://getsolved.ai/',
      'User-Agent': BROWSER_UA,
    },
    body: JSON.stringify({
      query:
        'mutation FunnelAiDetector($clientHash: String!, $instructions: String!, $fileIdHashes: [String!]!, $sessionSourceUrl: String, $withSignals: Int) { funnelAiDetector(clientHash: $clientHash, instructions: $instructions, fileIdHashes: $fileIdHashes, sessionSourceUrl: $sessionSourceUrl, withSignals: $withSignals) { status { code message } aiDetectBySentenceData } }',
      variables: {
        clientHash,
        instructions: text,
        fileIdHashes: [],
        sessionSourceUrl: 'https://getsolved.ai/ai-detector',
        withSignals: 1,
      },
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    throw new Error(`Getsolved detector HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    data?: {
      funnelAiDetector?: {
        status?: { code?: number; message?: string };
        aiDetectBySentenceData?: string | GetsolvedDetectPayload;
      };
    };
  };

  const payload = json?.data?.funnelAiDetector;
  if (!payload?.aiDetectBySentenceData) {
    throw new Error(payload?.status?.message || 'Getsolved returned empty detection payload');
  }

  return typeof payload.aiDetectBySentenceData === 'string'
    ? (JSON.parse(payload.aiDetectBySentenceData) as GetsolvedDetectPayload)
    : payload.aiDetectBySentenceData;
}

export async function runGetsolvedCheck(doc: DocumentExtractResult): Promise<SingleDetectorResult> {
  const startedAt = Date.now();
  try {
    const clientHash = await fetchGetsolvedClientHash();

    const [fullRes, segResults] = await Promise.all([
      callGetsolvedSingle(clientHash, doc.fullText),
      runWithConcurrency(doc.segments, 3, async (seg) => {
        const res = await callGetsolvedSingle(clientHash, seg.text);
        return { seg, res };
      }),
    ]);

    const overallScore = Number((fullRes.average_ai_probability_percent ?? 0).toFixed(2));
    const rawScore = Number((fullRes.average_ai_probability_percent_reel ?? overallScore).toFixed(2));
    const humanScore = Number(Math.max(0, Math.min(100, 100 - overallScore)).toFixed(2));

    const flaggedExcerpts: FlaggedExcerpt[] = [];
    const allSentences: Array<{ page: number; text: string; score: number; signals: string[] }> = [];
    const seenSentences = new Set<string>();

    const pageBreakdown: PageDetectionBreakdown[] = segResults.map(({ seg, res }) => {
      const pScore = Number((res.average_ai_probability_percent ?? 0).toFixed(2));
      const pRaw = Number((res.average_ai_probability_percent_reel ?? pScore).toFixed(2));
      const sents = Array.isArray(res.sentences) ? res.sentences : [];
      let pageFlagged = 0;

      for (const s of sents) {
        const sText = String(s.text || '').trim();
        const sProb = Number((s.ai_probability_percent ?? 0).toFixed(2));
        const sSignals = Array.isArray(s.signals) ? s.signals.filter(Boolean) : [];
        if (!sText) continue;

        const key = `${seg.page}::${sText}`;
        if (!seenSentences.has(key)) {
          seenSentences.add(key);
          allSentences.push({
            page: seg.page,
            text: sText,
            score: sProb,
            signals: sSignals,
          });
        }

        if (sProb > 0 || sSignals.length > 0) {
          pageFlagged++;
          flaggedExcerpts.push({
            id: `gs-p${seg.page}-${flaggedExcerpts.length + 1}`,
            detector: 'getsolved',
            page: seg.page,
            pageLabel: seg.label,
            text: sText,
            score: sProb,
            reasons: sSignals.length > 0 ? sSignals : [`Getsolved sentence score: ${sProb}%`],
          });
        }
      }

      return {
        page: seg.page,
        label: seg.label,
        wordCount: countWords(seg.text),
        score: pScore,
        rawScore: pRaw,
        flaggedCount: pageFlagged,
      };
    });

    // Ensure any full-document sentence missed at page level is also included
    if (Array.isArray(fullRes.sentences)) {
      for (const s of fullRes.sentences) {
        const sText = String(s.text || '').trim();
        const sProb = Number((s.ai_probability_percent ?? 0).toFixed(2));
        const sSignals = Array.isArray(s.signals) ? s.signals.filter(Boolean) : [];
        if (!sText) continue;
        const already = allSentences.some((x) => x.text === sText);
        if (!already) {
          const matchedSeg = doc.segments.find((seg) => seg.text.includes(sText));
          const page = matchedSeg?.page ?? 0;
          const label = matchedSeg?.label ?? 'Full Document';
          allSentences.push({ page, text: sText, score: sProb, signals: sSignals });
          if (sProb > 0 || sSignals.length > 0) {
            flaggedExcerpts.push({
              id: `gs-full-${flaggedExcerpts.length + 1}`,
              detector: 'getsolved',
              page,
              pageLabel: label,
              text: sText,
              score: sProb,
              reasons: sSignals.length > 0 ? sSignals : [`Getsolved sentence score: ${sProb}%`],
            });
          }
        }
      }
    }

    flaggedExcerpts.sort((a, b) => b.score - a.score || a.page - b.page);

    return {
      detector: 'getsolved',
      name: 'Getsolved',
      url: 'https://getsolved.ai/ai-detector',
      ok: true,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      overallScore,
      rawScore,
      humanScore,
      totalWords: doc.totalWords,
      verdict:
        overallScore === 0
          ? '0% AI Detected by Getsolved'
          : `${overallScore}% AI Score (Model raw: ${rawScore}%) · ${flaggedExcerpts.length} flagged sentences`,
      flaggedExcerpts,
      pageBreakdown,
      allSentences,
    };
  } catch (err) {
    return {
      detector: 'getsolved',
      name: 'Getsolved',
      url: 'https://getsolved.ai/ai-detector',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      overallScore: 0,
      humanScore: 0,
      totalWords: doc.totalWords,
      verdict: 'Check failed',
      flaggedExcerpts: [],
      pageBreakdown: [],
    };
  }
}

export async function runAllDetectors(doc: DocumentExtractResult): Promise<UnifiedVerificationResult> {
  const startedAt = Date.now();
  const [zg, intenta, getsolved] = await Promise.all([
    runZeroGptCheck(doc),
    runIntentaCheck(doc),
    runGetsolvedCheck(doc),
  ]);

  return {
    sourceName: doc.sourceName,
    totalPages: doc.totalPages,
    analyzedPages: doc.analyzedPages,
    totalWords: doc.totalWords,
    totalChars: doc.totalChars,
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    detectors: {
      zerogpt: zg,
      intenta,
      getsolved,
    },
  };
}
