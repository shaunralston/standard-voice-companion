/* Shared by the content scripts in Chrome's isolated world. */
const VoicePage = (() => {
  const editorSelector = [
    '#mobile-composer-prompt', '#prompt-textarea', 'textarea[aria-label="Chat with ChatGPT"]',
    'main form [contenteditable="true"]', 'main form textarea',
  ].join(',');
  const turnMarker = [
    '[data-message-role="assistant"]', '[data-message-role="user"]',
    '[data-turn="assistant"]', '[data-turn="user"]',
    '[data-message-author-role="assistant"]', '[data-message-author-role="user"]',
  ].join(',');
  const turnShell = '[data-turn-id], [data-testid^="conversation-turn-"], li[data-message-role], ol[aria-label="Conversation" i] > li';
  const attribution = '[data-message-attribution], :is(h2,h3,h4,h5,h6):is(.sr-only,[aria-label])';
  const actionGroup = '[aria-label="Response actions" i], [role="toolbar"][aria-label*="action" i]';
  const buttonSelector = 'button, [role="button"], [role="menuitem"]';
  const speakerMarker = ':is(button,[role="button"]):is([data-testid="voice-play-turn-action-button"],[data-testid="read-aloud-button"],[aria-label^="Read" i],[title^="Read" i])';
  const bodyContent = 'pre, code, .markdown, [data-message-content], [contenteditable="true"]';
  const nativePlayer = '[aria-label="Read aloud player" i], [aria-label="Read aloud controls" i], [data-testid="read-aloud-player"]';
  const normalize = value => (value || '').replace(/\s+/g, ' ').trim();

  function visible(el) {
    return Boolean(el?.isConnected && el.getClientRects().length &&
      !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
      getComputedStyle(el).visibility === 'visible');
  }

  function rendered(el) {
    if (visible(el)) return true;
    return Boolean(el?.isConnected && getComputedStyle(el).display === 'contents' &&
      [...el.children].some(rendered));
  }

  function name(el) {
    const ids = el.getAttribute('aria-labelledby');
    const label = ids && ids.split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ');
    return normalize(el.getAttribute('aria-label') || label || el.title || el.innerText).toLowerCase();
  }

  function findControl(root, matchesLabel) {
    if (!root) return null;
    const buttons = root.matches?.(buttonSelector) ? [root] : root.querySelectorAll(buttonSelector);
    const matches = [...buttons].filter(el => {
      return matchesLabel(el) && visible(el) && !el.matches(':disabled, [aria-disabled="true"]') && !el.closest(bodyContent);
    });
    return matches.length === 1 ? matches[0] : null;
  }

  function control(root, labels, testIds = []) {
    return findControl(root, el => {
      const label = name(el);
      return labels.includes(label) || (!label && testIds.includes(el.dataset.testid));
    });
  }

  function editors() {
    const candidates = [...document.querySelectorAll(editorSelector)].filter(el =>
      visible(el) && (el.matches('textarea') || el.isContentEditable) &&
      !el.matches(':disabled, [readonly], [aria-disabled="true"]') && !el.closest(turnMarker));
    const named = candidates.filter(el => el.matches('#prompt-textarea, #mobile-composer-prompt'));
    return named.length ? named : candidates;
  }

  function composerIssue() {
    const n = editors().length;
    return n === 0 ? 'No editable chat field found.' : n > 1 ? 'Multiple message fields found.' : 'Message field found without its composer controls.';
  }

  function editor() {
    const candidates = editors();
    return candidates.length === 1 ? candidates[0] : null;
  }

  function composer(previous) {
    const current = editor()?.closest('form, [data-type="unified-composer"], [data-testid="composer"], [data-testid="composer-container"], [data-composer-root]');
    if (current) return current;
    if (visible(previous)) return previous;
    // Dictation can replace the entire form and remove the text editor.
    const forms = [...document.querySelectorAll('main form, form[data-type="unified-composer"]')];
    const candidates = forms.filter(el => visible(el) && recording(el));
    return candidates.length === 1 ? candidates[0] : null;
  }

  const rawDraft = el => el ? normalize(el.value ?? el.innerText) : '';
  // Never treat length, color, or a missing Send button alone as evidence.
  const hints = [
    '[data-placeholder]', '[data-suggestion]', '[data-ghost-text]',
    '[data-testid*="placeholder" i]', '[data-testid*="suggestion" i]',
    '[class*="placeholder" i]', '[class*="ghost-text" i]',
    '[class*="suggestion" i]', '.ProseMirror-widget', '[aria-hidden="true"]'
  ].join(',');
  function suggestionOnly(el, form) {
    if (!el?.isContentEditable || !canTrySuggestion(form)) return false;
    const raw = rawDraft(el);
    if (!raw || el.querySelector('img, [data-mention], [data-type="mention"], [role="button"], a, button, [data-attachment]')) return false;
    // Voice mode normally occupies the Send position on an empty composer.
    // Require additional evidence from the content itself.
    const voice = control(form, ['voice', 'voice mode', 'start voice', 'use voice',
      'start voice mode', 'use voice mode', 'open voice mode', 'start voice chat',
      'start voice conversation'], ['composer-speech-button', 'voice-mode-button']);
    const markers = hints + ',[data-prediction],[data-testid*="prediction" i],[class*="prediction" i]';
    const selector = markers + ',[contenteditable="false"],span,p,div';
    const candidates = [...el.querySelectorAll(selector)];
    return candidates.some((node,index) => {
      if (normalize(node.innerText) !== raw) return false;
      const marked = node.matches(markers) || Boolean(node.closest('p.is-empty, p[data-placeholder]'));
      if (!marked && !voice) return false;
      if (node.isContentEditable) {
        const style = getComputedStyle(node);
        const faded = style.color !== getComputedStyle(el).color || Number(style.opacity) < 1;
        if (!faded || (!voice && !node.matches('[data-prediction],[data-ghost-text],[data-suggestion]'))) return false;
      }
      // A hint beside actual user input never qualifies.
      const copy = el.cloneNode(true);
      copy.querySelectorAll(selector)[index].remove();
      return !normalize(copy.textContent);
    });
  }
  function draft(el = editor()) {
    const raw = rawDraft(el);
    return raw && el.isContentEditable && suggestionOnly(el, composer()) ? '' : raw;
  }
  const dictate = form => control(form, ['start dictation', 'dictate', 'dictate message', 'start recording']);
  const send = form => control(form, ['send message', 'send prompt', 'send'], ['send-button']);
  const generatingLabels = ['stop generating', 'stop generating response', 'stop streaming', 'stop response'];
  function stopGenerating() {
    const stop = control(composer(), generatingLabels, ['stop-button']);
    if (stop) return stop;
    return [...document.querySelectorAll('button[data-testid="stop-button"], button[aria-label^="Stop " i]')].find(el => {
      if (!visible(el) || el.matches(':disabled, [aria-disabled="true"]') || el.closest(turnMarker)) return false;
      const label = name(el);
      return generatingLabels.includes(label) || (el.dataset.testid === 'stop-button' && (!label || label === 'stop'));
    });
  }
  const cancelRecording = form => control(form, ['cancel dictation', 'discard dictation', 'cancel recording', 'cancel']);
  const finishRecording = form => control(form, [
    'finish dictation', 'submit dictation', 'stop dictation', 'confirm dictation', 'accept dictation',
    'stop recording', 'finish recording', 'submit recording', 'transcribe', 'submit', 'confirm', 'done',
  ]);
  function recording(form) {
    // A generic confirmation needs a matching Cancel. An explicitly named
    // recording control can also stop a one-button recorder into a draft.
    const cancel = cancelRecording(form);
    const finish = finishRecording(form);
    if (!finish || dictate(form)) return null;
    const explicit = /dictation|recording|^transcribe$/.test(name(finish));
    return cancel || explicit ? { cancel, finish } : null;
  }
  const attachmentMarkers = [
    ['preview', '[data-testid^="attachment-preview"]'],
    ['file thumbnail', '[data-testid="file-thumbnail"]'],
    ['attachment thumbnail', '[data-testid="attachment-thumbnail"]'],
    ['remove file control', '[aria-label^="Remove file" i]'],
    ['remove attachment control', '[aria-label^="Remove attachment" i]'],
    ['remove image control', '[aria-label^="Remove image" i]']
  ];
  function attachmentReasons(form) {
    if (!form) return [];
    const reasons = [];
    for (const input of form.querySelectorAll('input[type="file"]')) {
      if (input.files?.length) reasons.push(visible(input) ? 'selected file' : 'selected file in hidden input');
    }
    for (const [label, selector] of attachmentMarkers) {
      if ([...form.querySelectorAll(selector)].some(visible)) reasons.push(label);
    }
    return reasons;
  }
  const hasAttachment = form => attachmentReasons(form).length > 0;
  // Check for even disabled or
  // ambiguous Send controls so a failed button lookup alone cannot qualify.
  function canTrySuggestion(form) {
    if (!form || !dictate(form) || send(form) || hasAttachment(form)) return false;
    return ![...form.querySelectorAll(buttonSelector)].some(el =>
      visible(el) && (/^send(\b|$)/i.test(name(el)) || el.dataset.testid === 'send-button'));
  }
  function retainsOriginal(before, after) {
    if (!before || !after) return false;
    const compact = value => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{Cf}]/gu, '');
    const a = compact(before), b = compact(after);
    return a ? b.includes(a) : after.includes(before);
  }
  function inspectBox(form = composer(), el = editor()) {
    if (!form || !el) return 'Message box unavailable. ' + composerIssue();
    const hint = rawDraft(el) && canTrySuggestion(form);
    const text = hint ? '' : rawDraft(el);
    const reasons = attachmentReasons(form);
    if (text) {
      const kind = /^[\s\u200b-\u200f\u2060\ufeff]+$/u.test(text) ? 'invisible characters' :
        ['placeholder', 'aria-placeholder', 'data-placeholder'].some(a => normalize(el.getAttribute(a)) === text)
          ? 'text matching placeholder' : 'draft text';
      reasons.unshift(kind + ' (' + text.length + ' characters)');
    }
    return (reasons.length ? 'Blocked by ' + reasons.join(', ') : hint ? 'Possible suggestion. Clear any real draft before Start' : 'No draft or attachment detected') +
      '. Dictate ' + (dictate(form) ? 'available' : 'unavailable') +
      '. Send ' + (send(form) ? 'available' : 'unavailable') + '.';
  }

  function includeReplyActions(body) {
    // Some layouts only mark the message body. Find its sibling actions within
    // the smallest container that still belongs to this single authored message.
    let withMenu = body;
    const followsBody = el => el && (body.contains(el) || (body.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    for (let parent = body.parentElement; parent; parent = parent.parentElement) {
      if (parent.matches('main, body, html, form, ol, [role="log"], [aria-label="Conversation" i]')) break;
      const peers = parent.querySelectorAll(turnMarker + ', ' + turnShell);
      if ([...peers].some(el => !body.contains(el) && !el.contains(body)) || parent.querySelector('form')) break;
      if (followsBody(read(parent) || stopRead(parent))) return parent;
      if (withMenu === body && followsBody(control(parent, ['more actions', 'more response actions']))) withMenu = parent;
    }
    return withMenu;
  }

  function turns() {
    const result = new Map();
    let lastRoot = null;
    for (const marker of document.querySelectorAll([turnMarker, attribution, speakerMarker].join(','))) {
      // Prefer the full conversation turn. Message text and its speaker can be siblings.
      const shell = marker.closest(turnShell) || marker.closest('article');
      let owner = shell || marker.closest('[data-turn="user"], [data-turn="assistant"], [data-message-role]') ||
        marker.closest('[data-message-author-role]');
      if (!owner && lastRoot?.contains(marker)) continue;
      // A direct, named reader or its response toolbar can be the only
      // exposed assistant landmark. Keep the scope at that control/toolbar.
      if (!owner && marker.matches(speakerMarker) && marker.closest('main, [role="main"], [aria-label="Conversation" i]') &&
          !marker.closest('form, nav, aside, [role="dialog"], [role="menu"], ' + bodyContent)) {
        owner = marker.closest(actionGroup) || marker;
      }
      if (!owner || result.has(owner)) continue;
      let role = marker.dataset.messageRole || marker.dataset.messageAuthorRole || marker.dataset.turn;
      if (role !== 'assistant' && role !== 'user') {
        if (marker.closest(bodyContent)) continue;
        if (marker.matches(speakerMarker)) {
          if (!visible(marker) || !isReader(marker)) continue;
          role = 'assistant';
        } else {
          const author = normalize(marker.getAttribute('aria-label') || marker.textContent).toLowerCase().replace(/:$/, '');
          if (author === 'you said') role = 'user';
          else if (author === 'chatgpt said') role = 'assistant';
          else continue;
        }
      }
      const root = !shell && role === 'assistant' && owner.matches(turnMarker) ? includeReplyActions(owner) : owner;
      if (!rendered(root)) continue;
      const ordinal = /^conversation-turn-\d+$/.test(owner.dataset.testid) && owner.dataset.testid;
      const key = owner.dataset.turnId || owner.id || owner.dataset.messageId ||
        owner.querySelector('[data-message-id]')?.dataset.messageId || ordinal || owner;
      result.set(owner, { root, key, role });
      lastRoot = root;
    }
    return [...result.values()];
  }

  function userText(turn) {
    const message = turn.root.querySelector('[data-message-author-role="user"]') || turn.root;
    const body = message.querySelectorAll('[data-message-content], .whitespace-pre-wrap');
    const copy = (body.length === 1 ? body[0] : message).cloneNode(true);
    copy.querySelectorAll('button, [role="button"], [role="toolbar"], [role="group"][aria-label*="action" i], [data-message-attribution], .sr-only, [hidden], time').forEach(el => el.remove());
    copy.querySelectorAll('br').forEach(el => el.replaceWith(' '));
    copy.querySelectorAll('p, div, li').forEach(el => el.append(' '));
    return normalize(copy.textContent);
  }

  function baseline() {
    const existing = turns();
    const users = existing.filter(t => t.role === 'user');
    return {
      keys: new Set(existing.map(t => t.key)), roots: new Set(existing.map(t => t.root)),
      tail: existing.at(-1), lastUser: users.at(-1), userCount: users.length, hadDraft: Boolean(draft()),
      buttons: new WeakSet(document.querySelectorAll(buttonSelector)),
    };
  }

  const sameTurn = (a, b) => Boolean(a && b && a.role === b.role && (a.key === b.key || a.root === b.root));
  const existed = (turn, before) => before.keys.has(turn.key) || before.roots.has(turn.root);

  function newUser(list, before, expected) {
    const users = list.filter(t => t.role === 'user');
    const user = users.at(-1);
    if (!user || existed(user, before)) return null;
    if (typeof user.key !== 'string' && users.length <= before.userCount) return null;
    return expected === undefined || userText(user) === expected ? user : null;
  }

  function appendedUser(list, before) {
    const users = list.filter(t => t.role === 'user');
    const last = users.at(-1);
    if (!last || existed(last, before) || users.length !== before.userCount + 1) return null;
    return !before.lastUser || sameTurn(before.lastUser, users.at(-2)) ? last : null;
  }

  function appendedReply(list, before) {
    const reply = list.at(-1);
    if (reply?.role !== 'assistant' || existed(reply, before)) return null;
    // Require the old conversation tail to survive (a stable message ID also
    // survives a remount). A newly rendered page of older history isn't a reply.
    let added = list;
    if (before.tail) {
      const edge = list.findIndex(t => sameTurn(before.tail, t));
      if (edge >= 0) added = list.slice(edge + 1);
      else {
        // A previous toolbar may lose its speaker once a new turn starts.
        // Its surviving row still marks where this conversation used to end.
        const anchor = before.tail.root;
        const follows = t => !anchor.contains(t.root) && (anchor.compareDocumentPosition(t.root) & Node.DOCUMENT_POSITION_FOLLOWING);
        if (!anchor.isConnected || !follows(reply)) return null;
        added = list.filter(follows);
      }
    }
    if (added.filter(t => t.role === 'user').length > 1) return null;
    // Multiple separately readable new answers cannot be tied to a single Send.
    if (added.slice(0, -1).some(t => t.role === 'assistant' && read(actions(t)))) return null;
    return reply;
  }

  const readLabels = ['read aloud', 'read out loud', 'read response aloud', 'read message aloud', 'read this response aloud', 'read this message aloud'];
  function isReader(el) {
    const label = name(el);
    if (readLabels.includes(label)) return true;
    // Match an icon's native meaning without mistaking an unrelated media
    // Play button or a reader already showing Pause for the start action.
    if (/[\p{L}\p{N}]/u.test(label) && !/^(play|listen|speaker)\b/.test(label)) return false;
    if (['voice-play-turn-action-button', 'read-aloud-button'].includes(el.dataset.testid)) return true;
    const icon = el.querySelector('svg[aria-label], svg title, [role="img"][aria-label], img[alt]');
    const hints = [el.title, icon?.getAttribute('aria-label') || icon?.getAttribute('alt') || icon?.textContent];
    for (const id of (el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)) {
      hints.push(document.getElementById(id)?.textContent);
    }
    return hints.some(hint => readLabels.includes(normalize(hint).toLowerCase()));
  }
  const read = root => findControl(root, isReader);
  const more = turn => control(actions(turn), ['more', 'more actions', 'more options', 'more response actions'], ['more-turn-actions-button']);
  const stopReadLabels = ['stop reading', 'stop reading aloud', 'stop read aloud', 'stop playback', 'pause reading aloud', 'pause read aloud', 'pause playback'];
  const stopRead = root => control(root, stopReadLabels);
  function readerActive() {
    // This is only a microphone/playback veto. A reader that has changed to
    // Stop can be active even if the page no longer exposes its original turn.
    const possible = ':is(button,[role="button"],[role="menuitem"]):is([aria-pressed="true"],[aria-label^="Stop" i],[aria-label^="Pause" i],:not([aria-label]))';
    return [...document.querySelectorAll(possible)].some(el => {
      const active = stopReadLabels.includes(name(el)) || (el.getAttribute('aria-pressed') === 'true' && isReader(el));
      return active && visible(el) && !el.matches(':disabled, [aria-disabled="true"]') && !el.closest(bodyContent);
    });
  }
  function actions(turn) {
    // A toolbar can contain only Copy/More while the direct speaker sits next
    // to that toolbar. Search the remaining controls of this same reply too.
    const groups = [...turn.root.querySelectorAll(actionGroup)].filter(rendered);
    return groups.find(group => read(group) || stopRead(group)) || turn.root;
  }

  function finished(turn, generationEnded = false) {
    const root = turn.root;
    const streaming = '[data-is-streaming="true"], .result-streaming, :is([data-message-content],[data-message-author-role],.markdown)[aria-busy="true"]';
    if (root.matches(streaming + ', [aria-busy="true"], [data-message-complete="false"]') ||
        [...root.querySelectorAll(streaming)].some(rendered)) return false;
    if (root.hasAttribute('data-message-complete') || read(actions(turn))) return true;
    if ([...root.querySelectorAll('[aria-busy="true"]')].some(rendered)) return false;
    if (more(turn) || control(root, ['copy response'], ['copy-turn-action-button'])) return true;
    if ([...root.querySelectorAll(actionGroup)].some(group => rendered(group) && group.querySelector('button, [role="button"]'))) return true;
    // A confirmed Stop-generating transition can precede the toolbar mounting.
    // Playback still requires an actual Read Aloud action on this reply.
    if (!generationEnded) return false;
    const content = '[data-message-content], [data-message-author-role="assistant"], .markdown, p, pre';
    const body = root.matches(content) ? root : root.querySelector(content);
    return Boolean(body && rendered(body) && normalize(body.innerText));
  }

  function abortable(promise, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  function delay(ms, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  // Native control and media events wake background tabs even when Chrome
  // coalesces timers. Keep one timer for stability checks and property-only changes.
  function waitForChange(ms, signal, media) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const listeners = new AbortController();
      const observer = new MutationObserver(wake);
      const timer = setTimeout(wake, ms);
      function wake() {
        clearTimeout(timer);
        observer.disconnect();
        listeners.abort();
        if (signal.aborted) reject(signal.reason);
        else resolve();
      }
      const options = { capture: true, signal: listeners.signal };
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      for (const type of ['input', 'play', 'playing', 'pause', 'ended', 'error']) {
        document.addEventListener(type, wake, options);
      }
      // Reader audio can keep playing after its element leaves the document.
      media?.addEventListener('ended', wake, options);
      media?.addEventListener('error', wake, options);
      signal.addEventListener('abort', wake, { signal: listeners.signal });
    });
  }

  async function until(check, signal, timeout, message, interval = 160) {
    const end = performance.now() + timeout;
    while (true) {
      signal.throwIfAborted();
      const found = check();
      if (found) return found;
      const remaining = end - performance.now();
      if (remaining <= 0) throw new Error(message);
      await waitForChange(Math.min(interval, remaining), signal);
    }
  }

  async function nextReply(before, expected, signal, { timeout = 600000, wasSent = () => false, routeVersion = () => 0, onAccepted, onUser, note } = {}) {
    let candidate = null;
    let submittedUser = null;
    let sawGenerating = false;
    let accepted = false;
    let draftCleared = false;
    let generationEndedAt = null;
    let since = 0;
    let version = 0;
    let matchDeadline = performance.now() + 20000;
    return until(() => {
      const list = turns();
      const generating = Boolean(stopGenerating());
      const sent = wasSent();
      if (version !== routeVersion()) {
        version = routeVersion();
        submittedUser = candidate = null;
        accepted = false;
        matchDeadline = performance.now() + 20000;
      }
      if (version && !submittedUser && !newUser(list, before, expected)) {
        if (performance.now() >= matchDeadline) throw new Error('First message not matched after URL change. Choose Start in this chat.');
        return null;
      }
      if (generating && !sawGenerating && (sent || expected !== undefined || submittedUser)) {
        sawGenerating = true;
        note?.('Generation seen');
      }
      const currentEditor = sent && !draftCleared ? editor() : null;
      if (before.hadDraft && currentEditor && !draft(currentEditor)) { draftCleared = true; note?.('Draft cleared'); }
      if (generating) generationEndedAt = null;
      else if (sawGenerating) generationEndedAt ??= performance.now();

      const appended = sent && !generating ? appendedReply(list, before) : null;
      const speaker = appended && read(actions(appended));
      const freshSpeaker = Boolean(speaker && !before.buttons.has(speaker));
      const menu = appended && !speaker && more(appended);
      const newAction = freshSpeaker || Boolean(menu && !before.buttons.has(menu));
      // After our Send, an emptied draft or the generation control acknowledges
      // the handoff even if ChatGPT decorates or omits the rendered user bubble.
      // With no user landmark, playback still requires a new reply AND action.
      const composerReplaced = before.hadDraft && !draftCleared && !currentEditor && freshSpeaker;
      if (composerReplaced) note?.('New speaker found after Send');
      const siteConfirmed = sent && (sawGenerating || draftCleared || composerReplaced);
      if (!submittedUser) {
        submittedUser = newUser(list, before, expected) || (siteConfirmed && appendedUser(list, before));
        if (submittedUser) onUser?.(submittedUser);
      }
      if (!accepted && (submittedUser || siteConfirmed)) {
        accepted = true;
        onAccepted?.();
      }
      if (!accepted && expected !== undefined && performance.now() >= matchDeadline) {
        note?.('Send not confirmed');
        throw new Error('ChatGPT hasn’t confirmed Send. Check the draft before restarting.');
      }
      // Match transcript text once. Controls and timestamps can be added to the
      // rendered user message after submission. Continue following its identity.
      const latestUser = list.findLast(t => t.role === 'user');
      const sameUser = sameTurn(submittedUser, latestUser);
      if (version && !sameUser && newUser(list, before, expected) === latestUser && latestUser) {
        submittedUser = latestUser;
        candidate = null;
        onUser?.(latestUser);
        return null;
      }
      if (submittedUser && latestUser && !sameUser && !existed(latestUser, before)) {
        throw new Error('A different message appeared before this reply finished.');
      }
      const reply = list.at(-1);
      const linked = sameUser || (siteConfirmed && appended === reply && newAction);
      if (!linked || reply?.role !== 'assistant' || existed(reply, before) || generating || !finished(reply, sawGenerating)) {
        candidate = null;
        if (accepted && generationEndedAt !== null && performance.now() - generationEndedAt > 20000) {
          note?.('Finished reply not identified');
          throw new Error('ChatGPT received the message, but Companion couldn’t identify the finished reply. Try Settings → Read this reply.');
        }
        return null;
      }
      if (candidate !== reply.key) {
        candidate = reply.key;
        since = performance.now();
      }
      // Settle a React rerender only after a positive completion signal.
      return performance.now() - since >= 400 ? reply : null;
    }, signal, timeout, 'Couldn’t identify the finished reply to this message.', 200);
  }

  const locate = key => turns().find(turn => turn.role === 'assistant' && turn.key === key);
  const player = () => [...document.querySelectorAll(nativePlayer)].find(visible);
  const playingMedia = () => [...document.querySelectorAll('audio, video')].some(el => !el.paused && !el.ended);

  return { canTrySuggestion, retainsOriginal, rawDraft, suggestionOnly, inspectBox, normalize, visible, name, control, editor, composer, composerIssue, draft, dictate, send, stopGenerating,
    cancelRecording, recording, hasAttachment, turns, baseline, newUser, appendedReply, sameTurn, actions, read, more, stopRead, readerActive, finished, nextReply,
    locate, player, nativePlayer, playingMedia, abortable, delay, waitForChange, until };
})();
