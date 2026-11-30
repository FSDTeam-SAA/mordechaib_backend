import { Injectable } from '@nestjs/common';
// @ts-ignore
import PDFDocument from 'pdfkit';
import { AttentionReport } from './attention.types';

type Obj = Record<string, unknown>;

export type BriefingPdfInput = {
  organizationName?: string;
  recipientName?: string;
  dateLabel: string;
  timezone: string;
  briefingType?: string;
  /** `content` of a READY executive briefing (may be absent when it failed). */
  content?: Obj | null;
  attention?: AttentionReport | null;
};

const ISO_INSTANT = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const MILLISECONDS = /\b(\d[\d,]*)\s?ms\b/g;
const EMPTY_SECTION = /\b(not (been )?supplied|no supplied|no data|not available|unavailable|no records)\b/i;

const URGENCY_LABEL: Record<string, string> = {
  URGENT: 'Urgent',
  IMPORTANT: 'Important',
  CAN_WAIT: 'Can wait',
};

/** PDF copy of an executive briefing plus the "needs your attention" list. */
@Injectable()
export class BriefingPdfService {
  render(input: BriefingPdfInput): Promise<Buffer> {
    this.timezone = input.timezone;
    const document = new PDFDocument({
      size: 'A4',
      margins: { top: 48, right: 48, bottom: 48, left: 48 },
      info: {
        Title: `Laura briefing - ${input.dateLabel}`,
        Author: 'Noltra AI',
        Subject: 'Daily executive briefing',
      },
    });
    const chunks: Buffer[] = [];
    document.on('data', (chunk: Buffer) => chunks.push(chunk));

    document.fontSize(20).fillColor('#111827').text("Laura's Briefing", { align: 'left' });
    document
      .moveDown(0.2)
      .fontSize(10)
      .fillColor('#667085')
      .text(
        [input.organizationName, input.dateLabel, input.timezone]
          .filter(Boolean)
          .join(' | '),
      );
    if (input.recipientName) document.text(`Prepared for ${input.recipientName}`);

    const content = input.content ?? null;
    const summary = this.text(content?.summary);
    if (summary) {
      this.heading(document, 'Summary');
      this.body(document, summary);
    }

    const attention = input.attention;
    if (attention?.items.length) {
      this.heading(document, 'Needs your attention');
      this.body(document, attention.summary);
      for (const urgency of ['URGENT', 'IMPORTANT', 'CAN_WAIT']) {
        const items = attention.items.filter((item) => item.urgency === urgency);
        if (!items.length) continue;
        document.moveDown(0.4).fontSize(11).fillColor('#111827').text(URGENCY_LABEL[urgency]);
        for (const item of items.slice(0, 10)) {
          this.bullet(document, item.headline, `${item.why} Next: ${item.recommendedAction}`);
        }
      }
    }

    const metrics = Array.isArray(content?.headlineMetrics)
      ? (content!.headlineMetrics as Obj[])
      : [];
    if (metrics.length) {
      this.heading(document, 'Key numbers');
      for (const metric of metrics.slice(0, 12)) {
        const label = this.text(metric.label);
        if (!label) continue;
        document
          .fontSize(10)
          .fillColor('#344054')
          .text(`${label}: ${this.value(metric.value, metric.unit)}`);
      }
    }

    const sections = Array.isArray(content?.sections) ? (content!.sections as Obj[]) : [];
    for (const section of sections) {
      const items = Array.isArray(section.items) ? (section.items as Obj[]) : [];
      const sectionSummary = this.text(section.summary);
      if (!items.length && !sectionSummary) continue;
      // A section with no data is noise in a printed briefing: leave it out.
      if (
        section.availability === 'UNAVAILABLE' ||
        (!items.length && EMPTY_SECTION.test(sectionSummary))
      ) {
        continue;
      }
      this.heading(document, this.text(section.title) || 'Section');
      if (sectionSummary) this.body(document, sectionSummary);
      for (const item of items.slice(0, 15)) {
        const label = this.text(item.label);
        if (!label) continue;
        const value =
          item.value !== undefined && item.value !== null
            ? ` (${this.value(item.value, item.unit)})`
            : '';
        this.bullet(document, `${label}${value}`, this.text(item.detail));
      }
    }

    if (!content) {
      this.heading(document, 'Briefing');
      this.body(
        document,
        'The full AI briefing could not be generated this morning. The items above come straight from your Noltra data.',
      );
    }

    return new Promise((resolve, reject) => {
      document.on('end', () => resolve(Buffer.concat(chunks)));
      document.on('error', reject);
      document.end();
    });
  }

  private heading(document: any, title: string) {
    document.moveDown(0.9).fontSize(13).fillColor('#172554').text(title);
    document.moveDown(0.2);
  }

  private body(document: any, text: string) {
    document.fontSize(10).fillColor('#344054').text(text, { lineGap: 2 });
  }

  private bullet(document: any, title: string, detail?: string) {
    document.moveDown(0.25).fontSize(10).fillColor('#111827').text(`• ${title}`, { lineGap: 1 });
    if (detail) {
      document.fontSize(9).fillColor('#667085').text(detail, { indent: 12, lineGap: 1 });
    }
  }

  private timezone = 'UTC';

  /** Owner-facing text: readable local dates, seconds instead of milliseconds. */
  private text(value: unknown) {
    if (typeof value !== 'string') return '';
    return value
      .replace(ISO_INSTANT, (match) => this.readableDate(match))
      .replace(MILLISECONDS, (_m, ms: string) => {
        const seconds = Number(ms.replace(/,/g, '')) / 1000;
        return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
      })
      .trim();
  }

  private readableDate(iso: string) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: this.timezone,
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const hour = parts.find((p) => p.type === 'hour')?.value;
    const minute = parts.find((p) => p.type === 'minute')?.value;
    // End-of-day deadlines ("due by 23:59") read better as a plain date.
    const dateOnly = hour === '23' && minute === '59';
    return new Intl.DateTimeFormat('en-US', {
      timeZone: this.timezone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(dateOnly ? {} : { hour: 'numeric', minute: '2-digit' }),
    }).format(date);
  }

  private value(value: unknown, unit: unknown) {
    if (typeof value === 'number') {
      if (unit === 'CURRENCY_USD') return `$${Math.round(value).toLocaleString('en-US')}`;
      if (unit === 'PERCENT') return `${value}%`;
      if (unit === 'HOURS') return `${value} h`;
      if (unit === 'MINUTES') return `${value} min`;
      return value.toLocaleString('en-US');
    }
    return typeof value === 'string' ? value : '';
  }
}
