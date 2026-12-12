// A run opened from the list lives at /r/<key>/; its API is under the same prefix. Opened with --run it is at /.
export let apiBase = location.pathname.match(/^\/r\/[A-Za-z0-9_-]+/)?.[0] ?? '';
export const updateApiBase = (pathname = location.pathname) => {
  apiBase = pathname.match(/^\/r\/[A-Za-z0-9_-]+/)?.[0] ?? '';
};
// The open editor registers this so a navigation can ask before leaving unsaved changes. It answers at once: true when
// leaving is safe now; false when it is asking instead, and then it calls `proceed` only if the writer chooses to leave.
export type ConfirmLeave = (proceed: () => void, nextHash?: string) => boolean;
export let confirmLeave: ConfirmLeave | undefined;
export const setConfirmLeave = (fn?: ConfirmLeave) => { confirmLeave = fn; };
