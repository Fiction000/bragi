// Ends a child process and resolves only once it has exited, so the folder it was using can be removed without it still writing there.
export function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => { child.once('exit', () => resolve()); child.kill(); });
}
