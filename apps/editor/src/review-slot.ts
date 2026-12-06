// A review card lives inside the editor (a ProseMirror widget), but React draws it. The host element is created once per key
// and handed to both: the widget puts it in the document, and the review panel portals the cards into it.
const hosts = new Map<string, HTMLElement>();

export const reviewHost = (key: string): HTMLElement => {
  let host = hosts.get(key);
  if (!host) {
    host = document.createElement('div');
    host.className = 'review-slot';
    host.contentEditable = 'false';
    host.dataset.slot = key;
    hosts.set(key, host);
  }
  return host;
};

export const releaseReviewHost = (key: string) => { hosts.get(key)?.remove(); hosts.delete(key); };
