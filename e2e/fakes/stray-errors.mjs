// Preloaded into the daemon (BUN_OPTIONS=--preload, see security.spec.ts): makes, on a signal,
// the two stray errors a bug anywhere in it could.
//   SIGUSR1  a promise rejection nobody handles
//   SIGUSR2  an exception nobody catches
process.on('SIGUSR1', () => void Promise.reject(new Error('stray rejection')));
process.on('SIGUSR2', () => {
  throw new Error('stray exception');
});
