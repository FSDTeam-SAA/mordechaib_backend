/**
 * Call / meeting analysis summaries.
 *
 * The AI service returns `analysis.summary` as
 * `{ text_summary: string, bullet_point: string[] }`: a short prose overview,
 * then organized points (important information, decisions, customer requests,
 * next steps). Analyses stored before that change hold a plain string
 * (`"- point\n- point"`), so every reader goes through these helpers.
 */

export type AiStructuredSummary = {
  text_summary: string;
  bullet_point: string[];
};

export const MAX_SUMMARY_TEXT_CHARS = 2_000;
export const MAX_SUMMARY_POINTS = 15;
export const MAX_SUMMARY_POINT_CHARS = 500;

const LEADING_MARK = /^\s*(?:[-•*·▪●]+|\d{1,3}[.)])\s*/;

function clean(value: string) {
  return value.replace(LEADING_MARK, '').replace(/\s+/g, ' ').trim();
}

function points(values: unknown[]) {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const point = clean(value).slice(0, MAX_SUMMARY_POINT_CHARS);
    if (point && !out.some((p) => p.toLowerCase() === point.toLowerCase())) {
      out.push(point);
    }
    if (out.length === MAX_SUMMARY_POINTS) break;
  }
  return out;
}

/**
 * The structured summary, or `undefined` when there is nothing to say.
 * Throws a plain `Error` when the value has the wrong shape; callers turn
 * that into their own HTTP error.
 */
export function normalizeAiAnalysisSummary(
  value: unknown,
): AiStructuredSummary | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const lines = value.split(/\r?\n/).filter((line) => line.trim());
    const bullets = points(lines);
    const text = bullets.length > 1 ? bullets.join(' ') : clean(value);
    if (!text) return undefined;
    return {
      text_summary: text.slice(0, MAX_SUMMARY_TEXT_CHARS),
      bullet_point: bullets.length > 1 ? bullets : [],
    };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('summary must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (
    raw.bullet_point !== undefined &&
    (!Array.isArray(raw.bullet_point) ||
      raw.bullet_point.some((point) => typeof point !== 'string'))
  ) {
    throw new Error('summary.bullet_point must be an array of strings');
  }
  if (raw.text_summary !== undefined && typeof raw.text_summary !== 'string') {
    throw new Error('summary.text_summary must be a string');
  }
  const bullets = points((raw.bullet_point as unknown[] | undefined) ?? []);
  const text = clean((raw.text_summary as string | undefined) ?? '');
  if (text.length > MAX_SUMMARY_TEXT_CHARS) {
    throw new Error(
      `summary.text_summary exceeds ${MAX_SUMMARY_TEXT_CHARS} characters`,
    );
  }
  if (!text && !bullets.length) return undefined;
  return {
    text_summary: text || bullets.join(' ').slice(0, MAX_SUMMARY_TEXT_CHARS),
    bullet_point: bullets,
  };
}

/** Plain text for prompts, reports and keyword checks; never throws. */
export function aiAnalysisSummaryText(value: unknown): string | undefined {
  let summary: AiStructuredSummary | undefined;
  try {
    summary = normalizeAiAnalysisSummary(value);
  } catch {
    return undefined;
  }
  if (!summary) return undefined;
  return [
    summary.text_summary,
    ...summary.bullet_point.map((point) => `- ${point}`),
  ].join('\n');
}
