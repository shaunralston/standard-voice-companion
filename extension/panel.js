const VoicePanel = (() => {
  const css = `
    :host {
      all: initial; position: fixed; z-index: 2147483646; right: max(16px, env(safe-area-inset-right));
      bottom: max(104px, calc(env(safe-area-inset-bottom) + 86px)); width: min(282px, calc(100vw - 32px));
      color-scheme: light dark; font: 13px/1.42 Inter, system-ui, sans-serif; direction: ltr;
      --surface: #fcfcf9; --ink: #202620; --subtle: #525c54; --line: #d9ded6; --button: #eef1eb;
      --primary: #21493d; --on-primary: #fff; --accent: #397561;
    }
    @media (prefers-color-scheme: dark) {
      :host { --surface: #222723; --ink: #f1f3ec; --subtle: #bcc6bb; --line: #464e46;
        --button: #333b35; --primary: #b5ddbe; --on-primary: #15251a; --accent: #98cfa7; }
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    section { background: var(--surface); color: var(--ink); border: 1px solid var(--line);
      border-radius: 17px; padding: 13px 14px; box-shadow: 0 4px 24px #13251b22; }
    header, .state, .controls, .setting-label { display: flex; align-items: center; gap: 8px; }
    header { justify-content: space-between; }
    h2 { margin: 0; font: 600 13px/1.3 Inter, system-ui, sans-serif; letter-spacing: -.15px; }
    button { font: inherit; color: var(--ink); background: var(--button); border: 1px solid transparent;
      cursor: pointer; border-radius: 8px; line-height: 1.4; padding: 6px 12px; }
    button:hover:enabled { filter: brightness(.94); }
    button:disabled { opacity: .48; cursor: default; }
    button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    button.primary { color: var(--on-primary); background: var(--primary); font-weight: 600; }
    .settings-toggle { background: transparent; color: var(--subtle); font-size: 11px; padding: 4px; }
    .state { margin: 8px 0; font-size: 18px; font-weight: 550; letter-spacing: -.4px; }
    .waves { display: inline-flex; align-items: center; justify-content: center; gap: 2px; height: 20px; width: 23px; }
    .waves i { display: block; width: 3px; height: 5px; border-radius: 2px; background: var(--subtle); }
    [data-state="listening"] .waves i, [data-state="speaking"] .waves i { height: 9px; background: var(--accent); }
    [data-state="listening"] .waves i:nth-child(2n), [data-state="speaking"] .waves i:nth-child(2n) { height: 15px; }
    [data-state="listening"] .waves i:nth-child(3), [data-state="speaking"] .waves i:nth-child(3) { height: 20px; }
    [data-state="thinking"] .waves i { height: 8px; background: var(--accent); }
    @media (prefers-reduced-motion: no-preference) {
      [data-state="speaking"] .waves i { animation: pulse .7s ease-in-out infinite alternate; }
      [data-state="speaking"] .waves i:nth-child(2n) { animation-delay: -.35s; }
      @keyframes pulse { to { transform: scaleY(.45); } }
    }
    .detail { margin: 0 0 10px; color: var(--subtle); font-size: 12px; overflow-wrap: anywhere; }
    .detail:empty { display: none; }
    section { max-height: calc(100dvh - 128px); overflow: auto; }
    .prefs { border-top: 1px solid var(--line); margin-top: 12px; padding-top: 11px; }
    .setting-label { justify-content: space-between; }
    output { color: var(--subtle); font-variant-numeric: tabular-nums; }
    input[type=range] { width: 100%; margin: 7px 0 12px; accent-color: var(--accent); }
    .tests { display: flex; gap: 6px; flex-wrap: wrap; }
    .test { font-size: 12px; padding: 5px 10px; }
    details { margin-top: 10px; color: var(--subtle); font-size: 12px; }
    summary { cursor: pointer; padding: 4px 0; font-weight: 550; color: var(--ink); }
    details[open] summary { margin-bottom: 5px; }
    .version { font-size: 11px; color: var(--subtle); text-align: right; margin: 10px 0 0; }
    .trace { user-select: text; overflow-wrap: anywhere; margin: 6px 0; }
    @media (max-width: 540px) { :host { right: 8px; width: min(254px, calc(100vw - 16px)); } }
    @media (max-height: 480px) { :host { bottom: 8px; } section { max-height: calc(100dvh - 16px); overflow: auto; } }
  `;

  function mount(onStart, onStop, onInterrupt) {
    const make = (tag, parent, text, className) => {
      const el = document.createElement(tag);
      if (text) el.textContent = text;
      if (className) el.className = className;
      parent.append(el);
      return el;
    };
    const host = document.createElement('div');
    host.id = 'standard-voice-companion';
    const root = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    const panel = make('section', root);
    panel.setAttribute('aria-label', 'Standard Voice Companion');
    const head = make('header', panel);
    make('h2', head, 'Standard Voice Companion').title = 'Version ' + chrome.runtime.getManifest().version;
    const settings = make('button', head, 'Settings', 'settings-toggle');
    settings.setAttribute('aria-expanded', 'false');
    settings.setAttribute('aria-controls', 'preferences');
    const status = make('div', panel);
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    const state = make('div', status, '', 'state');
    const waves = make('span', state, '', 'waves');
    waves.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 5; i++) make('i', waves);
    const label = make('span', state, 'Paused');
    const detail = make('p', status, '', 'detail');
    const row = make('div', panel, '', 'controls');
    const primary = make('button', row, 'Start', 'primary');
    const interrupt = make('button', row, 'Interrupt');
    make('p', panel, 'Clear any real draft before Start. Dictation sends automatically.', 'detail');
    const prefs = make('div', panel, '', 'prefs');
    prefs.id = 'preferences';
    prefs.hidden = true;
    const setting = make('div', prefs, '', 'setting-label');
    make('label', setting, 'Silence after speech').htmlFor = 'silence';
    const output = make('output', setting);
    output.htmlFor = 'silence';
    const range = make('input', prefs);
    Object.assign(range, { type: 'range', id: 'silence', min: '500', max: '4000', step: '100' });
    const advanced = make('details', prefs);
    make('summary', advanced, 'Advanced Settings');
    const tests = make('div', advanced, '', 'tests');
    const current = make('button', tests, 'Read this reply', 'test');
    current.title = 'Test automatic playback of the latest finished reply';
    const test = make('button', tests, 'Read next reply', 'test');
    test.title = 'Test native Read Aloud with a typed message';
    const details = make('details', prefs);
    make('summary', details, 'Diagnostics');
    const check = make('button', details, 'Check message box', 'test');
    check.onclick = event => {
      if (!event.isTrusted || active) return;
      const report = VoicePage.inspectBox();
      trace(report);
      show('Paused', report, false);
    };
    const version = 'v' + chrome.runtime.getManifest().version;
    make('p', prefs, 'Version ' + chrome.runtime.getManifest().version, 'version');
    const log = make('p', details, 'No activity yet.', 'trace');
    const copy = make('button', details, 'Copy details', 'test');
    let stages = [];
    function trace(stage) {
      if (stages.at(-1) === stage) return;
      if (stages.length >= 32) stages.shift();
      stages.push(stage);
      log.textContent = version + ' · ' + stages.join(' → ');
      copy.textContent = 'Copy details';
    }
    function beginTrace(stage) {
      stages = [];
      trace(stage);
    }
    copy.onclick = async event => {
      if (!event.isTrusted) return;
      try {
        await navigator.clipboard.writeText(log.textContent);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Select the details to copy';
        const selection = window.getSelection();
        const contents = document.createRange();
        contents.selectNodeContents(log);
        selection.removeAllRanges();
        selection.addRange(contents);
      }
    };
    let active = false;
    let changed = false;
    function setDelay(value) {
      const valid = Number.isFinite(value) ? Math.min(4000, Math.max(500, Math.round(value / 100) * 100)) : 1200;
      range.value = String(valid);
      output.textContent = (valid / 1000).toFixed(1) + ' s';
      range.setAttribute('aria-valuetext', (valid / 1000).toFixed(1) + ' seconds');
    }
    setDelay(1200);
    chrome.storage.local.get('silenceMs').then(saved => { if (!changed) setDelay(saved.silenceMs); }).catch(() => {});
    range.oninput = () => { changed = true; setDelay(range.valueAsNumber); };
    range.onchange = () => { chrome.storage.local.set({ silenceMs: range.valueAsNumber }).catch(() => {}); };
    settings.onclick = () => {
      prefs.hidden = !prefs.hidden;
      settings.setAttribute('aria-expanded', String(!prefs.hidden));
    };
    primary.onclick = event => {
      if (!event.isTrusted) return;
      if (active) onStop();
      else onStart('voice', true);
    };
    interrupt.onclick = event => { if (event.isTrusted) onInterrupt(); };
    test.onclick = event => { if (event.isTrusted) onStart('read'); };
    current.onclick = event => { if (event.isTrusted) onStart('current'); };
    interrupt.disabled = true;
    (document.body || document.documentElement).append(host);

    function show(stateName, message, running, canInterrupt = false) {
      active = running;
      panel.dataset.state = stateName.toLowerCase();
      label.textContent = stateName;
      detail.textContent = message;
      primary.textContent = running ? 'Stop' : 'Start';
      primary.title = running ? 'End this session' : 'Start a voice session that continues when you switch apps';
      check.disabled = running;
      test.disabled = running;
      current.disabled = running;
      interrupt.disabled = !canInterrupt;
    }
    show('Paused', '', false);
    return { show, trace, beginTrace, getSilenceMs: () => range.valueAsNumber };
  }
  return { mount };
})();
