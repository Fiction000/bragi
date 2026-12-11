// Work a burst of changes needs done once: `touch` on each change; it runs after `pause` ms without one (when `ready`
// says so then, else at the next touch or flush), or at once on `flush`. `forget` drops what is waiting.
export function idleWriter({ run, pause, ready = () => true, timers = globalThis }) {
  let timer;
  let pending = false;
  const writer = {
    get pending() { return pending; },
    touch() {
      pending = true;
      timers.clearTimeout(timer);
      timer = timers.setTimeout(() => { timer = undefined; if (ready()) writer.flush(); }, pause);
    },
    flush() {
      timers.clearTimeout(timer);
      timer = undefined;
      if (!pending) return false;
      pending = false;
      run();
      return true;
    },
    forget() {
      timers.clearTimeout(timer);
      timer = undefined;
      pending = false;
    },
  };
  return writer;
}
