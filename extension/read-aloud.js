const VoiceRead = (() => {
  const ui = VoicePage;
  const menus = () => [...document.querySelectorAll('[role="menu"]')].filter(ui.visible);

  // Chromium can defer a tab's first media load until it is foregrounded.
  // A short audible Start cue establishes playback before dictation opens.
  async function playStartCue(context, unlocked, signal) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const tone = context.createOscillator();
    const gain = context.createGain();
    let output, player;
    try {
      await ui.abortable(unlocked, limit);
      limit.throwIfAborted();
      // Older Chrome can defer the first HTML audio load in a hidden tab
      // even when Web Audio has already played. Route the same Start tone
      // through a temporary audio element while the tab is still visible.
      // This stream contains only the oscillator, never microphone input.
      let destination = context.destination;
      try {
        output = context.createMediaStreamDestination();
        player = new Audio();
        player.srcObject = output.stream;
        await ui.abortable(player.play(), AbortSignal.any([limit, AbortSignal.timeout(1200)]));
        destination = output;
      } catch {
        limit.throwIfAborted(); // Fall back to the original Web Audio output.
      }
      limit.throwIfAborted();
      const now = context.currentTime;
      tone.frequency.value = 523.25;
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(0.12, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      tone.connect(gain).connect(destination);
      const ended = new Promise(resolve => { tone.onended = resolve; });
      tone.start(now);
      tone.stop(now + 0.17);
      await ui.abortable(ended, limit);
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new Error('Chrome couldn’t start audio. Return to this chat and choose Start again.');
    } finally {
      tone.disconnect();
      gain.disconnect();
      if (player) {
        player.pause();
        player.srcObject = null;
      }
      output?.stream.getTracks().forEach(track => track.stop());
    }
  }

  async function openMenu(trigger, signal) {
    const previous = new Set(menus());
    if (previous.size && trigger.getAttribute('aria-expanded') !== 'true') {
      throw new Error('Close the open menu, then try again.');
    }
    const find = () => {
      const id = trigger.getAttribute('aria-controls');
      const owned = id && document.getElementById(id);
      if (owned && ui.visible(owned)) return owned;
      const fresh = menus().filter(menu => !previous.has(menu));
      return fresh.length === 1 ? fresh[0] : null;
    };
    if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    try {
      if (!find()) await ui.delay(120, signal);
      if (!find() && trigger.getAttribute('aria-haspopup') === 'menu' && trigger.getAttribute('aria-expanded') !== 'true') {
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      }
      return await ui.until(find, signal, 1500, 'Couldn’t identify this reply’s actions menu.');
    } catch (error) {
      closeMenu(find());
      throw error;
    }
  }

  function closeMenu(menu) {
    if (ui.visible(menu)) menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  }

  function transport(turn, menu, clicked) {
    const area = turn && ui.actions(turn);
    const player = ui.player();
    const toggle = ui.visible(clicked) && (area?.contains(clicked) || player?.contains(clicked)) ? clicked : null;
    const reader = ui.read(area) || ui.read(menu);
    const pressed = reader?.getAttribute('aria-pressed') === 'true';
    const stop = ui.stopRead(area) || ui.stopRead(menu) || ui.stopRead(player) ||
      ui.control(player, ['stop', 'pause']) ||
      (pressed && reader) ||
      (toggle && ['stop', 'pause'].includes(ui.name(toggle)) ? toggle : null);
    return { stop, idle: !pressed && reader, area, player };
  }

  function activeOnPage() {
    if (ui.playingMedia()) return true;
    const player = ui.player();
    if (ui.stopRead(player) || ui.control(player, ['stop', 'pause'])) return true;
    return ui.readerActive();
  }

  class Playback {
    constructor(reply) {
      this.key = reply.key;
      this.reply = reply;
      this.events = new AbortController();
      this.media = null;
      this.mediaEnded = false;
      this.started = false;
      this.menu = null;
      this.usedMenu = false;
      this.clicked = null;
      this.sent = false;
      this.mediaError = false;
    }

    get turn() {
      if (!this.reply?.root.isConnected) this.reply = ui.locate(this.key);
      return this.reply;
    }

    async reopenMenu(signal) {
      if (!this.usedMenu || ui.visible(this.menu) || menus().length) return;
      const trigger = this.turn && ui.more(this.turn);
      if (trigger) this.menu = await openMenu(trigger, signal);
    }

    observeMedia() {
      const owned = el => this.sent && el instanceof HTMLAudioElement &&
        (this.turn?.root.contains(el) || el.closest(ui.nativePlayer)) &&
        !el.closest('pre, code, .markdown, [data-message-content]');
      // A source can fail before dispatching its first play event.
      document.addEventListener('error', event => {
        if (!this.media && owned(event.target)) this.mediaError = true;
      }, { capture: true, signal: this.events.signal });
      const capture = event => {
        const el = event.target;
        // Only the reply or an identified native reader can own this end signal.
        if (!owned(el)) return;
        if (el !== this.media) {
          this.media = el;
          el.addEventListener('ended', () => { if (el === this.media) this.mediaEnded = true; }, { signal: this.events.signal });
          el.addEventListener('error', () => { if (el === this.media) this.mediaError = true; }, { signal: this.events.signal });
        }
        this.started = true;
        this.mediaEnded = false;
      };
      for (const type of ['play', 'playing']) {
        document.addEventListener(type, capture, { capture: true, signal: this.events.signal });
      }
    }

    sample() {
      const state = transport(this.turn, this.menu, this.clicked);
      if (state.stop) {
        this.activeControl = state.stop;
        this.activeSurface = null;
        if (!state.idle && state.area?.contains(state.stop)) this.activeSurface = 'reply';
        if (!state.idle && this.menu?.contains(state.stop)) this.activeSurface = 'menu';
        this.started = true;
      }
      // A permanent Read Aloud button next to a separate, disappearing player
      // is not an idle transition. Require the same toggle or action surface.
      state.returnedToIdle = Boolean(!state.stop && state.idle && (state.idle === this.activeControl ||
        this.activeSurface === 'reply' && state.area?.contains(state.idle) ||
        this.activeSurface === 'menu' && this.menu?.contains(state.idle)));
      return state;
    }

    async activate(signal) {
      const find = () => {
        // A toolbar can mount beside a still-connected message body. Resolve
        // the same message again so its newly mounted controls are in scope.
        this.reply = ui.locate(this.key) || this.turn;
        const turn = this.turn;
        return turn && (ui.read(ui.actions(turn)) || ui.more(turn));
      };
      const trigger = await ui.until(find, signal, 8000, 'This reply has no visible Read Aloud action.');
      let action = trigger;
      const turn = this.turn;
      if (!turn) throw new Error('The reply changed before Read Aloud could start.');
      if (trigger === ui.more(turn)) {
        this.menu = await openMenu(trigger, signal);
        this.usedMenu = true;
        action = await ui.until(() => ui.read(this.menu), signal, 2000, 'This reply’s menu has no Read Aloud action.');
      }
      signal.throwIfAborted();
      const latest = ui.turns().at(-1);
      if (latest?.role !== 'assistant' || (latest.key !== this.key && latest.root !== turn.root) ||
          ui.stopGenerating() || !ui.finished(latest) || !ui.visible(action) ||
          action.matches(':disabled, [aria-disabled="true"]')) {
        throw new Error('The conversation changed before Read Aloud could start.');
      }
      if (activeOnPage()) throw new Error('Playback already started. Choose Start after it finishes.');
      this.clicked = action;
      this.observeMedia();
      this.sent = true;
      action.click();
      this.sample();
    }

    async waitForEnd(signal, onStart, isAudible) {
      const began = performance.now();
      let announced = false;
      let checkedMenu = false;
      let checkedClosedMenu = false;
      let missingEndSince = 0;
      let progress = null;
      while (performance.now() - began < 1800000) {
        signal.throwIfAborted();
        const state = this.sample();
        if (this.mediaError) throw new Error('Read Aloud encountered an audio error. Choose Start to try again.');
        if ((this.started || isAudible()) && !announced) {
          onStart();
          announced = true;
        }
        // Once we have observed the reply's own audio, pausing or buffering
        // cannot become a completion just because its toolbar looks idle.
        const complete = this.media ? this.mediaEnded || this.media.ended : state.returnedToIdle;
        if (!state.stop && complete) return;
        // A play event can precede a stalled load. A silent passage still
        // advances the media clock. Leave deliberate pauses alone and
        // never treat a motionless player as a successful end.
        if (this.media && (!this.media.paused || complete)) {
          const position = this.media.currentTime;
          if (!progress || this.media !== progress.media || position !== progress.position) {
            progress = { media: this.media, position, at: performance.now() };
          } else if (performance.now() - progress.at >= 20000) {
            throw new Error('Read Aloud stalled. Check playback in ChatGPT before choosing Start.');
          }
        } else progress = null;
        const elapsed = performance.now() - began;
        // Menu-only readers sometimes expose the Stop action only while this menu is open.
        if (this.usedMenu && !checkedMenu && !this.started && elapsed > 900) {
          checkedMenu = true;
          await this.reopenMenu(signal);
          if (!this.sample().stop) closeMenu(this.menu);
        }
        if (this.activeSurface === 'menu' && !ui.visible(this.menu) && !checkedClosedMenu) {
          checkedClosedMenu = true;
          await this.reopenMenu(signal);
        }
        if (!this.started && elapsed > 10000) {
          throw new Error(announced ? 'Playback controls are unavailable. Choose Start after the audio finishes.' :
            'Couldn’t confirm Read Aloud started. Try the native action on this reply.');
        }
        // A lost toggle, a buffering pause, or Chrome’s speaker indicator going
        // quiet cannot prove completion. Keep the microphone closed.
        if (this.started && !state.stop && (!this.media || this.media.paused) && !complete && !isAudible()) {
          missingEndSince ||= performance.now();
          if (performance.now() - missingEndSince > 5000) {
            throw new Error('Playback end is unclear. Choose Start after the audio finishes.');
          }
        } else missingEndSince = 0;
        await ui.waitForChange(120, signal, this.media);
      }
      throw new Error('Choose Start when Read Aloud has finished.');
    }

    async stop(signal) {
      if (!this.sent) return true;
      signal.throwIfAborted();
      let state = this.sample();
      if (!state.stop && !this.media && this.usedMenu && !ui.visible(this.menu)) {
        await this.reopenMenu(signal);
        state = this.sample();
      }
      // A click may already be in flight, with no player to stop yet. Never
      // click Play a second time or assume a missing control means silence.
      if (!this.started && !state.stop && !this.media) {
        try {
          state = await ui.until(() => {
            const current = this.sample();
            return current.stop || this.media ? current : null;
          }, signal, 2000, 'Playback did not appear.');
        } catch { return false; }
      }
      signal.throwIfAborted();
      if (state.stop) {
        state.stop.click();
        if (this.activeSurface === 'menu') await this.reopenMenu(signal);
        try {
          await ui.until(() => {
            const current = this.sample();
            if (current.stop || (this.media && !this.media.paused && !this.media.ended)) return false;
            const resumed = ['resume', 'resume playback', 'resume reading aloud', 'resume read aloud'];
            return current.returnedToIdle || this.media?.paused || ui.control(current.player, resumed) ||
              (this.turn && ui.control(ui.actions(this.turn), resumed)) || ui.control(this.menu, resumed);
          }, signal, 2500, 'Playback did not confirm the interruption.');
          return true;
        } catch { return false; }
      }
      if (this.media) {
        this.media.pause();
        return this.media.paused;
      }
      return state.returnedToIdle;
    }

    dispose() {
      this.events.abort();
      closeMenu(this.menu);
    }
  }
  return { Playback, activeOnPage, playStartCue };
})();
