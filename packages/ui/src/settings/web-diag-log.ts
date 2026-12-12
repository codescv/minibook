/**
 * Zero-disk-I/O in-memory Web diagnostic ring buffer for MiniBook.
 *
 * Captures `console.warn`, `console.error`, `window` `'error'`, `'unhandledrejection'`,
 * `'securitypolicyviolation'`, `boot-diag.js` arrays (`__minibookBootErrors` /
 * `__minibookCSPViolations`), and explicit `recordWebDiag(tag, message)` breadcrumbs.
 */

export const WEB_DIAG_MAX_ENTRIES = 500;
export const WEB_DIAG_MAX_BYTES = 64 * 1024;
export const WEB_DIAG_DEFAULT_WINDOW_MS = 600_000;
export const WEB_DIAG_DEFAULT_EXPORT_MAX_BYTES = 48 * 1024;
export const WEB_DIAG_MAX_MESSAGE_CHARS = 1000;

const REDACTED = '<redacted>';
const ELLIPSIS = '\u2026';
const TOKEN_PREFIX_CHARS = 4;

const SECRET_KEY =
  '(?:[A-Za-z0-9]+[_-])*(?:pass|password|passwd|pwd|passphrase|psk|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|device[_-]?token|auth[_-]?token|api[_-]?key|apikey|x[_-]api[_-]key|x[_-]goog[_-]api[_-]key|pin)';
const UNQUOTED_VALUE = '(?:[^\\s&;,"\'()}\\]\\\\]+|\\\\(?!n))+';
const DQ_INNER = '[^"\\\\]*(?:\\\\.[^"\\\\]*)*';
const SQ_INNER = "[^'\\\\]*(?:\\\\.[^'\\\\]*)*";
const ESC_BOUNDARY = '(?:(?<=\\\\n)|\\b)';
const ESC_KEY_LEAD = '(?:(?<=\\\\n)|(?<![A-Za-z0-9_-]))';

const WIFI_PASSWORD_RE = /(WIFI:(?:[A-Za-z]{1,8}:[^;\\]*(?:\\.[^;\\]*)*;)*?P:)[^;\\]*(?:\\.[^;\\]*)*/gi;
const URL_CREDENTIAL_RE = new RegExp(
  `${ESC_BOUNDARY}(https?|ftps?|webdavs?|wss?)://([^/\\s:@]+):([^/\\s@]+)@`,
  'gi',
);
const AUTH_HEADER_RE = new RegExp(
  `${ESC_KEY_LEAD}(Authorization\\s*:\\s*(?:Bearer|Basic)\\s+)(?!<redacted>)${UNQUOTED_VALUE}`,
  'gi',
);
const AUTH_SCHEME_RE = new RegExp(
  `${ESC_BOUNDARY}(Bearer|Basic)\\s+(?!<redacted>)[A-Za-z0-9._~+/=-]{8,}`,
  'gi',
);
const JSON_SECRET_DQ_RE = new RegExp(`("${SECRET_KEY}"\\s*:\\s*)"${DQ_INNER}"`, 'gi');
const JSON_SECRET_SQ_RE = new RegExp(`('${SECRET_KEY}'\\s*:\\s*)'${SQ_INNER}'`, 'gi');
const KV_SECRET_RE = new RegExp(
  `${ESC_KEY_LEAD}(${SECRET_KEY})(\\s*[=:]\\s*)(?:"(${DQ_INNER})"|'(${SQ_INNER})'|(?!<redacted>)(${UNQUOTED_VALUE}))`,
  'gi',
);
const QUERY_SECRET_RE = new RegExp(
  `([?&])(key|api_key|apikey|access_token|refresh_token|id_token|client_secret|password|passwd|pwd|secret|code)=(?!<redacted>)(?:[^\\s&#,"'()}\\]\\\\]+|\\\\(?!n))+`,
  'gi',
);
const GOOGLE_API_KEY_RE = new RegExp(`${ESC_BOUNDARY}AIza[0-9A-Za-z_-]{20,}(?![0-9A-Za-z_-])`, 'g');
const JSON_TOKEN_DQ_RE = new RegExp(`("(?:tok|token)"\\s*:\\s*)"(${DQ_INNER})"`, 'gi');
const JSON_TOKEN_SQ_RE = new RegExp(`('(?:tok|token)'\\s*:\\s*)'(${SQ_INNER})'`, 'gi');
const KV_TOKEN_RE = new RegExp(
  `${ESC_KEY_LEAD}(tok|token)(?:(\\s*=\\s*)(?:"(${DQ_INNER})"|'(${SQ_INNER})'|(${UNQUOTED_VALUE}))|(\\s*:\\s*)(?:"(${DQ_INNER})"|'(${SQ_INNER})'))`,
  'gi',
);

