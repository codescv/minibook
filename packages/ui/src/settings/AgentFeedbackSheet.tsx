import { useEffect, useRef, useState, type ChangeEvent, type ReactElement } from 'react';
import { useRouteStore } from '../app/routes';
import { Sheet } from '../components/Sheet';
import { Toggle } from '../components/Toggle';
import { useHostContext } from '../host/HostContext';
import { useT } from '../i18n';
import {
  AGENT_FEEDBACK_EMAIL_PLACEHOLDER,
  AGENT_FEEDBACK_MAX_IMAGE_BYTES,
  buildAgentFeedbackEmail,
  buildAgentFeedbackSubject,
  deriveFeedbackSummary,
  isValidFeedbackEmail,
  readAgentFeedbackAttachment,
  readAgentFeedbackEmail,
  writeAgentFeedbackEmail,
  type AgentFeedbackAttachment,
} from './agent-feedback';
import { exportRecentWebLogs, recordWebDiag } from './web-diag-log';

export interface AgentFeedbackSheetProps {
  readonly open: boolean;
  readonly appVersion: string;
  readonly onClose: (coveredHalfScreen: boolean) => void;
  readonly onEmailChanged?: (email: string) => void;
}

function isUnimplementedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === 'UNIMPLEMENTED' ||
    (typeof message === 'string' && /not implemented|unimplemented/i.test(message))
  );
}

