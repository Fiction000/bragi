// Bragi LP progressive enhancement (cookieless, zero telemetry, zero dependencies).
(() => {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  /* ---------- 1. Proofread specimen ---------- */
  const specimen = document.querySelector('.pf');
  if (specimen) {
    let timers = [];
    const clearTimers = () => {
      timers.forEach(clearTimeout);
      timers = [];
    };
    const playSpecimen = () => {
      clearTimers();
      specimen.dataset.s = '0';
      timers = [
        setTimeout(() => { specimen.dataset.s = '1'; }, 1100),
        setTimeout(() => { specimen.dataset.s = '2'; }, 3600),
      ];
    };

    if (!reducedMotion.matches) {
      playSpecimen();
    }

    specimen.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-a]');
      if (!btn) return;
      const action = btn.dataset.a;
      if (action === 'edit') {
        clearTimers();
        if (specimen.dataset.s === '0') specimen.dataset.s = '1';
      } else if (action === 'add') {
        clearTimers();
        specimen.dataset.s = '2';
      } else if (action === 'again') {
        if (reducedMotion.matches) {
          clearTimers();
          specimen.dataset.s = '0';
          timers = [
            setTimeout(() => { specimen.dataset.s = '1'; }, 600),
            setTimeout(() => { specimen.dataset.s = '2'; }, 1600),
          ];
        } else {
          playSpecimen();
        }
      }
    });
  }

  /* ---------- 2. Real screenshot showcase ---------- */
  const showcase = document.querySelector('[data-showcase]');
  if (showcase) {
    const panels = [...showcase.querySelectorAll('.sc-panel')];
    const sceneButtons = [...showcase.querySelectorAll('[data-scene]')];
    const playBtn = showcase.querySelector('[data-a="play"]');
    const titleStep = showcase.querySelector('.wt-step');
    let current = 1;
    let intervalId = null;

    const showScene = (index) => {
      current = index;
      panels.forEach((panel, i) => {
        panel.hidden = i !== index;
      });
      sceneButtons.forEach((btn, i) => {
        btn.setAttribute('aria-pressed', String(i === index));
      });
      const activeBtn = sceneButtons[index];
      if (titleStep && activeBtn) {
        titleStep.textContent = activeBtn.textContent.trim();
      }
    };

    const setPlayLabel = (running) => {
      if (!playBtn) return;
      playBtn.textContent = running ? playBtn.dataset.pause : playBtn.dataset.play;
    };

    const stopLoop = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
      setPlayLabel(false);
    };

    const startLoop = () => {
      stopLoop();
      intervalId = setInterval(() => {
        showScene((current + 1) % panels.length);
      }, 6600);
      setPlayLabel(true);
    };

    showScene(1);
    if (!reducedMotion.matches) {
      startLoop();
    } else {
      setPlayLabel(false);
    }

    showcase.addEventListener('click', (event) => {
      const sceneBtn = event.target.closest('[data-scene]');
      if (sceneBtn) {
        stopLoop();
        showScene(Number(sceneBtn.dataset.scene));
        return;
      }
      if (event.target.closest('[data-a="play"]')) {
        if (intervalId !== null) {
          stopLoop();
        } else {
          showScene((current + 1) % panels.length);
          startLoop();
        }
      }
    });

    reducedMotion.addEventListener('change', (event) => {
      if (event.matches) stopLoop();
    });
  }

  /* ---------- 3. Mobile "Copy the link for your Mac" (Invoker Commands + fallback) ---------- */
  const copyTimers = new WeakMap();
  let lastAnnouncement = '';

  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const field = Object.assign(document.createElement('textarea'), { value: text });
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy');
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  function reportCopy(button, ok) {
    const status = button.closest('.cta-wrap')?.querySelector('.copy-status');
    if (!status) return;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute('data-copy-state');

    let message = ok ? button.dataset.copied : button.dataset.failed;
    if (!message) return;
    if (message === lastAnnouncement) message += '\u00A0';
    lastAnnouncement = message;

    status.textContent = '';
    status.classList.remove('is-visible');
    void button.offsetWidth;
    button.setAttribute('data-copy-state', ok ? 'copied' : 'failed');
    requestAnimationFrame(() => {
      status.textContent = message;
      status.classList.add('is-visible');
    });

    copyTimers.set(
      button,
      setTimeout(() => {
        button.removeAttribute('data-copy-state');
        status.classList.remove('is-visible');
        status.textContent = '';
      }, 2600),
    );
  }

  async function runCopy(button, target) {
    const text = target?.textContent?.trim();
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        throw new Error('Copy failed');
      }
      reportCopy(button, true);
    } catch {
      try {
        if (!legacyCopy(text)) throw new Error('Copy failed');
        reportCopy(button, true);
      } catch {
        reportCopy(button, false);
      }
    }
  }

  if ('CommandEvent' in window) {
    document.addEventListener(
      'command',
      (event) => {
        if (event.command === '--copy') {
          runCopy(event.source, event.target);
        }
      },
      true,
    );
  } else {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const button = event.target.closest('button[command="--copy"]');
      if (!button) return;
      const target = document.getElementById(button.getAttribute('commandfor'));
      if (target) runCopy(button, target);
    });
  }
})();