const encoder = new TextEncoder();

interface WebDiagEntry {
  readonly epochMs: number;
  readonly line: string;
  readonly bytes: number;
}

declare global {
  interface Window {
    __minibookBootErrors?: string[];
    __minibookCSPViolations?: string[];
  }
  // eslint-disable-next-line no-var
  var __minibookRecordDiag: ((tag: string, message: string) => void) | undefined;
}

export function tokenPrefix(token: string): string {
  if (!token) return '';
  if (token === REDACTED) return token;
  if (token.endsWith(ELLIPSIS) && token.length <= TOKEN_PREFIX_CHARS + ELLIPSIS.length) {
    return token;
  }
  if (token.length <= TOKEN_PREFIX_CHARS) return ELLIPSIS;
  return `${token.slice(0, TOKEN_PREFIX_CHARS)}${ELLIPSIS}`;
}

/** Idempotent secret redactor shared with Android & iOS diagnostic logs. */
export function redactWebLog(input: string): string {
  if (!input) return input;
  let s = input;
  s = s.replace(WIFI_PASSWORD_RE, `$1${REDACTED}`);
  s = s.replace(URL_CREDENTIAL_RE, `$1://$2:${REDACTED}@`);
  s = s.replace(AUTH_HEADER_RE, `$1${REDACTED}`);
  s = s.replace(AUTH_SCHEME_RE, `$1 ${REDACTED}`);
  s = s.replace(JSON_SECRET_DQ_RE, `$1"${REDACTED}"`);
  s = s.replace(JSON_SECRET_SQ_RE, `$1'${REDACTED}'`);
  s = s.replace(
    KV_SECRET_RE,
    (
      _m,
      key: string,
      sep: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
    ) => {
      if (dqVal !== undefined) return `${key}${sep}"${REDACTED}"`;
      if (sqVal !== undefined) return `${key}${sep}'${REDACTED}'`;
      return `${key}${sep}${REDACTED}`;
    },
  );
  s = s.replace(QUERY_SECRET_RE, `$1$2=${REDACTED}`);
  s = s.replace(GOOGLE_API_KEY_RE, REDACTED);
  s = s.replace(JSON_TOKEN_DQ_RE, (_m, prefix: string, tok: string) => `${prefix}"${tokenPrefix(tok)}"`);
  s = s.replace(JSON_TOKEN_SQ_RE, (_m, prefix: string, tok: string) => `${prefix}'${tokenPrefix(tok)}'`);
  s = s.replace(
    KV_TOKEN_RE,
    (
      _m,
      key: string,
      eqSep: string | undefined,
      eqDq: string | undefined,
      eqSq: string | undefined,
      eqUnq: string | undefined,
      colSep: string | undefined,
      colDq: string | undefined,
      colSq: string | undefined,
    ) => {
      if (eqSep !== undefined) {
        if (eqDq !== undefined) return `${key}${eqSep}"${tokenPrefix(eqDq)}"`;
        if (eqSq !== undefined) return `${key}${eqSep}'${tokenPrefix(eqSq)}'`;
        return `${key}${eqSep}${tokenPrefix(eqUnq ?? '')}`;
      }
      if (colDq !== undefined) return `${key}${colSep ?? ':'}"${tokenPrefix(colDq)}"`;
      return `${key}${colSep ?? ':'}'${tokenPrefix(colSq ?? '')}'`;
    },
  );
  return s;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

/** Formats local time as `YYYY-MM-DDTHH:mm:ss.SSS±HH:MM` (explicit numeric offset, never `Z`). */
export function formatLocalIsoTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const year = d.getFullYear();
  const month = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hour = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  const sec = pad2(d.getSeconds());
  const ms = pad3(d.getMilliseconds());
  const offsetMinutes = -d.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOff = Math.abs(offsetMinutes);
  const offH = pad2(Math.floor(absOff / 60));
  const offM = pad2(absOff % 60);
  return `${year}-${month}-${day}T${hour}:${min}:${sec}.${ms}${sign}${offH}:${offM}`;
}