function formatDeviceHint(device: {
  readonly vendor: string | null;
  readonly model: string | null;
  readonly eink: boolean;
}): string | undefined {
  const parts = [device.vendor, device.model, device.eink ? 'E-Ink' : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

export function AgentFeedbackSheet({
  open,
  appVersion,
  onClose,
  onEmailChanged,
}: AgentFeedbackSheetProps): ReactElement {
  const t = useT();
  const { host, isEink } = useHostContext();
  const [email, setEmail] = useState<string>(() => readAgentFeedbackEmail());
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [attachment, setAttachment] = useState<AgentFeedbackAttachment | undefined>(undefined);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [readingImage, setReadingImage] = useState(false);
  const [sending, setSending] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const summaryInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const sendingRef = useRef(false);
  const readingImageRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const saved = readAgentFeedbackEmail();
    setEmail(saved);
    setEmailError(null);
    setSummaryError(null);
    setInlineNotice(null);
    const timer = setTimeout(() => {
      const target = isValidFeedbackEmail(saved) ? summaryInputRef.current : emailInputRef.current;
      target?.focus({ preventScroll: true });
    }, 40);
    return () => clearTimeout(timer);
  }, [open]);

  const handleSaveEmail = (): void => {
    const trimmed = email.trim();
    if (trimmed === '') {
      writeAgentFeedbackEmail('');
      setEmail('');
      setEmailError(null);
      onEmailChanged?.('');
      setInlineNotice(t('feedbackEmailCleared'));
      useRouteStore.getState().showNotice(t('feedbackEmailCleared'));
      return;
    }
    if (!isValidFeedbackEmail(trimmed)) {
      setEmailError(t('feedbackEmailInvalid'));
      emailInputRef.current?.focus();
      return;
    }
    const persisted = writeAgentFeedbackEmail(trimmed);
    setEmail(persisted);
    setEmailError(null);
    onEmailChanged?.(persisted);
    setInlineNotice(t('feedbackEmailSaved'));
    useRouteStore.getState().showNotice(t('feedbackEmailSaved'));
  };

  const handleImageChange = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file || readingImageRef.current || sendingRef.current) return;
    if (file.type && !file.type.startsWith('image/')) {
      setInlineNotice(t('feedbackImageInvalid'));
      return;
    }
    if (file.size > AGENT_FEEDBACK_MAX_IMAGE_BYTES) {
      setInlineNotice(t('feedbackImageTooLarge'));
      return;
    }
    readingImageRef.current = true;
    setReadingImage(true);
    try {
      const picked = await readAgentFeedbackAttachment(file);
      if (!mountedRef.current) return;
      setAttachment(picked);
      setSummaryError(null);
      setInlineNotice(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordWebDiag('FEEDBACK', `image read failed: ${msg}`);
      if (mountedRef.current) {
        setInlineNotice(msg);
      }
    } finally {
      readingImageRef.current = false;
      if (mountedRef.current) {
        setReadingImage(false);
      }
    }
  };

  const handleSend = async (): Promise<void> => {
    if (!open || sendingRef.current || readingImageRef.current) return;
    const trimmedEmail = email.trim();
    if (!isValidFeedbackEmail(trimmedEmail)) {
      setEmailError(t('feedbackEmailInvalid'));
      emailInputRef.current?.focus();
      return;
    }
    if (summary.trim().length === 0 && details.trim().length === 0 && !attachment) {
      setSummaryError(t('feedbackSummaryRequired'));
      summaryInputRef.current?.focus();
      return;
    }

    sendingRef.current = true;
    setSending(true);
    try {
      const persisted = writeAgentFeedbackEmail(trimmedEmail);
      setEmail(persisted);
      setEmailError(null);
      setSummaryError(null);
      setInlineNotice(null);
      onEmailChanged?.(persisted);

      const isNativeMobile = host.info.platform === 'android' || host.info.platform === 'ios';
      const shouldInvokeNative =
        isNativeMobile &&
        typeof host.device.sendFeedbackEmail === 'function' &&
        (Boolean(attachment) || includeLogs);

      const deviceHint = formatDeviceHint(host.info.device);
      const feedback = buildAgentFeedbackEmail(
        {
          email: persisted,
          summary,
          details,
          version: appVersion,
          platform: host.info.platform,
          ...(deviceHint ? { device: deviceHint } : {}),
          includeLogs: shouldInvokeNative && includeLogs,
          defaultSummary: t('feedbackDefaultSummary'),
        },
        attachment,
      );

      let launched = false;
      let noticeText = t('feedbackLaunched');

      if (shouldInvokeNative) {
        try {
          const webLogText = includeLogs ? exportRecentWebLogs() : undefined;
          const res = await host.device.sendFeedbackEmail!({
            email: feedback.email,
            subject: feedback.subject,
            body: feedback.body,
            ...(attachment
              ? {
                  attachment: {
                    fileName: attachment.name,
                    mimeType: attachment.type,
                    base64: attachment.base64,
                  },
                }
              : {}),
            includeLogs,
            ...(webLogText ? { webLogText } : {}),
          });
          if (res && res.ok === false) {
            return;
          }
          launched = true;
          if (res?.mode === 'share' && res?.copiedRecipient) {
            noticeText = t('feedbackGmailShareCopied');
          } else if (res?.attachmentDropped) {
            noticeText = t('feedbackWebAttachmentNote');
          } else {
            noticeText = t('feedbackLaunched');
          }
        } catch (err) {
          if (!isUnimplementedError(err)) {
            throw err;
          }
          recordWebDiag('FEEDBACK', 'native sendFeedbackEmail unimplemented; falling back to mailto');
        }
      }

      if (!launched) {
        await host.files.openExternal(feedback.mailtoUrl);
        noticeText = attachment ? t('feedbackWebAttachmentNote') : t('feedbackLaunched');
      }

      useRouteStore.getState().showNotice(noticeText);
      if (mountedRef.current) {
        setSummary('');
        setDetails('');
        setAttachment(undefined);
      }
      onClose(true);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      recordWebDiag('FEEDBACK', `send failed: ${raw}`);
      const friendly = /no email app|no installed app|no application/i.test(raw)
        ? t('feedbackNoMailApp')
        : raw;
      if (mountedRef.current) {
        setInlineNotice(friendly);
      }
      useRouteStore.getState().showNotice(friendly);
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  const defaultSummary = t('feedbackDefaultSummary');
  const previewSummary = deriveFeedbackSummary(summary, details, defaultSummary);
  const previewSubject = buildAgentFeedbackSubject(
    previewSummary,
    appVersion,
    details,
    defaultSummary,
  );

  return (
    <Sheet
      open={open}
      label={t('feedbackDialogTitle')}
      onClose={onClose}
      popoverOnDesktop={false}
      className="mb-feedback-sheet"
    >
      <div className="mb-feedback-form" data-testid="agent-feedback-dialog">
        <div className="mb-feedback-header">
          <h2 className="mb-feedback-title">{t('feedbackDialogTitle')}</h2>
        </div>

        <div className="mb-feedback-field">
          <label className="mb-feedback-label" htmlFor="mb-fb-email">
            {t('feedbackEmailLabel')}
          </label>
          <input
            id="mb-fb-email"
            ref={emailInputRef}
            type="email"
            autoComplete="email"
            className="mb-input"
            placeholder={AGENT_FEEDBACK_EMAIL_PLACEHOLDER}
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (emailError) setEmailError(null);
            }}
            data-testid="agent-feedback-email-input"
          />
          {emailError ? (
            <p className="mb-feedback-error" role="alert" data-testid="agent-feedback-email-error">
              {emailError}
            </p>
          ) : (
            <p className="mb-feedback-help">{t('feedbackEmailHelp')}</p>
          )}
        </div>

        <div className="mb-feedback-field">
          <label className="mb-feedback-label" htmlFor="mb-fb-summary">
            {t('feedbackSummaryLabel')}
          </label>
          <input
            id="mb-fb-summary"
            ref={summaryInputRef}
            type="text"
            className="mb-input"
            placeholder={t('feedbackSummaryPlaceholder')}
            value={summary}
            onChange={(e) => {
              setSummary(e.target.value);
              if (summaryError) setSummaryError(null);
            }}
            data-testid="agent-feedback-summary-input"
          />
          {summaryError && (
            <p className="mb-feedback-error" role="alert" data-testid="agent-feedback-summary-error">
              {summaryError}
            </p>
          )}
        </div>

        <div className="mb-feedback-field">
          <label className="mb-feedback-label" htmlFor="mb-fb-details">
            {t('feedbackDetailsLabel')}
          </label>
          <textarea
            id="mb-fb-details"
            rows={3}
            className="mb-input mb-feedback-textarea"
            placeholder={t('feedbackDetailsPlaceholder')}
            value={details}
            onChange={(e) => {
              setDetails(e.target.value);
              if (summaryError) setSummaryError(null);
            }}
            data-testid="agent-feedback-details-input"
          />
          <p
            className="mb-feedback-help mb-feedback-subject-preview"
            data-testid="agent-feedback-subject-preview"
          >
            {t('feedbackSubjectPreview', { subject: previewSubject })}
          </p>
        </div>

        <div className="mb-feedback-field" data-testid="agent-feedback-image">
          <span className="mb-feedback-label">{t('feedbackImageLabel')}</span>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => void handleImageChange(e)}
            data-testid="agent-feedback-image-input"
          />
          <div className="mb-feedback-image-row">
            <button
              type="button"
              className="mb-icon-btn mb-feedback-btn"
              disabled={readingImage || sending}
              onClick={() => imageInputRef.current?.click()}
              data-testid="agent-feedback-add-image-btn"
            >
              {attachment ? t('feedbackChangeImage') : t('feedbackAddImage')}
            </button>
            {attachment && (
              <span className="mb-feedback-chip">
                <span
                  className="mb-feedback-chip-name"
                  data-testid="agent-feedback-image-name"
                  title={attachment.name}
                >
                  {attachment.name}
                </span>
                <button
                  type="button"
                  className="mb-icon-btn mb-feedback-chip-remove"
                  aria-label={t('feedbackRemoveImage')}
                  title={t('feedbackRemoveImage')}
                  disabled={sending}
                  onClick={() => setAttachment(undefined)}
                  data-testid="agent-feedback-remove-image-btn"
                >
                  ×
                </button>
              </span>
            )}
          </div>
          <p className="mb-feedback-help">{t('feedbackImageHelp')}</p>
        </div>

        <div className="mb-sheet-row mb-feedback-logs-row" data-testid="agent-feedback-include-logs-row">
          <div className="mb-feedback-logs-text">
            <span className="mb-sheet-label">{t('feedbackIncludeLogs')}</span>
            <p className="mb-feedback-help">{t('feedbackIncludeLogsHelp')}</p>
          </div>
          <div data-testid="agent-feedback-include-logs">
            <Toggle
              label={t('feedbackIncludeLogs')}
              checked={includeLogs}
              isEink={isEink}
              onText={t('on')}
              offText={t('off')}
              onChange={setIncludeLogs}
            />
          </div>
        </div>

        {inlineNotice && (
          <p className="mb-feedback-help" role="status" data-testid="agent-feedback-inline-notice">
            {inlineNotice}
          </p>
        )}

        <div className="mb-feedback-actions">
          <button
            type="button"
            className="mb-icon-btn mb-feedback-btn"
            onClick={() => onClose(true)}
            data-testid="cancel-agent-feedback-btn"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            className="mb-icon-btn mb-feedback-btn"
            onClick={handleSaveEmail}
            data-testid="save-agent-feedback-email-btn"
          >
            {t('feedbackSaveEmail')}
          </button>
          <button
            type="button"
            className="mb-primary-btn mb-feedback-send-btn"
            disabled={sending || readingImage}
            aria-busy={sending || undefined}
            onClick={() => void handleSend()}
            data-testid="send-agent-feedback-btn"
          >
            {t('feedbackSendBtn')}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
