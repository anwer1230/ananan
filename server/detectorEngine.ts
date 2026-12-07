import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { extractText } from 'unpdf';
import { OUTPUT_DIR } from './edfEngine.js';
import { generateRemediationsForExcerpts } from './remediationEngine.js';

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

// Short-TTL cache + in-flight deduplication to prevent redundant bursts / 429 rate limits
const CACHE_FRESH_MS = 120_000; // 2 minutes fresh cache for identical document text
const CACHE_STALE_429_MS = 15 * 60_000; // 15 minutes fallback only if upstream returns 429
const resultCache = new Map<string, { storedAt: number; result: SingleDetectorResult }>();
const inFlightChecks = new Map<string, Promise<SingleDetectorResult>>();

function cacheKeyFor(detector: DetectorId, text: string): string {
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  return `${detector}::${hash}`;
}

function getFreshCached(key: string): SingleDetectorResult | null {
  const entry = resultCache.get(key);
  if (!entry || !entry.result.ok) return null;
  if (Date.now() - entry.storedAt <= CACHE_FRESH_MS) {
    return entry.result;
  }
  return null;
}

function getStale429Cached(key: string): SingleDetectorResult | null {
  const entry = resultCache.get(key);
  if (!entry || !entry.result.ok) return null;
  if (Date.now() - entry.storedAt <= CACHE_STALE_429_MS) {
    return entry.result;
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('429') || msg.includes('RATE_LIMIT_EXCEEDED') || msg.toLowerCase().includes('too many requests');
}

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

export function clearDetectorCache(): void {
  resultCache.clear();
}

function extractProseLinesForIntenta(pageText: string): string[] {
  const lines = pageText
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 25);

  const prose: string[] = [];
  for (const line of lines) {
    if (/^\d+\s*\/\s*\d+$/.test(line)) continue;
    if (/^(Job\s+r\s+p|Start\s+Job|CPU\s+Busy|Option\s+Kept)/i.test(line)) continue;
    const alphaWords = line.match(/[A-Za-z\u0600-\u06FF]{3,}/g) || [];
    if (alphaWords.length >= 5) {
      prose.push(line);
    }
  }
  return prose;
}

