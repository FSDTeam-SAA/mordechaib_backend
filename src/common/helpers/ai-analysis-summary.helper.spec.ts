import {
  aiAnalysisSummaryText,
  normalizeAiAnalysisSummary,
} from './ai-analysis-summary.helper';

describe('AI analysis summary helper', () => {
  it('keeps a structured summary and cleans its bullet points', () => {
    expect(
      normalizeAiAnalysisSummary({
        text_summary: 'Pricing call with Acme.',
        bullet_point: ['- Pricing agreed', 'Pricing agreed', '2) Send the deck', ''],
      }),
    ).toEqual({
      text_summary: 'Pricing call with Acme.',
      bullet_point: ['Pricing agreed', 'Send the deck'],
    });
  });

  it('turns an older bullet-string summary into the structured shape', () => {
    expect(
      normalizeAiAnalysisSummary('- Quote requested\n- Meeting on Friday'),
    ).toEqual({
      text_summary: 'Quote requested Meeting on Friday',
      bullet_point: ['Quote requested', 'Meeting on Friday'],
    });
    expect(normalizeAiAnalysisSummary('One paragraph only.')).toEqual({
      text_summary: 'One paragraph only.',
      bullet_point: [],
    });
  });

  it('fills a missing text summary from the points and drops empty summaries', () => {
    expect(
      normalizeAiAnalysisSummary({ bullet_point: ['A', 'B'] }),
    ).toEqual({ text_summary: 'A B', bullet_point: ['A', 'B'] });
    expect(normalizeAiAnalysisSummary(undefined)).toBeUndefined();
    expect(
      normalizeAiAnalysisSummary({ text_summary: ' ', bullet_point: [] }),
    ).toBeUndefined();
  });

  it('rejects a malformed summary', () => {
    expect(() => normalizeAiAnalysisSummary(['a'])).toThrow();
    expect(() =>
      normalizeAiAnalysisSummary({ text_summary: 1, bullet_point: [] }),
    ).toThrow();
    expect(() =>
      normalizeAiAnalysisSummary({ text_summary: 'x', bullet_point: [1] }),
    ).toThrow();
  });

  it('trims an over-long text summary instead of rejecting the analysis', () => {
    // An emoji is 2 UTF-16 units in JS but 1 character for the AI service.
    const summary = normalizeAiAnalysisSummary({
      text_summary: '\u{1F4DE}' + 'x'.repeat(1_999),
    });
    expect(summary!.text_summary.length).toBe(2_000);
  });

  it('renders plain text for prompts and reports without throwing', () => {
    expect(
      aiAnalysisSummaryText({
        text_summary: 'Call recap.',
        bullet_point: ['Budget approved'],
      }),
    ).toBe('Call recap.\n- Budget approved');
    expect(aiAnalysisSummaryText(42)).toBeUndefined();
  });
});