function sanitizeTag(raw: string): string {
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  return clean || 'JS';
}

function truncateSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}${ELLIPSIS}`;
}

function stringifyArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) {
    const base = `${arg.name || 'Error'}: ${arg.message || ''}`.trim();
    if (arg.stack) {
      const firstFrame = arg.stack
        .split(/\r?\n/)
        .slice(0, 3)
        .map((l) => l.trim())
        .join(' | ');
      return firstFrame.includes(base) ? firstFrame : `${base} | ${firstFrame}`;
    }
    return base;
  }
  if (arg === null || arg === undefined || typeof arg !== 'object') {
    return String(arg);
  }
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(arg, (_key, value: unknown) => {
      if (value && typeof value === 'object') {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
      }
      return value;
    });
  } catch {
    return Object.prototype.toString.call(arg);
  }
}

const ring: WebDiagEntry[] = [];
let totalBytes = 0;
let installed = false;
let ingestedBootCount = 0;
let ingestedCspCount = 0;

let origWarn: typeof console.warn | null = null;
let origError: typeof console.error | null = null;
let onWindowError: ((event: Event) => void) | null = null;
let onUnhandledRejection: ((event: PromiseRejectionEvent) => void) | null = null;
let onCspViolation: ((event: Event) => void) | null = null;

function pushEntry(tag: string, rawMessage: string, epochMs: number): void {
  const redacted = redactWebLog(rawMessage);
  const singleLine = redacted.replace(/\r\n|\r|\n/g, '\\n');
  const capped = truncateSurrogateSafe(singleLine, WEB_DIAG_MAX_MESSAGE_CHARS);
  const line = `${formatLocalIsoTimestamp(epochMs)} [${sanitizeTag(tag)}] ${capped}`;
  const bytes = encoder.encode(line).byteLength + 1;

  ring.push({ epochMs, line, bytes });
  totalBytes += bytes;

  while (ring.length > WEB_DIAG_MAX_ENTRIES || (ring.length > 1 && totalBytes > WEB_DIAG_MAX_BYTES)) {
    const evicted = ring.shift();
    if (evicted) totalBytes -= evicted.bytes;
  }
}

/** Pull any boot/CSP entries captured early by `boot-diag.js` into the ring buffer once. */
export function ingestBootDiagArrays(nowMs = Date.now()): void {
  if (typeof window === 'undefined') return;
  const bootErrors = window.__minibookBootErrors;
  if (Array.isArray(bootErrors)) {
    while (ingestedBootCount < bootErrors.length) {
      const item = bootErrors[ingestedBootCount++];
      if (typeof item === 'string' && item.trim()) {
        pushEntry('BOOT', item, nowMs);
      }
    }
  }
  const cspViolations = window.__minibookCSPViolations;
  if (Array.isArray(cspViolations)) {
    while (ingestedCspCount < cspViolations.length) {
      const item = cspViolations[ingestedCspCount++];
      if (typeof item === 'string' && item.trim()) {
        pushEntry('CSP', item, nowMs);
      }
    }
  }
}

export function recordWebDiag(tag: string, message: string, nowMs = Date.now()): void {
  pushEntry(tag, message, nowMs);
}

export function installWebDiagLog(): void {
  ingestBootDiagArrays();
  if (typeof globalThis !== 'undefined') {
    globalThis.__minibookRecordDiag = (tag: string, message: string) => {
      recordWebDiag(tag, message);
    };
  }
  if (installed) return;
  installed = true;

  origWarn = console.warn;
  origError = console.error;

  console.warn = (...args: unknown[]) => {
    try {
      pushEntry('JS_WARN', args.map(stringifyArg).join(' '), Date.now());
    } catch {
      // never disrupt caller
    }
    return origWarn?.apply(console, args);
  };

  console.error = (...args: unknown[]) => {
    try {
      pushEntry('JS_ERR', args.map(stringifyArg).join(' '), Date.now());
    } catch {
      // never disrupt caller
    }
    return origError?.apply(console, args);
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    onWindowError = (event: Event) => {
      const errEvent = event as ErrorEvent;
      if (errEvent.error) {
        pushEntry('JS_UNCAUGHT', stringifyArg(errEvent.error), Date.now());
      } else if (errEvent.message) {
        const loc = errEvent.filename ? ` (${errEvent.filename}:${errEvent.lineno ?? 0})` : '';
        pushEntry('JS_UNCAUGHT', `${errEvent.message}${loc}`, Date.now());
      }
    };
    onUnhandledRejection = (event: PromiseRejectionEvent) => {
      pushEntry('JS_REJ', stringifyArg(event.reason), Date.now());
    };
    onCspViolation = (event: Event) => {
      if (
        Array.isArray(window.__minibookCSPViolations) &&
        window.__minibookCSPViolations.length > ingestedCspCount
      ) {
        ingestBootDiagArrays(Date.now());
        return;
      }
      const csp = event as SecurityPolicyViolationEvent;
      const detail = `${csp.violatedDirective || 'csp'}:${csp.blockedURI || ''}`;
      pushEntry('CSP', detail, Date.now());
    };
    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    window.addEventListener('securitypolicyviolation', onCspViolation);
  }
}

function truncateNewestLinesUtf8(lines: readonly string[], maxBytes: number): string {
  if (lines.length === 0 || maxBytes <= 0) return '';
  const full = lines.join('\n');
  const fullBytes = encoder.encode(full).byteLength;
  if (fullBytes <= maxBytes) return full;

  const kept: string[] = [];
  let keptBytes = 0;
  // Reserve space for the `# … truncated <N> earlier bytes …\n` marker.
  const markerReserve = 64;
  const budget = Math.max(0, maxBytes - markerReserve);

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const lineBytes = encoder.encode(line).byteLength + (kept.length > 0 ? 1 : 0);
    if (keptBytes + lineBytes > budget) {
      break;
    }
    kept.push(line);
    keptBytes += lineBytes;
  }
  kept.reverse();

  const droppedBytes = Math.max(1, fullBytes - keptBytes);
  const marker = `# \u2026 truncated ${droppedBytes} earlier bytes \u2026\n`;
  if (kept.length === 0) {
    const markerBytes = encoder.encode(marker).byteLength;
    return markerBytes <= maxBytes ? marker.trimEnd() : '';
  }
  return `${marker}${kept.join('\n')}`;
}

