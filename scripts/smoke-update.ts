/**
 * Smoke test of `wandr update` on a release binary:
 *
 *   bun scripts/smoke-update.ts <path to an installed wandr> <release directory>
 *
 * Pretends a newer release is out (a local server answers like GitHub's
 * /releases/latest) and lets the binary update itself from the release
 * directory with install.sh; the binary must be replaced and still run.
 * First on the stable channel (`wandr update --stable`), then on the beta
 * channel (`wandr update --beta`), where the server
 * answers like GitHub's release list with a newer beta.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [binArg, releaseArg] = process.argv.slice(2);
if (binArg === undefined || releaseArg === undefined) {
  console.error('usage: bun scripts/smoke-update.ts <wandr> <release directory>');
  process.exit(2);
}
const bin = resolve(binArg);
const release = resolve(releaseArg);
const root = resolve(import.meta.dirname, '..');
const home = mkdtempSync(join(tmpdir(), 'wandr-smoke-update-'));

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: (req) =>
    new URL(req.url).pathname === '/releases'
      ? Response.json([
          { tag_name: 'v999.0.0', draft: false, prerelease: false },
          { tag_name: 'v999.1.0-beta.2', draft: false, prerelease: true },
        ])
      : new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/SloanBDavis/wandr/releases/tag/v999.0.0' },
        }),
});

function fail(message: string): never {
  console.error(`smoke-update: ${message}`);
  process.exit(1);
}

/** `wandr update <args>` must announce `want`, install it and replace the executable. */
async function update(args: string[], want: string): Promise<void> {
  const before = statSync(bin).ino;
  const proc = Bun.spawn([bin, 'update', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      WANDR_HOME: home,
      WANDR_LATEST_URL: `http://127.0.0.1:${server.port}/`,
      WANDR_RELEASES_URL: `http://127.0.0.1:${server.port}/releases`,
      WANDR_INSTALL_SCRIPT: join(root, 'install.sh'),
      WANDR_BASE_URL: `file://${release}`,
    },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  process.stdout.write(out);
  process.stderr.write(err);
  const name = ['wandr update', ...args].join(' ');
  if (code !== 0) fail(`${name} exited with ${code}`);
  if (!out.includes(`${want} is available`)) fail(`${name}: ${want} was not announced`);
  if (!out.includes('Installed wandr')) fail(`${name}: nothing was installed`);
  if (statSync(bin).ino === before) fail(`${name}: the executable was not replaced`);
  const version = Bun.spawnSync([bin, '--version']);
  if (version.exitCode !== 0) fail(`${name}: the updated executable does not run`);
  console.log(`smoke-update: ${name} ok (${version.stdout.toString().trim()})`);
}

try {
  // Explicit: a beta binary (a beta release smoke-tests itself) starts on the beta channel.
  await update(['--stable'], '999.0.0');
  await update(['--beta'], '999.1.0-beta.2');
} finally {
  await server.stop(true);
  rmSync(home, { recursive: true, force: true });
}
