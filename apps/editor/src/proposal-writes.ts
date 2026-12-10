// A choice on a candidate is written when its Undo window closes, often as the queue is left. The ledger or the queue opened
// next reads the files: it waits for those writes to settle first, so it never shows the state from before the choice.
const inFlight = new Set<Promise<unknown>>();

export function trackProposalWrite<T>(write: Promise<T>): Promise<T> {
  const settled = write.then(() => {}, () => {});
  inFlight.add(settled);
  void settled.then(() => inFlight.delete(settled));
  return write;
}

export function afterProposalWrites(): Promise<void> {
  return Promise.all(inFlight).then(() => {});
}
