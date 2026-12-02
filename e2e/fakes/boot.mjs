// What every fake agent does first when it is started for a chat (see README.md,
// "Every fake"). Not for `--version` and the like. Dependency-free; bun or node.
import fs from 'node:fs';
import path from 'node:path';

/** `name` is what the fake calls itself on stderr. */
export function boot(name) {
  // A chat folder that holds a file `fail-start`: an agent that cannot start.
  if (fs.existsSync(path.join(process.cwd(), 'fail-start'))) {
    fs.writeSync(2, `${name}: cannot start (scripted)\n`);
    process.exit(1);
  }
  // FAKE_ARGV: a folder where each agent process leaves how it was started (folder and arguments).
  const argv = process.env.FAKE_ARGV;
  if (argv) {
    try {
      fs.mkdirSync(argv, { recursive: true });
      const started = { cwd: process.cwd(), argv: process.argv.slice(2) };
      fs.writeFileSync(path.join(argv, `${process.pid}.json`), JSON.stringify(started));
    } catch {
      // no record then
    }
  }
  // FAKE_PIDS: a folder where each agent process leaves its pid, with the folder it runs in.
  const pids = process.env.FAKE_PIDS;
  if (!pids) return;
  try {
    fs.mkdirSync(pids, { recursive: true });
    fs.writeFileSync(path.join(pids, String(process.pid)), process.cwd());
  } catch {
    // no trace then
  }
}