async function enrichExcerptsWithRemediations(
  detector: DetectorId,
  result: SingleDetectorResult
): Promise<SingleDetectorResult> {
  if (!result.ok || result.flaggedExcerpts.length === 0) {
    return result;
  }

  try {
    const proposals = await generateRemediationsForExcerpts(detector, result.flaggedExcerpts);
    const enriched = result.flaggedExcerpts.map((ex) => {
      const prop = proposals.get(ex.id);
      if (prop) {
        return {
          ...ex,
          remediationMethodAr: prop.remediationMethodAr,
          remediationMethodEn: prop.remediationMethodEn,
          proposedText: prop.proposedText,
        };
      }
      return {
        ...ex,
        remediationMethodAr:
          'تنويع طول الجمل وتبديل التراكيب المتكررة بصياغة تقنية مباشرة مع الإبقاء التام على الأرقام والمعرّفات.',
        remediationMethodEn:
          'Vary sentence length and replace repetitive phrasing with direct lab notes while keeping all numbers and IDs intact.',
      };
    });
    return { ...result, flaggedExcerpts: enriched };
  } catch (err) {
    console.warn(`[remediation] Failed to generate proposals for ${detector}:`, err instanceof Error ? err.message : err);
    return {
      ...result,
      flaggedExcerpts: result.flaggedExcerpts.map((ex) => ({
        ...ex,
        remediationMethodAr:
          'أعد صياغة هذه الجملة بأسلوب بشري طبيعي متغير الإيقاع دون تغيير أي رقم أو معرّف مهمة.',
        remediationMethodEn:
          'Rephrase with natural varied sentence rhythm while keeping every numeric value and job identifier unchanged.',
      })),
    };
  }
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
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(ZEROGPT_DETECT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://www.zerogpt.com',
          Referer: 'https://www.zerogpt.com/',
          'User-Agent': BROWSER_UA,
        },
        body: JSON.stringify({ input_text: text }),
        signal: AbortSignal.timeout(30000),
      });

      if (!res.ok) {
        throw new Error(`ZeroGPT HTTP ${res.status}`);
      }
      const json = (await res.json()) as { success?: boolean; message?: string; data?: ZeroGptApiData };
      if (!json?.data && json?.success === false) {
        throw new Error(json.message || 'ZeroGPT returned an error');
      }
      return json.data || {};
    } catch (err) {
      lastError = err;
      if (attempt === 0) {
        await sleep(900);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function executeZeroGptCheck(doc: DocumentExtractResult): Promise<SingleDetectorResult> {
  const startedAt = Date.now();
  try {
    // Run full-document scan first, then gentle per-page scans so partial segment errors never fail the run
    const fullData = await callZeroGptSingle(doc.fullText);

    const segmentResults =
      doc.segments.length <= 1
        ? [{ seg: doc.segments[0], d: fullData, failed: false }]
        : await runWithConcurrency(doc.segments, 2, async (seg) => {
            try {
              const d = await callZeroGptSingle(seg.text);
              return { seg, d, failed: false };
            } catch {
              return { seg, d: {} as ZeroGptApiData, failed: true };
            }
          });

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

    const pageBreakdown: PageDetectionBreakdown[] = segmentResults
      .filter((x) => !x.failed)
      .map(({ seg, d }) => {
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

export async function runZeroGptCheck(
  doc: DocumentExtractResult,
  options?: { forceRefresh?: boolean }
): Promise<SingleDetectorResult> {
  const key = cacheKeyFor('zerogpt', doc.fullText);
  if (!options?.forceRefresh) {
    const cached = getFreshCached(key);
    if (cached) return cached;

    const existing = inFlightChecks.get(key);
    if (existing) return existing;
  }

  const p = executeZeroGptCheck(doc)
    .then((res) => enrichExcerptsWithRemediations('zerogpt', res))
    .then((res) => {
      if (res.ok) resultCache.set(key, { storedAt: Date.now(), result: res });
      return res;
    })
    .finally(() => inFlightChecks.delete(key));

  inFlightChecks.set(key, p);
  return p;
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

async function callIntentaSingle(text: string, max429Retries = 1): Promise<IntentaJobResponse> {
  let attempt = 0;
  while (true) {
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
      signal: AbortSignal.timeout(18000),
    });

    if (createRes.status === 429 && attempt < max429Retries) {
      attempt++;
      const retryAfterSec = Number(createRes.headers.get('retry-after') || '0');
      const waitMs = Math.min(4500, Math.max(2200, retryAfterSec > 0 ? retryAfterSec * 1000 : 2500 * attempt));
      await sleep(waitMs);
      continue;
    }

    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => '');
      throw new Error(`Intenta HTTP ${createRes.status}${errText ? `: ${errText.slice(0, 140)}` : ''}`);
    }

    const job = (await createRes.json()) as IntentaJobResponse;
    if (!job.job_id || !job.job_token) {
      throw new Error(job.detail || 'Intenta did not return a valid job handle');
    }

    if (typeof job.initial_score === 'number') {
      return job;
    }

    const pollUrl = `${INTENTA_JOBS_URL}/${encodeURIComponent(job.job_id)}`;
    for (let pollAttempt = 0; pollAttempt < 18; pollAttempt++) {
      await sleep(550);
      const pollRes = await fetch(pollUrl, {
        headers: {
          Origin: 'https://intenta.ai',
          Referer: 'https://intenta.ai/',
          'User-Agent': BROWSER_UA,
          'X-Job-Token': job.job_token,
        },
        signal: AbortSignal.timeout(12000),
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
}

async function executeIntentaCheck(doc: DocumentExtractResult): Promise<SingleDetectorResult> {
  const startedAt = Date.now();
  const key = cacheKeyFor('intenta', doc.fullText);

  try {
    // Step 1: Always run ONE full-document check first (matches intenta.ai/ai-detector directly)
    let fullRes: IntentaJobResponse | null = null;
    try {
      fullRes = await callIntentaSingle(doc.fullText, 2);
    } catch (err) {
      if (isRateLimitError(err)) {
        const stale = getStale429Cached(key);
        if (stale) {
          return {
            ...stale,
            checkedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt,
          };
        }
      }
      throw err;
    }

    const overallScore = Number((fullRes.initial_score ?? 0).toFixed(2));
    const humanScore = Number(Math.max(0, Math.min(100, 100 - overallScore)).toFixed(2));

    const flaggedExcerpts: FlaggedExcerpt[] = [];
    const pageBreakdown: PageDetectionBreakdown[] = [];

    if (doc.segments.length <= 1) {
      const seg = doc.segments[0];
      pageBreakdown.push({
        page: seg.page,
        label: seg.label,
        wordCount: countWords(seg.text),
        score: overallScore,
        flaggedCount: overallScore > 0 ? 1 : 0,
      });
      if (overallScore > 0) {
        flaggedExcerpts.push({
          id: `intenta-p${seg.page}-1`,
          detector: 'intenta',
          page: seg.page,
          pageLabel: seg.label,
          text: seg.text,
          score: overallScore,
          reasons: [`Intenta initial AI score: ${overallScore}%`],
        });
      }
    } else {
      // Step 2: Run per-page checks with gentle concurrency=2, polite stagger, and a 26s safety budget
      // so Cloud Run proxy never hits a timeout while avoiding 429 bursts.
      let hitRateLimit = false;
      const pageDeadlineAt = startedAt + 26_000;
      await runWithConcurrency(doc.segments, 2, async (seg, idx) => {
        if (hitRateLimit || Date.now() >= pageDeadlineAt) return;
        if (idx > 0) await sleep(350);
        if (hitRateLimit || Date.now() >= pageDeadlineAt) return;
        try {
          const r = await callIntentaSingle(seg.text, 1);
          const pScore = Number((r.initial_score ?? 0).toFixed(2));
          const isFlagged = pScore > 0;
          pageBreakdown.push({
            page: seg.page,
            label: seg.label,
            wordCount: countWords(seg.text),
            score: pScore,
            flaggedCount: isFlagged ? 1 : 0,
          });
          if (isFlagged) {
            const proseLines = extractProseLinesForIntenta(seg.text);
            const itemsToAdd = proseLines.length > 0 ? proseLines.slice(0, 3) : [seg.text];
            itemsToAdd.forEach((snippet, sIdx) => {
              flaggedExcerpts.push({
                id: `intenta-p${seg.page}-${sIdx + 1}`,
                detector: 'intenta',
                page: seg.page,
                pageLabel: seg.label,
                text: snippet,
                score: pScore,
                reasons: [`Intenta section AI score: ${pScore}%`],
              });
            });
          }
        } catch (segErr) {
          if (isRateLimitError(segErr)) {
            hitRateLimit = true;
          }
        }
      });
      pageBreakdown.sort((a, b) => a.page - b.page);

      // If rate limit interrupted page scans while fullText scored > 0 and no pages were flagged yet, show prose excerpts
      if (overallScore > 0 && flaggedExcerpts.length === 0) {
        const firstSeg = doc.segments[0];
        const fallbackLines = extractProseLinesForIntenta(firstSeg?.text || doc.fullText);
        const primarySnippet = fallbackLines[0] || firstSeg?.text || doc.fullText.slice(0, 1000);
        flaggedExcerpts.push({
          id: 'intenta-full-1',
          detector: 'intenta',
          page: firstSeg?.page ?? 0,
          pageLabel: hitRateLimit ? 'Full Document (per-page scan paused at rate limit)' : 'Full Document',
          text: primarySnippet,
          score: overallScore,
          reasons: [`Intenta document AI score: ${overallScore}%`],
        });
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
          : `${overallScore}% AI Probability Detected by Intenta (${flaggedExcerpts.length} flagged sections)`,
      flaggedExcerpts,
      pageBreakdown,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const friendlyMsg = isRateLimitError(err)
      ? 'تم تجاوز حد الطلبات المؤقت من Intenta (429) — يرجى الانتظار بضع ثوانٍ ثم الضغط على إعادة المحاولة.'
      : rawMsg;
    return {
      detector: 'intenta',
      name: 'Intenta AI',
      url: 'https://intenta.ai',
      ok: false,
      error: friendlyMsg,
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

export async function runIntentaCheck(
  doc: DocumentExtractResult,
  options?: { forceRefresh?: boolean }
): Promise<SingleDetectorResult> {
  const key = cacheKeyFor('intenta', doc.fullText);
  if (!options?.forceRefresh) {
    const cached = getFreshCached(key);
    if (cached) return cached;

    const existing = inFlightChecks.get(key);
    if (existing) return existing;
  }

  const p = executeIntentaCheck(doc)
    .then((res) => enrichExcerptsWithRemediations('intenta', res))
    .then((res) => {
      if (res.ok) resultCache.set(key, { storedAt: Date.now(), result: res });
      return res;
    })
    .finally(() => inFlightChecks.delete(key));

  inFlightChecks.set(key, p);
  return p;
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
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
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
            'query AiTools($currentUserUrl: String!) { aiTools { userDataAiToolsAccessV2(currentUserUrl: $currentUserUrl) { clientHash userId status { code message } } } }',
          variables: { currentUserUrl: 'https://getsolved.ai/ai-detector' },
        }),
        signal: AbortSignal.timeout(18000),
      });

      if (!res.ok) {
        throw new Error(`Getsolved session HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        errors?: Array<{ message?: string }>;
        data?: { aiTools?: { userDataAiToolsAccessV2?: { clientHash?: string; status?: { code?: number; message?: string } } } };
      };
      if (json.errors?.length) {
        throw new Error(json.errors[0]?.message || 'Getsolved GraphQL session error');
      }
      const clientHash = json?.data?.aiTools?.userDataAiToolsAccessV2?.clientHash;
      if (!clientHash) {
        throw new Error(
          json?.data?.aiTools?.userDataAiToolsAccessV2?.status?.message ||
            'Getsolved did not return an active clientHash'
        );
      }
      return clientHash;
    } catch (err) {
      lastError = err;
      if (attempt === 0) await sleep(800);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function callGetsolvedSingle(clientHash: string, text: string): Promise<GetsolvedDetectPayload> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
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
        errors?: Array<{ message?: string }>;
        data?: {
          funnelAiDetector?: {
            status?: { code?: number; message?: string };
            aiDetectBySentenceData?: string | GetsolvedDetectPayload;
          };
        };
      };

      if (json.errors?.length) {
        throw new Error(json.errors[0]?.message || 'Getsolved GraphQL error');
      }

      const payload = json?.data?.funnelAiDetector;
      if (!payload?.aiDetectBySentenceData) {
        throw new Error(payload?.status?.message || 'Getsolved returned empty detection payload');
      }

      return typeof payload.aiDetectBySentenceData === 'string'
        ? (JSON.parse(payload.aiDetectBySentenceData) as GetsolvedDetectPayload)
        : payload.aiDetectBySentenceData;
    } catch (err) {
      lastError = err;
      if (attempt === 0) await sleep(900);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function executeGetsolvedCheck(doc: DocumentExtractResult): Promise<SingleDetectorResult> {
  const startedAt = Date.now();
  try {
    const clientHash = await fetchGetsolvedClientHash();

    let fullRes: GetsolvedDetectPayload | null = null;
    try {
      fullRes = await callGetsolvedSingle(clientHash, doc.fullText);
    } catch {
      fullRes = null;
    }

    const segResults =
      doc.segments.length <= 1 && fullRes
        ? [{ seg: doc.segments[0], res: fullRes, failed: false }]
        : await runWithConcurrency(doc.segments, 2, async (seg) => {
            try {
              const res = await callGetsolvedSingle(clientHash, seg.text);
              return { seg, res, failed: false };
            } catch {
              return { seg, res: {} as GetsolvedDetectPayload, failed: true };
            }
          });

    const successfulSegs = segResults.filter((x) => !x.failed);
    if (!fullRes && successfulSegs.length === 0) {
      throw new Error('Getsolved detection service did not return a response');
    }

    // Fallback weighted average if fullRes failed (e.g., very large text) while segments succeeded
    let overallScore = 0;
    let rawScore = 0;
    if (fullRes) {
      overallScore = Number((fullRes.average_ai_probability_percent ?? 0).toFixed(2));
      rawScore = Number((fullRes.average_ai_probability_percent_reel ?? overallScore).toFixed(2));
    } else {
      let totalW = 0;
      let weightedUi = 0;
      let weightedRaw = 0;
      for (const { seg, res } of successfulSegs) {
        const w = Math.max(1, countWords(seg.text));
        const ui = res.average_ai_probability_percent ?? 0;
        const rw = res.average_ai_probability_percent_reel ?? ui;
        totalW += w;
        weightedUi += w * ui;
        weightedRaw += w * rw;
      }
      overallScore = Number((weightedUi / Math.max(1, totalW)).toFixed(2));
      rawScore = Number((weightedRaw / Math.max(1, totalW)).toFixed(2));
    }

    const humanScore = Number(Math.max(0, Math.min(100, 100 - overallScore)).toFixed(2));

    const flaggedExcerpts: FlaggedExcerpt[] = [];
    const allSentences: Array<{ page: number; text: string; score: number; signals: string[] }> = [];
    const seenSentences = new Set<string>();

    const pageBreakdown: PageDetectionBreakdown[] = successfulSegs.map(({ seg, res }) => {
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

    if (fullRes && Array.isArray(fullRes.sentences)) {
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

export async function runGetsolvedCheck(
  doc: DocumentExtractResult,
  options?: { forceRefresh?: boolean }
): Promise<SingleDetectorResult> {
  const key = cacheKeyFor('getsolved', doc.fullText);
  if (!options?.forceRefresh) {
    const cached = getFreshCached(key);
    if (cached) return cached;

    const existing = inFlightChecks.get(key);
    if (existing) return existing;
  }

  const p = executeGetsolvedCheck(doc)
    .then((res) => enrichExcerptsWithRemediations('getsolved', res))
    .then((res) => {
      if (res.ok) resultCache.set(key, { storedAt: Date.now(), result: res });
      return res;
    })
    .finally(() => inFlightChecks.delete(key));

  inFlightChecks.set(key, p);
  return p;
}

export async function runAllDetectors(
  doc: DocumentExtractResult,
  options?: { forceRefresh?: boolean }
): Promise<UnifiedVerificationResult> {
  const startedAt = Date.now();
  const [zg, intenta, getsolved] = await Promise.all([
    runZeroGptCheck(doc, options),
    runIntentaCheck(doc, options),
    runGetsolvedCheck(doc, options),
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
