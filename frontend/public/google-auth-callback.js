(function () {
  'use strict';

  var CHANNEL_NAME = 'aura:oauth_popup';
  var MESSAGE_TYPE = 'aura:google-oauth-result';
  var ATTEMPT_PATTERN = /^[0-9a-f]{32}$/;
  var STRIP_PARAMS = [
    'attempt',
    'neon_auth_session_verifier',
    'error',
    'error_description',
    'error_uri',
    'code',
    'state',
    'token',
  ];
  var ALLOWED_ERROR_CATEGORIES = {
    account_not_linked: true,
    email_does_not_match: true,
    account_already_linked_to_different_user: true,
    unable_to_link_account: true,
    token_expired: true,
    invalid_token: true,
    email_not_verified: true,
  };

  try {
    if (window.localStorage && window.localStorage.getItem('aura-theme') === 'light') {
      document.documentElement.classList.remove('dark');
    }
  } catch (e) {
    // Ignore blocked storage when reading theme preference.
  }

  function setView(title, message, showClose, showHome) {
    var titleEl = document.getElementById('status-title');
    var msgEl = document.getElementById('status-message');
    var closeBtn = document.getElementById('close-btn');
    var homeLink = document.getElementById('home-link');
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (closeBtn) {
      closeBtn.className = showClose ? 'action' : 'action hidden';
      if (showClose && !closeBtn.onclick) {
        closeBtn.onclick = function () {
          try {
            window.close();
          } catch (e) {
            // Browser may block manual close if not script-opened.
          }
        };
      }
    }
    if (homeLink) {
      homeLink.className = showHome ? 'action' : 'action hidden';
    }
  }

  function stripCallbackUrlParams() {
    try {
      var url = new URL(window.location.href);
      var removed = false;
      for (var i = 0; i < STRIP_PARAMS.length; i++) {
        if (url.searchParams.has(STRIP_PARAMS[i])) {
          url.searchParams.delete(STRIP_PARAMS[i]);
          removed = true;
        }
      }
      if (removed && window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', url.toString());
      }
    } catch (e) {
      // Ignore history mutation errors.
    }
  }

  var params = new URLSearchParams(window.location.search || '');
  var attemptId = params.get('attempt') || '';
  var validAttempt = ATTEMPT_PATTERN.test(attemptId);

  var payload = null;
  if (validAttempt) {
    if (params.has('error')) {
      var rawCode = (params.get('error') || '').trim().toLowerCase();
      if (
        rawCode === 'access_denied' ||
        rawCode === 'cancelled' ||
        rawCode === 'canceled' ||
        rawCode === 'user_cancelled'
      ) {
        payload = {
          type: MESSAGE_TYPE,
          attemptId: attemptId,
          outcome: 'cancelled',
        };
      } else if (ALLOWED_ERROR_CATEGORIES[rawCode] === true) {
        payload = {
          type: MESSAGE_TYPE,
          attemptId: attemptId,
          outcome: 'error',
          category: rawCode,
        };
      } else {
        payload = {
          type: MESSAGE_TYPE,
          attemptId: attemptId,
          outcome: 'error',
        };
      }
    } else if (
      params.has('neon_auth_session_verifier') ||
      params.has('code') ||
      params.has('state') ||
      params.has('token')
    ) {
      payload = {
        type: MESSAGE_TYPE,
        attemptId: attemptId,
        outcome: 'incomplete',
      };
    } else {
      payload = {
        type: MESSAGE_TYPE,
        attemptId: attemptId,
        outcome: 'complete',
      };
    }
  }

  stripCallbackUrlParams();

  if (!payload) {
    setView(
      'Return to AURA',
      'Open AURA to continue signing in.',
      false,
      true,
    );
    return;
  }

  if (typeof window.BroadcastChannel !== 'function') {
    setView(
      'Return to AURA',
      'Could not notify the main AURA window automatically. Return to AURA and refresh to check your sign-in status.',
      true,
      true,
    );
    return;
  }

  var channel = null;
  var closed = false;
  function closeChannel() {
    if (closed || !channel) return;
    closed = true;
    try {
      channel.close();
    } catch (e) {
      // Ignore close errors.
    }
  }

  try {
    // Never touch window.opener: COOP can sever it and we do not expose it to Google.
    channel = new window.BroadcastChannel(CHANNEL_NAME);
    channel.postMessage(payload);
  } catch (e) {
    closeChannel();
    setView(
      'Return to AURA',
      'Could not notify the main AURA window automatically. Return to AURA and refresh to check your sign-in status.',
      true,
      true,
    );
    return;
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', closeChannel, { once: true });
  }

  if (payload.outcome === 'complete') {
    setView(
      'Sign-in complete',
      'You can close this window and return to AURA.',
      true,
      false,
    );
  } else if (payload.outcome === 'cancelled') {
    setView(
      'Google sign-in cancelled',
      'You can close this window and return to AURA.',
      true,
      false,
    );
  } else {
    setView(
      'Google sign-in did not finish',
      'You can close this window and return to AURA.',
      true,
      false,
    );
  }

  // Defer close slightly so cross-tab BroadcastChannel delivery flushes cleanly.
  window.setTimeout(function () {
    try {
      window.close();
    } catch (e) {
      // Fallback UI stays visible if the browser blocks self-close.
    }
  }, 50);
  window.setTimeout(closeChannel, 500);
})();
