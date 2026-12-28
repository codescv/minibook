export type CopyTextResult =
  | { readonly ok: true; readonly method: 'clipboard' | 'execCommand' }
  | { readonly ok: false; readonly reason: 'denied' | 'unavailable'; readonly error?: unknown };

function isClipboardPermissionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const { name, message } = err as { name?: unknown; message?: unknown };
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return true;
  }
  return (
    typeof message === 'string' &&
    /\b(?:denied|not allowed|permission|security)\b/i.test(message)
  );
}

/**
 * Legacy compatibility copy fallback via an off-screen readonly `<textarea>` and
 * `document.execCommand('copy')`. Uses `readonly` so `isEditableElement()` never flips
 * `textInputFocused` during the synchronous copy sequence.
 */
export function copyTextViaExecCommand(
  text: string,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
): boolean {
  if (!text || !doc || !doc.body || typeof doc.execCommand !== 'function') {
    return false;
  }

  const prevActive = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const textarea = doc.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.padding = '0';
  textarea.style.border = '0';
  textarea.style.outline = 'none';
  textarea.style.overflow = 'hidden';
  textarea.style.background = 'transparent';
  textarea.style.color = 'transparent';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  textarea.style.fontSize = '16px';
  textarea.style.clipPath = 'inset(50%)';

  doc.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    try {
      textarea.setSelectionRange(0, text.length);
    } catch {
      // Ignore environments without setSelectionRange
    }
    return doc.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (prevActive && prevActive.isConnected && prevActive !== doc.body) {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors
      }
    }
  }
}

/**
 * Copies text with `navigator.clipboard.writeText`, falling back automatically to
 * `document.execCommand('copy')` when modern clipboard access is unavailable or denied.
 */
export async function copyTextWithFallback(
  text: string,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
): Promise<CopyTextResult> {
  if (!text) {
    return { ok: false, reason: 'unavailable' };
  }

  let clipboardErr: unknown;
  let hadClipboardAttempt = false;
  try {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard && typeof clipboard.writeText === 'function') {
      hadClipboardAttempt = true;
      await clipboard.writeText(text);
      return { ok: true, method: 'clipboard' };
    }
  } catch (err) {
    clipboardErr = err;
  }

  if (copyTextViaExecCommand(text, doc)) {
    return { ok: true, method: 'execCommand' };
  }

  if (hadClipboardAttempt && isClipboardPermissionError(clipboardErr)) {
    return { ok: false, reason: 'denied', error: clipboardErr };
  }
  return {
    ok: false,
    reason: 'unavailable',
    ...(clipboardErr !== undefined ? { error: clipboardErr } : {}),
  };
}
