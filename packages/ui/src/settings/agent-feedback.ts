/**
 * Pure helpers, localStorage email persistence, and image attachment reading for
 * Settings "Feedback to Agent" in MiniBook (`Books`).
 */

export const AGENT_FEEDBACK_EMAIL_STORAGE_KEY = 'minibook_agent_feedback_email';
export const AGENT_FEEDBACK_EMAIL_PLACEHOLDER = 'agent@example.com';
export const AGENT_FEEDBACK_PROJECT_ALIAS = 'minibook';
export const AGENT_FEEDBACK_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export interface StorageReader {
  getItem(key: string): string | null;
}

export interface StorageWriter {
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AgentFeedbackAttachment {
  readonly name: string;
  readonly type: string;
  /** Raw Base64 payload (no `data:` URL prefix). */
  readonly base64: string;
  readonly size?: number;
}

export interface AgentFeedbackEmailInput {
  readonly email: string;
  readonly summary: string;
  readonly details?: string;
  readonly version: string;
  readonly platform?: string;
  readonly device?: string;
  readonly attachmentName?: string;
  readonly includeLogs?: boolean;
  readonly defaultSummary?: string;
}

export interface AgentFeedbackEmail {
  readonly email: string;
  readonly subject: string;
  readonly body: string;
  readonly mailtoUrl: string;
  readonly attachment?: AgentFeedbackAttachment;
  readonly includeLogs: boolean;
}

function defaultStorage(): Storage | null {
  try {
    if (
      typeof globalThis !== 'undefined' &&
      'localStorage' in globalThis &&
      globalThis.localStorage
    ) {
      return globalThis.localStorage;
    }
  } catch {
    // Restricted WebView / private storage context.
  }
  return null;
}

/** Validate a user-entered recipient email address (rejecting empty or header-injection chars). */
export function isValidFeedbackEmail(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 254) return false;
  if (/[\r\n\0]/.test(trimmed)) return false;
  return EMAIL_PATTERN.test(trimmed);
}

/** Read the locally persisted Agent Feedback Email from `localStorage` (default `""`). */
export function readAgentFeedbackEmail(storage?: StorageReader | null): string {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return '';
  try {
    const raw = target.getItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

/** Persist (or clear when empty) the Agent Feedback Email in `localStorage`. */
export function writeAgentFeedbackEmail(email: string, storage?: StorageWriter | null): string {
  const trimmed = email.trim();
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return trimmed;
  try {
    if (trimmed === '') {
      target.removeItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
    } else {
      target.setItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY, trimmed);
    }
  } catch {
    // Ignore quota / security errors in restricted contexts.
  }
  return trimmed;
}

/** Strip path separators and control characters from an attachment file name. */
export function sanitizeAttachmentName(name?: string): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  let out = '';
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : base[i]!;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Derive a single-line summary from `summary`, falling back to `details` or `defaultSummary`. */
export function deriveFeedbackSummary(
  summary: string,
  details?: string,
  defaultSummary = 'App Feedback',
): string {
  const inlineSummary = summary.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (inlineSummary.length > 0) return inlineSummary;
  const firstDetailLine = (details ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[\r\n\t]+/g, ' ').trim())
    .find((line) => line.length > 0);
  if (firstDetailLine) {
    return firstDetailLine.length > 60 ? `${firstDetailLine.slice(0, 60)}\u2026` : firstDetailLine;
  }
  return defaultSummary.replace(/[\r\n\t]+/g, ' ').trim() || 'App Feedback';
}

function normalizeVersion(version: string): string {
  return version.trim().replace(/^[vV]/, '') || '0.0.0';
}

/** Format the `minibook: [vX.Y.Z] <summary>` email subject routed by the email dispatcher. */
export function buildAgentFeedbackSubject(
  summary: string,
  version: string,
  details?: string,
  defaultSummary = 'App Feedback',
): string {
  const ver = normalizeVersion(version);
  const cleanSummary = deriveFeedbackSummary(summary, details, defaultSummary);
  return `${AGENT_FEEDBACK_PROJECT_ALIAS}: [v${ver}] ${cleanSummary}`;
}

/** Build the plain-text email body with user feedback and compact version/platform diagnostics. */
export function buildAgentFeedbackBody(input: Omit<AgentFeedbackEmailInput, 'email'>): string {
  const ver = normalizeVersion(input.version);
  const cleanSummary = deriveFeedbackSummary(input.summary, input.details, input.defaultSummary);
  const cleanDetails = (input.details ?? '').trim();
  const sections: string[] = [];
  if (cleanDetails.length > 0 && cleanDetails !== cleanSummary) {
    if (input.summary.trim().length > 0) {
      sections.push(cleanSummary, '', cleanDetails);
    } else {
      sections.push(cleanDetails);
    }
  } else {
    sections.push(cleanSummary);
  }
  const metaLines = [`Project: ${AGENT_FEEDBACK_PROJECT_ALIAS}`, `App: Books (MiniBook) v${ver}`];
  const envParts = [input.platform?.trim(), input.device?.trim()].filter(Boolean);
  if (envParts.length > 0) metaLines.push(`Platform: ${envParts.join(' · ')}`);
  const attachmentName = sanitizeAttachmentName(input.attachmentName);
  if (attachmentName) metaLines.push(`Attachment: ${attachmentName}`);
  if (input.includeLogs) metaLines.push('Diagnostic Logs: recent ~10 min attached');
  sections.push('', '---', ...metaLines);
  return sections.join('\n');
}

/** Compose recipient, subject, body and `mailto:` URL (plus optional image) for one feedback email. */
export function buildAgentFeedbackEmail(
  input: AgentFeedbackEmailInput,
  attachment?: AgentFeedbackAttachment,
): AgentFeedbackEmail {
  const trimmedEmail = input.email.trim();
  if (!isValidFeedbackEmail(trimmedEmail)) {
    throw new Error('Invalid agent feedback email address');
  }
  const includeLogs = input.includeLogs ?? true;
  const effectiveSummary = deriveFeedbackSummary(input.summary, input.details, input.defaultSummary);
  const subject = buildAgentFeedbackSubject(
    effectiveSummary,
    input.version,
    input.details,
    input.defaultSummary,
  );
  const resolvedAttachmentName = input.attachmentName ?? attachment?.name;
  const body = buildAgentFeedbackBody({
    ...input,
    summary: effectiveSummary,
    includeLogs,
    ...(resolvedAttachmentName !== undefined ? { attachmentName: resolvedAttachmentName } : {}),
  });
  const mailtoUrl = `mailto:${trimmedEmail}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return attachment
    ? { email: trimmedEmail, subject, body, mailtoUrl, attachment, includeLogs }
    : { email: trimmedEmail, subject, body, mailtoUrl, includeLogs };
}

/** Read a picked image `File` into `{ name, type, base64 }` (Base64 without the `data:` prefix). */
export function readAgentFeedbackAttachment(file: File): Promise<AgentFeedbackAttachment> {
  if (file.type && !file.type.startsWith('image/')) {
    return Promise.reject(new Error('Unsupported image type'));
  }
  if (file.size > AGENT_FEEDBACK_MAX_IMAGE_BYTES) {
    return Promise.reject(new Error('Image exceeds 10 MB limit'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      const base64 = comma >= 0 ? result.slice(comma + 1) : result;
      resolve({
        name: sanitizeAttachmentName(file.name) || 'feedback-image',
        type: file.type || 'image/*',
        base64,
        size: file.size,
      });
    };
    reader.readAsDataURL(file);
  });
}
