// Starting and cancelling an agent run from the editor (⌘K and the Ask card).

/** Tell the server to stop a run no one waits for. keepalive, so it still goes out while the page closes. */
export function cancelAgentRun(url: string) {
  void fetch(url, { method: 'DELETE', headers: { 'content-type': 'application/json' }, keepalive: true }).catch(() => {});
}

/**
 * POST the request that starts a run. It is not aborted when the writer moves on: the server may have started the run
 * already, and only this answer carries the id that stops it. If `stillMine()` is false once the answer is read, that
 * run is cancelled and null comes back: the caller returns without touching its state or its pending run.
 */
export async function startAgentRun(url: string, body: unknown, stillMine: () => boolean, cancelUrl: (id: string) => string) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const opened = await response.json().catch(() => ({}));
  if (!stillMine()) {
    if (response.ok && typeof opened?.id === 'string') cancelAgentRun(cancelUrl(opened.id));
    return null;
  }
  return { response, opened };
}