export function exportRecentWebLogs(
  windowMs = WEB_DIAG_DEFAULT_WINDOW_MS,
  maxBytes = WEB_DIAG_DEFAULT_EXPORT_MAX_BYTES,
  nowMs = Date.now(),
): string {
  ingestBootDiagArrays(nowMs);
  const cutoff = nowMs - windowMs;
  const recent: string[] = [];
  for (const entry of ring) {
    if (entry.epochMs >= cutoff) {
      recent.push(entry.line);
    }
  }
  return truncateNewestLinesUtf8(recent, maxBytes);
}

export function getWebDiagStats(): { readonly entries: number; readonly bytes: number } {
  return { entries: ring.length, bytes: totalBytes };
}

export function resetWebDiagLogForTests(): void {
  ring.length = 0;
  totalBytes = 0;
  ingestedBootCount = 0;
  ingestedCspCount = 0;
}

export function uninstallWebDiagLogForTests(): void {
  if (installed) {
    if (origWarn) console.warn = origWarn;
    if (origError) console.error = origError;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      if (onWindowError) window.removeEventListener('error', onWindowError);
      if (onUnhandledRejection) window.removeEventListener('unhandledrejection', onUnhandledRejection);
      if (onCspViolation) window.removeEventListener('securitypolicyviolation', onCspViolation);
    }
    origWarn = null;
    origError = null;
    onWindowError = null;
    onUnhandledRejection = null;
    onCspViolation = null;
    installed = false;
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.__minibookRecordDiag = undefined;
  }
  resetWebDiagLogForTests();
}
