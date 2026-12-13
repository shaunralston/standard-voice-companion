(() => {
  const ui = VoicePage;
  if (window.top !== window || document.getElementById('standard-voice-companion')) return;
  let session = null;
  let audible = false;
  let audioChange = new AbortController();
  const panel = VoicePanel.mount(start, () => stop(''), interrupt);

  function audioChanged() {
    const previous = audioChange;
    audioChange = new AbortController();
    previous.abort();
  }

  async function checkAudio(signal) {
    // A sleeping extension worker may lose a message. Retry only this read,
    // never a native action, and never let an unanswered request trap Stop.
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const revision = audioChange;
      const limit = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
      let state;
      try {
        state = await ui.abortable(chrome.runtime.sendMessage({ type: 'svc-audio-check' }), limit);
      } catch { /* Retry a transient disconnect below. */ }
      signal.throwIfAborted();
      if (typeof state?.audible === 'boolean') {
        if (revision === audioChange) audible = state.audible;
        const player = VoiceRead.activeOnPage();
        if (!state.audible && !audible && !player) return null;
        return { onlyHere: !player && state.onlyHere === true };
      }
      if (attempt === 0) await ui.delay(100, signal);
    }
    throw new Error('Couldn’t check tab audio. Reload this ChatGPT tab.');
  }

  async function waitForQuiet(signal, confirmedEnd = false) {
    const deadline = performance.now() + 12000;
    let quiet = null;
    let revision = audioChange;
    // A known cue or owned media end still needs a quiet tail and two
    // checks. Retain the longer guard after interruption or other playback.
    let guard = confirmedEnd ? 320 : 850;
    while (true) {
      const busy = await checkAudio(signal);
      const now = performance.now();
      if (busy || revision !== audioChange) {
        if (quiet || (busy && !busy.onlyHere)) guard = 850;
        quiet = null;
        revision = audioChange;
      }
      if (now >= deadline) throw new Error('Finish or stop playback in your ChatGPT tabs, then choose Start.');
      if (busy) {
        // Chrome keeps this tab's speaker flag set after an actual media end.
        // It remains a veto. Wake immediately when the flag clears.
        await ui.delay(400, signal, revision.signal);
        continue;
      }
      quiet ??= ui.deadline(guard);
      const remaining = quiet.at - now;
      if (remaining <= 0) return;
      const wake = quiet.wake ? AbortSignal.any([revision.signal, quiet.wake]) : revision.signal;
      await ui.delay(Math.min(220, remaining), signal, wake);
    }
  }

  function emptyComposer() {
    const form = ui.composer();
    const editor = ui.editor();
    if (!form || !editor) return null;
    if (ui.stopGenerating()) throw new Error('Wait for the current response to finish, then choose Start.');
    if (ui.draft(editor) || ui.hasAttachment(form)) throw new Error('Send or clear the existing draft and attachments, then choose Start.');
    return form;
  }

  async function transcript(turn, signal) {
    let stable = null;
    return ui.until(() => {
      const form = ui.composer(turn.form);
      const editor = ui.editor();
      if (ui.composerError(form, 'dictation')) throw new Error('ChatGPT couldn’t finish dictation. Review the draft before restarting.');
      if (ui.hasAttachment(form)) throw new Error('Review the attachment in your draft before sending.');
      const text = ui.draft(editor);
      const send = text && ui.send(form);
      if (!send || ui.recording(form) || form.matches('[aria-busy="true"]') ||
          [...form.querySelectorAll('[aria-busy="true"], [role="progressbar"]')].some(ui.visible)) {
        stable = null;
        return null;
      }
      if (!stable || stable.text !== text || stable.editor !== editor || stable.send !== send) {
        // Preserve the original four 160 ms polling intervals. A late final
        // word can arrive after 500 ms even without a visible progress bar.
        stable = { text, editor, send, deadline: ui.deadline(640) };
      }
      return performance.now() >= stable.deadline.at ? text : null;
    }, signal, 45000, 'ChatGPT didn’t return a sendable transcript. Check the composer before restarting.',
      160, () => stable?.deadline);
  }

  async function dictate(s, turn, signal) {
    panel.show('Paused', 'Checking for playback…', true);
    await waitForQuiet(signal, s.confirmedEnd);
    s.confirmedEnd = false;
    const unavailable = 'ChatGPT’s native dictation button is unavailable in this composer.';
    const available = () => ui.dictate(emptyComposer());
    if (!available()) {
      panel.show('Paused', 'Waiting for ChatGPT’s microphone control…', true);
      await ui.until(available, signal, 3000, unavailable);
      await waitForQuiet(signal, true);
    }
    if (!available()) throw new Error(unavailable);
    turn.phase = 'microphone';
    panel.show('Paused', 'Waiting for microphone access…', true);
    await s.meter.open(signal);
    if (await checkAudio(signal)) throw new Error('Playback started. Choose Start after it finishes.');
    turn.form = emptyComposer();
    const button = ui.dictate(turn.form);
    if (!button) throw new Error(unavailable);
    turn.ownsCapture = true;
    turn.capturePath = location.pathname;
    turn.startDeadline = performance.now() + 12000;
    button.click();
    panel.show('Paused', 'Starting dictation. If prompted, use ChatGPT’s microphone control.', true);
    const currentRecording = () => {
      const form = ui.composer(turn.form);
      const capture = ui.recording(form);
      if (capture) {
        turn.capture = capture;
        turn.form = form;
      } else if (ui.composerError(form, 'dictation')) {
        turn.failed = true;
        throw new Error('ChatGPT reported a dictation error. Check its microphone control and choose Start.');
      }
      return capture;
    };
    await ui.until(currentRecording, signal, 12000, 'Couldn’t confirm native dictation. Check ChatGPT’s microphone controls.');
    turn.phase = 'listening';
    let missingSince = null;
    await s.meter.waitForSilence(panel.getSilenceMs, () => {
      if (audible || VoiceRead.activeOnPage()) throw new Error('Playback started. Dictation was cancelled.');
      if (currentRecording()) { missingSince = null; return true; }
      // A redraw may briefly replace or disable Done. Do not finish without
      // a confirmed control and do not click Dictate a second time.
      missingSince ??= performance.now();
      if (performance.now() - missingSince >= 700) {
        throw new Error('Dictation changed in ChatGPT. Review the composer before restarting.');
      }
      return false;
    }, signal, () => panel.show('Listening', '', true), async checkSignal => {
      if (await checkAudio(checkSignal)) throw new Error('Playback started. Dictation was cancelled.');
    });
    signal.throwIfAborted();
    // Drop every meter track before either transcription or response playback.
    s.meter.release();
    const rec = currentRecording();
    if (!rec) throw new Error('Couldn’t confirm the dictation finish control.');
    turn.phase = 'transcript';
    turn.finishing = true;
    rec.finish.click();
    panel.show('Thinking', 'Waiting for the transcript…', true);
    turn.expected = await transcript(turn, signal);
    signal.throwIfAborted();
    turn.ownsCapture = false;
    const form = ui.composer();
    const send = ui.send(form);
    if (!send || ui.draft() !== turn.expected || ui.hasAttachment(form) || ui.stopGenerating()) {
      throw new Error('The draft changed. Review it in ChatGPT before sending.');
    }
    turn.before = ui.baseline();
    turn.submitted = true;
    turn.phase = 'reply';
    panel.beginTrace('Send clicked');
    send.click();
  }

  async function cancelCapture(turn) {
    if (!turn.ownsCapture) return;
    const cancel = () => {
      if (!turn.ownsCapture) return 'closed';
      const form = ui.composer(turn.form);
      const capture = ui.recording(form);
      const action = capture?.cancel || ui.control(form, ['cancel dictation', 'discard dictation', 'cancel recording']) ||
        (!turn.finishing && capture?.finish);
      // A new conversation or a user opening Dictate after Finish may
      // already have its own recorder. Only the original control is ours.
      if (turn.finishing || turn.capturePath !== location.pathname) {
        return action && (action === turn.capture?.cancel || action === turn.capture?.finish) ? action : 'closed';
      }
      return action;
    };
    let button = cancel();
    if (!button && !turn.failed) {
      // Stop may race ChatGPT replacing its composer after the start click.
      const remaining = turn.phase === 'microphone' ? turn.startDeadline - performance.now() : 0;
      const timeout = Math.ceil(Math.max(1400, remaining));
      try { button = await ui.until(cancel, AbortSignal.timeout(timeout + 200), timeout, ''); } catch { /* already closed */ }
    }
    if (button && button !== 'closed' && turn.ownsCapture) button.click();
    turn.ownsCapture = false;
  }

  async function stopGeneration(turn, signal) {
    const target = await ui.until(() => {
      const list = ui.turns();
      const latest = list.findLast(t => t.role === 'user');
      const stop = ui.stopGenerating();
      if (turn.user) {
        if (!ui.sameTurn(latest, turn.user)) return null;
      } else if (!ui.newUser(list, turn.before, turn.expected)) {
        const previousUser = turn.before.lastUser;
        if ((latest || previousUser) && !ui.sameTurn(latest, previousUser)) return null;
        const ownedGeneration = turn.submitted && stop && (turn.accepted || (turn.before.hadDraft && ui.editor() && !ui.draft()));
        if (!ownedGeneration && !(turn.accepted && ui.appendedReply(list, turn.before))) return null;
      }
      if (stop) return stop;
      const last = list.at(-1);
      return last?.role === 'assistant' && !turn.before.keys.has(last.key) && ui.finished(last) ? 'done' : null;
    }, signal, 4500, 'Couldn’t confirm which response to interrupt.');
    if (target !== 'done') {
      target.click();
      await ui.until(() => !ui.stopGenerating(), signal, 4000, 'Stop the response in ChatGPT before restarting.');
    }
  }

  async function responseFor(s, turn, signal) {
    if (s.mode === 'current') {
      panel.show('Thinking', 'Testing automatic playback on this reply in a few seconds…', true);
      // Use the same automatic play conditions as a voice turn, after the
      // transient activation from the panel click has expired.
      await ui.until(() => !navigator.userActivation?.isActive, signal, 12000, 'Choose Read this reply again.');
      return s.currentReply;
    }
    if (s.mode === 'voice') {
      await dictate(s, turn, signal);
      panel.show('Thinking', 'Checking that ChatGPT received your message…', true, true);
    } else {
      turn.before = s.before;
      turn.phase = 'reply';
      panel.beginTrace('Waiting for typed Send');
      panel.show('Thinking', 'Send a message in this chat to test Read Aloud.', true);
    }
    return ui.nextReply(turn.before, turn.expected, signal, {
      wasSent: () => turn.submitted === true,
      note: panel.trace,
      onUser(user) {
        turn.user = user;
        panel.trace('Sent message found');
      },
      onAccepted() {
        turn.accepted = true;
        panel.show('Thinking', 'Waiting for ChatGPT to finish its reply…', true, s.mode === 'voice');
      },
    });
  }

  async function run(s) {
    let firstTurn = true;
    while (!s.life.signal.aborted) {
      const turn = { phase: 'setup', interrupted: false, cancel: new AbortController() };
      s.turn = turn;
      const signal = AbortSignal.any([s.life.signal, turn.cancel.signal]);
      try {
        if (firstTurn) {
          firstTurn = false;
          s.meter?.prepare();
          await VoiceRead.playStartCue(s.audio, s.unlocked, signal);
          s.confirmedEnd = true;
          if (s.mode !== 'voice') {
            await s.audio.close();
            await waitForQuiet(signal);
          }
        }
        const reply = await responseFor(s, turn, signal);
        signal.throwIfAborted();
        panel.trace('Reply identified');
        if (await checkAudio(signal)) throw new Error('Another player is active. Stop playback before trying Read Aloud.');
        turn.phase = 'playback';
        turn.playback = new VoiceRead.Playback(reply);
        panel.show('Thinking', 'Looking for this reply’s Read Aloud button…', true, true);
        await turn.playback.activate(signal);
        panel.trace('Speaker clicked');
        panel.show('Thinking', 'Read Aloud clicked. Waiting for audio…', true, true);
        await turn.playback.waitForEnd(signal, () => {
          panel.trace('Playback started');
          panel.show('Speaking', '', true, true);
        }, () => audible);
        panel.trace('Playback finished');
        s.confirmedEnd = Boolean(turn.playback.mediaEnded || turn.playback.media?.ended);
        if (s.mode !== 'voice') { s.note = 'Read Aloud finished.'; return; }
      } catch (error) {
        if (s.life.signal.aborted) {
          if (turn.playback?.sent) {
            const stopped = await turn.playback.stop(AbortSignal.timeout(4500)).catch(() => false);
            if (!stopped) s.note = 'Session stopped. Use ChatGPT’s playback control if audio is still playing.';
          }
          return;
        }
        if (!turn.interrupted) throw error;
        const cleanupSignal = s.life.signal;
        if (turn.phase === 'reply') await stopGeneration(turn, cleanupSignal);
        if (turn.playback?.sent && !await turn.playback.stop(cleanupSignal)) {
          throw new Error('Finish or stop Read Aloud in ChatGPT before restarting.');
        }
        if (s.mode !== 'voice') { s.note = 'Read Aloud interrupted.'; return; }
      } finally {
        s.meter?.release();
        await cancelCapture(turn);
        turn.playback?.dispose();
      }
    }
  }

  function start(mode) {
    if (session) return;
    const s = { mode, life: new AbortController(), path: location.pathname, note: '', before: null, meter: null };
    try {
      if (document.hidden) throw new Error('Open this ChatGPT tab to start a session.');
      if (mode === 'voice') {
        if (!emptyComposer()) throw new Error('Open a ChatGPT conversation with a message composer.');
      } else if (mode === 'current') {
        panel.beginTrace('Existing reply test');
        const reply = ui.turns().at(-1);
        if (reply?.role !== 'assistant' || ui.stopGenerating() || !ui.finished(reply)) {
          panel.trace('Finished reply not identified');
          throw new Error('Companion couldn’t identify a finished reply on this page.');
        }
        s.currentReply = reply;
      } else {
        if (!ui.editor() || ui.stopGenerating()) throw new Error('Wait for an available ChatGPT composer, then try again.');
        s.before = ui.baseline();
      }
      // Resume in the user's trusted click, before requesting the session lock.
      s.audio = new AudioContext();
      s.unlocked = s.audio.resume();
      s.unlocked.catch(() => {});
      if (mode === 'voice') s.meter = new VoiceMic.Meter(s.audio);
      session = s;
      panel.show('Paused', 'Starting…', true);
      navigator.locks.request('standard-voice-companion-session', { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Stop the Companion session in your other ChatGPT tab first.');
        await run(s);
      }).catch(error => {
        if (!s.life.signal.aborted) s.note = error.message || 'The session stopped. Check ChatGPT’s controls.';
      }).finally(() => {
        closeAudio(s);
        session = null;
        panel.show('Paused', s.note, false);
      });
    } catch (error) {
      closeAudio(s);
      session = null;
      panel.show('Paused', error.message, false);
    }
  }

  function closeAudio(s) {
    s.meter?.release();
    if (s.audio && s.audio.state !== 'closed') s.audio.close().catch(() => {});
  }

  function stop(message) {
    const s = session;
    if (!s || s.life.signal.aborted) return;
    s.note = message;
    s.life.abort();
    s.meter?.release();
    panel.show('Paused', message || 'Stopping…', true);
  }

  function interrupt() {
    const s = session;
    const turn = s?.turn;
    if (!turn || s.life.signal.aborted || !['reply', 'playback'].includes(turn.phase) || turn.interrupted) return;
    turn.interrupted = true;
    turn.cancel.abort();
    panel.show('Paused', 'Interrupting…', true);
  }

  function routeChanged() {
    const s = session;
    const path = location.pathname;
    if (!s || s.path === path) return;
    const turn = s.turn;
    const created = path.match(/^(.*?)\/(?:c|uc)\/[^/]+\/?$/);
    const initial = s.path.replace(/\/project\/?$/, '').replace(/\/$/, '');
    // Sending the first message assigns the existing new chat a conversation URL.
    if (turn?.submitted && turn.before?.userCount === 0 && created && created[1] === initial) s.path = path;
    else stop('Conversation changed. Choose Start in this chat.');
  }
  window.navigation?.addEventListener('currententrychange', routeChanged);
  window.addEventListener('popstate', routeChanged);
  window.addEventListener('pagehide', () => stop('Session ended.'));
  document.addEventListener('freeze', () => stop('Chrome suspended this tab. Choose Start to resume.'));
  document.addEventListener('play', event => {
    if (!(event.target instanceof HTMLMediaElement)) return;
    audioChanged();
    if (['microphone', 'listening'].includes(session?.turn?.phase)) {
      stop('Playback started. Dictation was cancelled.');
    }
  }, true);

  function manualAction(event) {
    const s = session;
    const el = event.target;
    if (!s || !event.isTrusted || !(el instanceof Element)) return;
    const link = el.closest('a[href]');
    const primary = event.type === 'pointerdown' && event.button === 0;
    if (primary && link && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey &&
        (!link.target || link.target === '_self') && link.origin === location.origin && link.pathname !== location.pathname) {
      stop('Conversation changed. Choose Start in this chat.');
      return;
    }
    const form = ui.composer(s.turn?.form);
    if (!form?.contains(el)) return;
    const button = el.closest('button, [role="button"]');
    if (event.type === 'click') {
      // A trusted click includes keyboard activation. Leave a manual
      // recording/finish/cancel to ChatGPT, including during Stop cleanup.
      if (!button || s.mode !== 'voice') return;
      const recording = ui.recording(form);
      const manualStart = button === ui.dictate(form) &&
        !(s.turn?.phase === 'microphone' && s.turn.ownsCapture && !s.life.signal.aborted);
      if (manualStart || button === recording?.finish || button === recording?.cancel) {
        if (s.turn) s.turn.ownsCapture = false;
        stop('Dictation changed in ChatGPT. Review the composer before restarting.');
      }
      return;
    }
    const isSend = button && button === ui.send(form);
    const submit = primary && isSend ||
      event.type === 'keydown' && event.key === 'Enter' && !event.shiftKey && !event.isComposing &&
      (isSend || ui.editor()?.contains(el));
    if (s.mode === 'read') {
      if (submit && s.turn) {
        if (s.turn.submitted) { stop('Another message was sent before playback.'); return; }
        Object.assign(s.before, ui.baseline());
        s.turn.submitted = true;
        panel.trace('Send observed');
      }
      return;
    }
    if (submit || ['beforeinput', 'paste', 'drop', 'compositionstart'].includes(event.type) && ui.editor()?.contains(el) &&
        event.inputType !== 'insertFromDictation') {
      stop('Composer edited. Review your draft in ChatGPT.');
    }
  }
  for (const type of ['pointerdown', 'click', 'keydown', 'beforeinput', 'paste', 'drop', 'compositionstart']) {
    document.addEventListener(type, manualAction, true);
  }
  chrome.runtime.onMessage.addListener(message => {
    if (message?.type !== 'svc-audio-change' || typeof message.audible !== 'boolean') return;
    audioChanged();
    audible = message.audible;
    if (audible && ['microphone', 'listening'].includes(session?.turn?.phase)) {
      stop('ChatGPT audio started. Dictation was cancelled.');
    }
  });
})();
