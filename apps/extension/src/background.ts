import { invalidateState, loadState } from './storage.js';
import { invalidationReason } from './page-lifecycle.js';
import { isCapture, isPageIdentity } from './types.js';
import {
  ExtensionSessionError,
  ExtensionSessionManager,
  isTrustedAuthenticationSender,
} from './auth-session.js';
import { AuditApiError } from './api-client.js';

const authentication = new ExtensionSessionManager({
  local: chrome.storage.local,
  session: chrome.storage.session,
  clientId: chrome.runtime.id,
  redirectUri: chrome.identity.getRedirectURL('auth'),
  launchWebAuthFlow: async (url) => {
    const redirect = await chrome.identity.launchWebAuthFlow({ url, interactive: true });
    if (!redirect) throw new ExtensionSessionError('AUTH_CANCELLED');
    return redirect;
  },
  fetch: (...args) => fetch(...args),
  onSessionCleared: async () => {
    const saved = await loadState();
    if (saved?.binding?.tabId !== undefined) {
      await chrome.tabs
        .sendMessage(saved.binding.tabId, { type: 'CLEAR_FINDING_HIGHLIGHTS' })
        .catch(() => undefined);
    }
    await chrome.storage.local.remove('jobComplianceCaptureState');
  },
});
void chrome.storage.session
  .setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
  .catch(() => undefined);

chrome.tabs.onActivated.addListener((info) => {
  void chrome.tabs.get(info.tabId).then((tab) => {
    if (tab.id !== undefined && /^https?:\/\//u.test(tab.url ?? ''))
      void chrome.storage.session.set({ recentSourceTabId: tab.id });
  });
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === 'complete' && /^https?:\/\//u.test(tab.url ?? ''))
    void chrome.storage.session.set({ recentSourceTabId: tabId });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void loadState().then((state) => {
    if (state?.binding?.tabId === tabId && state.lifecycle.status === 'CURRENT')
      return invalidateState('PAGE_BINDING_CHANGED');
    return undefined;
  });
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    typeof message.type === 'string' &&
    (message.type.startsWith('AUTH_') || message.type === 'SUBMIT_AUTHENTICATED_AUDIT')
  ) {
    if (
      !isTrustedAuthenticationSender(sender, chrome.runtime.id, chrome.runtime.getURL('popup.html'))
    ) {
      respond({ ok: false, error: { code: 'FORBIDDEN' } });
      return true;
    }
    const command = message as { type: string; config?: unknown; capture?: unknown };
    void (async () => {
      switch (command.type) {
        case 'AUTH_STATE':
          return authentication.state();
        case 'AUTH_CONFIGURE':
          return authentication.configure(command.config);
        case 'AUTH_LOGIN':
          return authentication.login();
        case 'AUTH_LOGOUT': {
          const outcome = await authentication.logout();
          return { ...(await authentication.state(false)), ...outcome };
        }
        case 'SUBMIT_AUTHENTICATED_AUDIT':
          if (!isCapture(command.capture)) throw new ExtensionSessionError('CAPTURE_INVALID');
          return authentication.submit(command.capture);
        default:
          throw new ExtensionSessionError('COMMAND_INVALID');
      }
    })()
      .then((data) => respond({ ok: true, data }))
      .catch((error: unknown) =>
        respond({
          ok: false,
          error: {
            code:
              error instanceof ExtensionSessionError || error instanceof AuditApiError
                ? error.code
                : 'AUTH_SERVICE_UNAVAILABLE',
          },
        }),
      );
    return true;
  }
  if (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'PAGE_IDENTITY_SIGNAL'
  ) {
    const identity = (message as { identity?: unknown }).identity;
    const stableExtractionFailure =
      (message as { stableExtractionFailure?: unknown }).stableExtractionFailure === true;
    const tabId = sender.tab?.id;
    if (tabId === undefined || !isPageIdentity(identity)) {
      respond({ type: 'PAGE_IDENTITY_CHECKED', lifecycle: { status: 'CURRENT' } });
      return true;
    }
    void loadState()
      .then(async (state) => {
        if (!state?.binding || state.binding.tabId !== tabId || state.lifecycle.status === 'STALE')
          return state?.lifecycle ?? { status: 'CURRENT' };
        const reason =
          invalidationReason(state.binding, identity) ??
          (stableExtractionFailure && state.binding.identity.captureFingerprint !== null
            ? 'JOB_CONTENT_CHANGED'
            : undefined);
        if (!reason) return state.lifecycle;
        const invalidated = await invalidateState(reason);
        await chrome.tabs
          .sendMessage(tabId, { type: 'CLEAR_FINDING_HIGHLIGHTS' })
          .catch(() => undefined);
        return invalidated?.lifecycle ?? { status: 'CURRENT' };
      })
      .then((lifecycle) => respond({ type: 'PAGE_IDENTITY_CHECKED', lifecycle }))
      .catch(() => respond({ type: 'PAGE_IDENTITY_CHECKED', lifecycle: { status: 'CURRENT' } }));
    return true;
  }
  respond({ extensionId: chrome.runtime.id });
  return true;
});
