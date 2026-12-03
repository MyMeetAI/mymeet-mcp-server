/**
 * Zod schemas and TypeScript types for MyMeet API.
 */
import { z } from 'zod';

// ── Templates ────────────────────────────────────────────────────────────────

export const TEMPLATES = [
  'default-meeting',
  'sales-meeting',
  'sales-coaching',
  'hr-interview',
  'research-interview',
  'team-sync',
  'article',
  'lecture-notes',
  'one-to-one',
  'protocol',
  'medicine',
] as const;

export type Template = (typeof TEMPLATES)[number];

export const TemplateSchema = z.enum(TEMPLATES);

export const TEMPLATE_DESCRIPTIONS: Record<Template, string> = {
  'default-meeting': 'Standard meeting summary with key points and action items',
  'sales-meeting': 'Sales call analysis: objections, next steps, deal signals',
  'sales-coaching': 'Sales coaching feedback: technique assessment, improvement areas',
  'hr-interview': 'HR interview summary: candidate evaluation, key answers',
  'research-interview': 'Research interview: insights, patterns, methodology notes',
  'team-sync': 'Team sync: updates per person, blockers, decisions made',
  'article': 'SEO article/blog post generated from meeting content',
  'lecture-notes': 'Educational content: key concepts, examples, takeaways',
  'one-to-one': 'Manager 1:1: feedback, goals, action items',
  'protocol': 'Formal meeting protocol: agenda, decisions, responsible parties',
  'medicine': 'Medical consultation: anamnesis, symptoms, recommendations',
};

// ── Meeting platforms ────────────────────────────────────────────────────────

export const SOURCES = [
  'gmeet',
  'zoom',
  'yandextelemost',
  'sberjazz',
  'trueconf',
  'konturtalk',
  'msteams',
  'jitsi',
  'mtslink',
  'lark',
  'bitrix24',
] as const;

export type Source = (typeof SOURCES)[number];

export const SourceSchema = z.enum([...SOURCES, 'telemost', 'teams']);
export type SourceInput = z.infer<typeof SourceSchema>;

// ── Export formats ───────────────────────────────────────────────────────────

export const FORMATS = ['pdf', 'docx', 'md', 'json'] as const;

export type Format = (typeof FORMATS)[number];

export const FormatSchema = z.enum(FORMATS);

// ── Processing statuses ──────────────────────────────────────────────────────

export const STATUSES = ['new', 'queued', 'processing', 'processed', 'failed'] as const;

export type MeetingStatus = (typeof STATUSES)[number];

export const StatusSchema = z.enum(STATUSES);

/**
 * `new` and `processed` are equivalent: the report is ready in both. A meeting
 * starts as `new` and flips to `processed` on the first report fetch/open, so
 * both must be treated as ready. queued/processing (and the backend's
 * recording) mean not-ready; failed is a terminal error.
 */
export const READY_STATUSES = ['new', 'processed'] as const satisfies readonly MeetingStatus[];

export function isReadyStatus(status: string | null | undefined): boolean {
  return status != null && (READY_STATUSES as readonly string[]).includes(status);
}

// ── Meeting visibility scope ─────────────────────────────────────────────────

export const MEETING_SCOPES = ['mine', 'workspace'] as const;

export type MeetingScope = (typeof MEETING_SCOPES)[number];

export const MeetingScopeSchema = z.enum(MEETING_SCOPES);

// ── Tool input schemas ───────────────────────────────────────────────────────

export const ListMeetingsSchema = z.object({
  scope: MeetingScopeSchema.optional().describe(
    'Meeting visibility scope. Defaults to "mine" for the current user. Use "workspace" only when the user explicitly asks for all workspace meetings.',
  ),
  page: z.number().int().positive().optional().describe('Page number (default: 1)'),
  perPage: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Results per page (default: 20, max: 50)'),
});

export const SearchMeetingsSchema = z.object({
  scope: MeetingScopeSchema.optional().describe(
    'Meeting visibility scope. Defaults to "mine" for the current user. Use "workspace" only when the user explicitly asks for all workspace meetings.',
  ),
  query: z
    .string()
    .optional()
    .describe('Search by meeting title/name/entityName, authors, speakers, or participants'),
  dateFrom: z
    .string()
    .optional()
    .describe('Filter meetings on or after this date (ISO 8601, e.g. 2024-01-15)'),
  dateTo: z
    .string()
    .optional()
    .describe('Filter meetings on or before this date (ISO 8601). Date-only values include the full day.'),
  status: StatusSchema.optional().describe('Filter by processing status'),
  page: z.number().int().positive().optional().describe('Page number (default: 1)'),
  perPage: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Filtered results per page (default: 50, max: 50)'),
});

export const MeetingIdSchema = z.object({
  meetingId: z.string().describe('The unique meeting ID'),
});

export const DownloadMeetingSchema = z.object({
  meetingId: z.string().describe('The unique meeting ID'),
  format: FormatSchema.describe(
    'Export format: md and json return content directly; pdf and docx return a download URL',
  ),
});

export const RecordMeetingSchema = z.object({
  link: z
    .string()
    .url()
    .describe('URL of the online meeting to record'),
  title: z.string().min(1).describe('Meeting title'),
  dateTime: z
    .string()
    .describe('Local datetime for recording start (ISO 8601, e.g. 2024-03-15T14:00:00)'),
  template: TemplateSchema.describe('Template for AI analysis after recording'),
  source: SourceSchema.optional().describe(
    'Meeting platform. Auto-detected from the URL if omitted. The legacy names telemost and teams are accepted for yandextelemost and msteams.',
  ),
  password: z.string().optional().describe('Meeting password, if required'),
  cron: z
    .string()
    .optional()
    .describe('UTC cron expression for recurring recordings (e.g. "0 14 * * 1" for every Monday at 14:00 UTC)'),
  participants: z
    .array(z.string())
    .optional()
    .describe('Expected participant names'),
});

export const ImportMediaSchema = z.object({
  url: z.string().trim().url().max(4096)
    .regex(/^https:\/\//i, 'URL must use HTTPS')
    .describe('Public HTTPS link to one YouTube video, Yandex Disk file, or Google Drive file'),
  templateName: z.string().trim().min(1).max(200).optional().describe(
    'Analysis template name. Omit to use the default in the selected workspace',
  ),
  speakersNumber: z.number().int().min(0).max(50).optional().describe(
    'Expected number of speakers, or 0 to detect automatically (default)',
  ),
  requestId: z.string().uuid().optional().describe(
    'UUID for this import request. Reuse it with the same settings after a timeout. Omit to generate one',
  ),
});

export type ImportMediaInput = z.infer<typeof ImportMediaSchema>;

export const RenameMeetingSchema = z.object({
  meetingId: z.string().describe('The unique meeting ID'),
  name: z.string().min(1).describe('New meeting title'),
});

export const RegenerateTemplateSchema = z.object({
  meetingId: z.string().describe('The unique meeting ID'),
  template: TemplateSchema.describe('New template to re-analyze the meeting with'),
});

export const UpdateSummarySchema = z.object({
  meetingId: z.string().describe('The unique meeting ID'),
  templateId: z
    .string()
    .describe('ID of the template whose section to edit (from the meeting report)'),
  entityName: z.string().describe('Name of the summary section/entity to update'),
  newSummaryText: z.string().describe('New text for that section'),
});

export const DeleteMeetingSchema = z.object({
  meetingId: z
    .string()
    .describe('The unique meeting ID. WARNING: This permanently deletes the meeting.'),
});
