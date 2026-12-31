(() => {
  const ui = VoicePage;
  if (window.top !== window || document.getElementById('standard-voice-companion')) return;
  let session = null;
  let audible = false;
  const panel = VoicePanel.mount(start, () => stop(''), interrupt);

  async function checkAudio(signal) {
    signal.throwIfAborted();
    const state = await chrome.runtime.sendMessage({ type: 'svc-audio-check' });
    signal.throwIfAborted();
    if (typeof state?.audible !== 'boolean') throw new Error('Couldn’t check tab audio. Reload this ChatGPT tab.');
    audible = state.audible;
    return audible || VoiceRead.activeOnPage();
  }

  async function waitForQuiet(signal) {
    const deadline = performance.now() + 12000;
    let quietSince = null;
    while (true) {
      if (await checkAudio(signal)) quietSince = null;
      else quietSince ??= performance.now();
      if (quietSince !== null && performance.now() - quietSince >= 850) return;
      if (performance.now() >= deadline) throw new Error('Finish or stop playback in your ChatGPT tabs, then choose Start.');
      await ui.delay(220, signal);
    }
  }

  function readyComposer(s, turn) {
    const form = ui.composer();
    if (!form || !ui.editor()) throw new Error(ui.composerIssue());
    if (ui.stopGenerating()) throw new Error('Wait for the current response to finish, then choose Start.');
    const raw = ui.rawDraft(ui.editor());
    if (ui.hasAttachment(form)) throw new Error(ui.inspectBox(form));
    if (turn.initial !== undefined && raw && turn.initial !== raw) {
      throw new Error('Message box changed. Check it before restarting.');
    }
    if (raw && ui.draft()) {
      if (!s.gray || !ui.canTrySuggestion(form) ||
          (s.confirmed !== undefined && raw !== s.confirmed) ||
          (turn.initial !== undefined && raw !== turn.initial)) {
        throw new Error(s.confirmed !== undefined && raw !== s.confirmed ? 'Message box changed. Review before restarting.' : ui.inspectBox(form));
      }
      panel.trace('Gray suggestion mode checked controls');
    }
    else if (raw) panel.trace('Gray suggestion detected automatically');
    turn.initial ??= raw;
    if (!ui.dictate(form)) throw new Error('ChatGPT’s native dictation button is unavailable in this composer.');
    return form;
  }

  async function transcript(turn, signal) {
    let last = '';
    let since = 0;
    return ui.until(() => {
      const form = ui.composer(turn.form);
      const rec = ui.recording(form);
      if (rec || !ui.editor() || form?.matches('[aria-busy="true"]') ||
          [...(form?.querySelectorAll('[aria-busy="true"], [role="progressbar"]') || [])].some(ui.visible)) return null;
      if (ui.hasAttachment(form)) throw new Error('Review the attachment in your draft before sending.');
      const text = ui.draft();
      if (turn.hint && text && ui.retainsOriginal(turn.hint, text)) {
        if (!ui.send(form)) { last = ''; return null; }
        throw new Error('Suggestion still present. Review the message before sending.');
      }
      if (last !== text) { last = text; since = performance.now(); }
      return text && ui.send(form) && performance.now() - since >= 500 ? text : null;
    }, signal, 45000, 'ChatGPT didn’t return a sendable transcript. Check the composer before restarting.');
  }

  async function waitForComposer(s, turn, signal) {
    const deadline = performance.now() + 8000;
    while (true) {
      signal.throwIfAborted();
      const form = ui.composer();
      if (form && ui.editor() && ui.dictate(form) && !ui.stopGenerating()) {
        const el = ui.editor();
        if (ui.rawDraft(el) && !ui.send(form) && !ui.hasAttachment(form)) {
          if (ui.suggestionOnly(el, form)) panel.trace('Gray suggestion detected automatically');
          else if (!document.hidden && document.activeElement !== el) {
            panel.trace('Rechecking after focus');
            el.focus({ preventScroll: true });
            await ui.delay(300, signal);
            signal.throwIfAborted();
          }
        }
        return readyComposer(s, turn);
      }
      if (performance.now() >= deadline) return readyComposer(s, turn);
      await ui.delay(200, signal);
    }
  }

  async function dictate(s, turn, signal) {
    panel.trace('Checking composer');
    panel.show('Preparing', 'Waiting for the message box…', true);
    await waitForComposer(s, turn, signal);
    panel.trace('Composer ready');
    panel.show('Preparing', 'Checking for playback…', true);
    await waitForQuiet(signal);
    panel.trace('Audio quiet');
    turn.phase = 'microphone';
    panel.show('Preparing', 'Waiting for microphone access…', true);
    await s.meter.open(signal);
    panel.trace("Microphone opened");
    if (await checkAudio(signal)) throw new Error('Playback started. Choose Start after it finishes.');
    turn.form = readyComposer(s, turn);
    turn.hint = ui.rawDraft(ui.editor()) || turn.initial || s.confirmed || '';
    delete s.confirmed;
    turn.ownsCapture = true;
    const button = ui.dictate(turn.form);
    button.click();
    panel.trace('Dictate clicked');
    panel.show('Preparing', 'Starting dictation. If prompted, use ChatGPT’s microphone control.', true);
    const currentRecording = () => ui.recording(ui.composer(turn.form));
    await ui.until(currentRecording, signal, 12000, 'Couldn’t confirm native dictation. Check ChatGPT’s microphone controls.');
    panel.trace('Listening');
    turn.phase = 'listening';
    panel.show('Listening', '', true);
    await s.meter.waitForSilence(panel.getSilenceMs, () => {
      if (audible || VoiceRead.activeOnPage()) throw new Error('Playback started. Dictation was cancelled.');
      if (!currentRecording()) throw new Error('Dictation changed in ChatGPT. Review the composer before restarting.');
    }, signal, () => {
      panel.trace("Speech detected");
      panel.show("Listening", "Speech detected. Pause to send.", true);
    });
    // Drop every meter track before either transcription or response playback.
    s.meter.release();
    if (await checkAudio(signal)) throw new Error('Playback started. Dictation was cancelled.');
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
    if (!send || ui.retainsOriginal(turn.hint, ui.rawDraft(ui.editor())) || ui.draft() !== turn.expected || ui.hasAttachment(form) || ui.stopGenerating()) {
      throw new Error('The draft changed. Review it in ChatGPT before sending.');
    }
    turn.before = ui.baseline();
    turn.submitted = true;
    turn.phase = 'reply';
    panel.trace('Send clicked');
    turn.sentAt = performance.now();
    send.click();
  }

  async function cancelCapture(turn) {
    if (!turn.ownsCapture) return;
    const cancel = () => {
      const form = ui.composer(turn.form);
      const capture = ui.recording(form);
      return capture?.cancel || ui.control(form, ['cancel dictation', 'discard dictation', 'cancel recording']) ||
        (!turn.finishing && capture?.finish);
    };
    let button = cancel();
    if (!button && !turn.finishing) {
      // Stop may race ChatGPT replacing its composer after the start click.
      try { button = await ui.until(cancel, AbortSignal.timeout(1600), 1400, ''); } catch { /* already closed */ }
    }
    if (button) button.click();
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
      routeVersion: () => turn.routeVersion || 0,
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
    let cycle = 0;
    while (!s.life.signal.aborted) {
      if (s.mode === "voice") panel.trace("Turn " + (++cycle));
      const turn = { phase: 'setup', interrupted: false, cancel: new AbortController() };
      s.turn = turn;
      const signal = AbortSignal.any([s.life.signal, turn.cancel.signal]);
      try {
        if (firstTurn) {
          firstTurn = false;
          await VoiceRead.playStartCue(s.audio, s.unlocked, signal);
          if (s.mode !== 'voice') {
            await s.audio.close();
            await waitForQuiet(signal);
          }
        }
        const reply = await responseFor(s, turn, signal);
        signal.throwIfAborted();
        if (turn.routeVersion) {
          const list = ui.turns();
          if (list.filter(t => t.role === 'user').length !== 1 ||
              !ui.newUser(list, turn.before, turn.expected) || !ui.sameTurn(reply, list.at(-1))) {
            throw new Error('Couldn’t verify your first message in this chat. Choose Start here.');
          }
          panel.trace('First message verified');
        }
        turn.phase = 'verified';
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
        if (s.mode !== 'voice') { s.note = 'Playback test complete. Choose Start for hands-free conversation.'; return; }
        panel.trace('Restarting listening');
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

  function start(mode, gray = false) {
    if (session) return;
    const s = { mode, gray, life: new AbortController(), path: location.pathname, note: '', before: null, meter: null };
    try {
      if (document.hidden) throw new Error('Open this ChatGPT tab to start a session.');
      if (mode === 'voice') {
        panel.beginTrace(gray ? 'Start pressed (compatibility)' : 'Start pressed (automatic)');
        if (gray) s.confirmed = ui.rawDraft(ui.editor());
      }
      else if (mode === 'current') {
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
      panel.show('Preparing', 'Starting…', true);
      navigator.locks.request('standard-voice-companion-session', { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Stop the Companion session in your other ChatGPT tab first.');
        await run(s);
      }).catch(error => {
        if (!s.life.signal.aborted) s.note = error.message || 'The session stopped. Check ChatGPT’s controls.';
      }).finally(() => {
        closeAudio(s);
        session = null;
        if (s.note) panel.trace(s.note);
        panel.show('Paused', s.note, false);
      });
    } catch (error) {
      closeAudio(s);
      session = null;
      panel.trace(error.message);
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

  function routeChanged(event) {
    const s = session;
    const path = location.pathname;
    if (!s || s.life.signal.aborted || s.path === path) return;
    const turn = s.turn;
    const conversation = /\/(c|uc)\/[^/]+\/?$/;
    const from = s.path.match(conversation);
    const to = path.match(conversation);
    const back = event?.type === 'popstate' || event?.navigationType === 'traverse';
    if (!back && s.path.replace(/\/$/, '') === path.replace(/\/$/, '')) {
      s.path = path;
      return;
    }
    // First send may assign a temporary URL before the final conversation ID.
    // Require a fresh transcript match after each handoff, before any playback.
    const first = turn?.submitted && turn.phase === 'reply' && turn.before?.userCount === 0;
    const initial = !from && /^\/(?:g\/[^/]+(?:\/project)?\/?)?$/.test(s.path);
    const settling = turn?.routeVersion === 1 && from &&
      (from[1] === 'uc' || event?.navigationType === 'replace' || performance.now() - turn.sentAt < 10000);
    if (!back && first && to && (initial || settling) &&
        turn.expected && performance.now() - turn.sentAt < 60000) {
      turn.routeVersion = (turn.routeVersion || 0) + 1;
      panel.trace(turn.routeVersion === 1 ? 'New chat URL assigned' : 'New chat URL updated');
      s.path = path;
      return;
    }
    if (!back && first && s.mode === 'read' && initial && to && path.slice(0,to.index) === s.path.replace(/\/project\/?$/, '').replace(/\/$/, '')) {
      s.path = path;
      return;
    }
    panel.trace('Route ' + (from?.[1] || 'page') + ' to ' + (to?.[1] || 'page'));
    stop('Conversation changed. Choose Start in this chat.');
  }
  window.navigation?.addEventListener('currententrychange', routeChanged);
  window.addEventListener('popstate', routeChanged);
  window.addEventListener('pagehide', () => stop('Session ended.'));
  document.addEventListener('freeze', () => stop('Chrome suspended this tab. Choose Start to resume.'));
  document.addEventListener('play', event => {
    if (event.target instanceof HTMLMediaElement && ['microphone', 'listening'].includes(session?.turn?.phase)) {
      stop('Playback started. Dictation was cancelled.');
    }
  }, true);

  function manualAction(event) {
    const s = session;
    const el = event.target;
    if (!s || !event.isTrusted || !(el instanceof Element)) return;
    const link = el.closest('a[href]');
    if ((event.type === 'pointerdown' || (event.type === 'keydown' && event.key === 'Enter')) && link && link.origin === location.origin && link.pathname !== location.pathname) {
      stop('Conversation changed. Choose Start in this chat.');
      return;
    }
    const form = ui.composer(s.turn?.form);
    if (!form?.contains(el)) return;
    const button = el.closest('button');
    const submit = button && button === ui.send(form) && event.type === 'pointerdown' ||
      event.type === 'keydown' && event.key === 'Enter' && !event.shiftKey && !event.isComposing;
    if (s.mode === 'read') {
      if (submit && s.turn) {
        if (s.turn.submitted) { stop('Another message was sent before playback.'); return; }
        Object.assign(s.before, ui.baseline());
        s.turn.submitted = true;
        panel.trace('Send observed');
      }
      return;
    }
    if (submit || ['beforeinput', 'paste', 'drop', 'compositionstart'].includes(event.type) && el === ui.editor() &&
        event.inputType !== 'insertFromDictation') {
      stop('Composer edited. Review your draft in ChatGPT.');
    }
  }
  for (const type of ['pointerdown', 'keydown', 'beforeinput', 'paste', 'drop', 'compositionstart']) {
    document.addEventListener(type, manualAction, true);
  }
  chrome.runtime.onMessage.addListener(message => {
    if (message?.type !== 'svc-audio-change') return;
    audible = message.audible;
    if (audible && ['microphone', 'listening'].includes(session?.turn?.phase)) {
      stop('ChatGPT audio started. Dictation was cancelled.');
    }
  });
})();
