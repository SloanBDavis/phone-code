/**
 * Updates, through the real CLI and install.sh: no browser and no daemon. A
 * local stand-in for GitHub answers `/releases/latest` (a redirect to the tag)
 * and the release list, through WANDR_LATEST_URL and WANDR_RELEASES_URL, as
 * scripts/smoke-update.ts does for a release binary.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { parse, record, str } from '../lib/json.ts';

const CLI = join(REPO, 'packages/daemon/src/cli.ts');
const INSTALL_SH = join(REPO, 'install.sh');
/** The version this checkout reports when run from source. */
const SOURCE_VERSION = str(
  parse(readFileSync(join(REPO, 'packages/daemon/package.json'), 'utf8')),
  'version',
);
const TARGET = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;

/** What the stand-in for GitHub answers, by key (the last part of the path). */
const latest = new Map<string, string | number>();
const releases = new Map<string, Array<{ tag_name: string; draft?: boolean; prerelease?: boolean }>>();
let server: Server | undefined;
let base = '';

const roots: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'wandr-e2e-update-'));
  roots.push(d);
  return d;
}

test.beforeAll(async () => {
  const srv = createServer((req, res) => {
    const [, kind, key = ''] = (req.url ?? '').split('/');
    const tag = kind === 'latest' ? latest.get(key) : undefined;
    const list = kind === 'releases' ? releases.get(key) : undefined;
    if (typeof tag === 'string') {
      res.writeHead(302, { location: `https://github.com/SloanBDavis/wandr/releases/tag/${tag}` });
    } else if (typeof tag === 'number') {
      res.writeHead(tag);
    } else if (list !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(JSON.stringify(list, null, 2));
    } else {
      res.writeHead(404);
    }
    res.end();
  });
  server = srv;
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const addr = srv.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`;
});

test.afterAll(async () => {
  await new Promise((ok) => server?.close(ok));
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

/** The environment without this machine's own wandr settings. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith('WANDR_')) env[k] = v;
  return { ...env, ...extra };
}

function run(cmd: string[], env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((ok) => {
    const [bin = '', ...args] = cmd;
    const p = spawn(bin, args, { env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (c: Buffer) => (out += c.toString()));
    p.stderr.on('data', (c: Buffer) => (out += c.toString()));
    // 'close', not 'exit': a process can exit before what it wrote has been read from its pipes.
    p.once('close', (code) => ok({ code, out }));
  });
}

/** `wandr update <args>` with `home` as its state folder, asking GitHub's stand-in under `key`. */
function update(
  wandr: string[],
  home: string,
  key: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<{ code: number | null; out: string }> {
  return run([...wandr, 'update', ...args], {
    WANDR_HOME: home,
    HOME: home,
    WANDR_LATEST_URL: `${base}/latest/${key}`,
    WANDR_RELEASES_URL: `${base}/releases/${key}`,
    ...env,
  });
}

const FROM_SOURCE = ['bun', CLI];
const saved = (home: string): Record<string, unknown> =>
  record(parse(readFileSync(join(home, 'update.json'), 'utf8')));
const tags = (...names: string[]): Array<{ tag_name: string }> => names.map((tag_name) => ({ tag_name }));

test('from source: each channel is offered its newest version, and told how to update', async () => {
  const home = scratch();
  latest.set('src', 'v999.0.0');
  let r = await update(FROM_SOURCE, home, 'src');
  expect(r.out).toContain(`wandr 999.0.0 is available (this is ${SOURCE_VERSION}).`);
  expect(r.out).toContain('This wandr runs from source: `git pull` updates it.');
  expect(r.code).toBe(1);
  // A stable version saves no channel, only what it found.
  expect(saved(home)).toMatchObject({ latest: '999.0.0', checkedChannel: 'stable' });
  expect(saved(home)['channel']).toBeUndefined();

  latest.set('src', `v${SOURCE_VERSION}`);
  r = await update(FROM_SOURCE, home, 'src');
  expect(r.out).toContain(`wandr ${SOURCE_VERSION} is the latest version.`);
  expect(r.code).toBe(0);

  // /releases/latest never names a pre-release: one that does is not believed.
  latest.set('src', 'v999.1.0-beta.1');
  r = await update(FROM_SOURCE, home, 'src');
  expect(r.out).toContain('Could not find the latest version');
  expect(r.code).toBe(1);
  latest.set('src', 403);
  expect((await update(FROM_SOURCE, home, 'src')).out).toContain('GitHub is limiting how often');

  // The beta channel, chosen earlier and kept by a stable version: the newest of the
  // releases by version (not by list order), drafts and what is not a version left out.
  writeFileSync(join(home, 'update.json'), JSON.stringify({ channel: 'beta' }));
  releases.set('src', [
    { tag_name: 'v999.0.0' },
    { tag_name: 'v999.1.0-beta.2', prerelease: true },
    { tag_name: 'v999.1.0-beta.10', prerelease: true },
    { tag_name: 'v1000.0.0', draft: true },
    { tag_name: 'nightly' },
  ]);
  r = await update(FROM_SOURCE, home, 'src');
  expect(r.out).toContain(`wandr 999.1.0-beta.10 is available (this is ${SOURCE_VERSION}).`);
  expect(saved(home)).toMatchObject({ channel: 'beta', checkedChannel: 'beta', latest: '999.1.0-beta.10' });
  // A release is newer than its betas.
  releases.set('src', [...tags('v999.1.0-beta.10', 'v999.1.0', 'v999.1.0-beta.2')]);
  expect((await update(FROM_SOURCE, home, 'src')).out).toContain('wandr 999.1.0 is available');

  // Switching channels is not a source checkout's to do: it says which branch to use.
  r = await update(FROM_SOURCE, home, 'src', ['--beta']);
  expect(r.out).toContain('This wandr runs from source: check out the beta branch');
  expect(r.code).toBe(1);
  r = await update(FROM_SOURCE, home, 'src', ['--stable']);
  expect(r.out).toContain('This wandr runs from source: check out main');
  expect(saved(home)['channel']).toBe('beta');
  r = await update(FROM_SOURCE, home, 'src', ['--beta', '--stable']);
  expect(r.out).toContain('Choose one: --beta or --stable.');
  expect(r.code).toBe(1);
});

/** Compiles the CLI as a standalone executable that reports `version`, as a beta release does. */
function compile(dir: string, version: string): string {
  const script = join(dir, 'build.ts');
  const out = join(dir, 'bin', 'wandr');
  writeFileSync(
    script,
    `const [entry, outfile, version] = process.argv.slice(2);
const r = await Bun.build({
  entrypoints: [entry],
  compile: { outfile },
  plugins: [{
    name: 'stamp-version',
    setup(b) {
      b.onLoad({ filter: /daemon[\\\\/]package\\.json$/ }, async (a) => {
        const pkg = JSON.parse(await Bun.file(a.path).text());
        return { contents: 'export default ' + JSON.stringify({ ...pkg, version }), loader: 'js' };
      });
    },
  }],
});
if (!r.success) { console.error(r.logs.join('\\n')); process.exit(1); }
`,
  );
  execFileSync('bun', [script, CLI, out, version], { stdio: 'inherit' });
  return out;
}

/** A release folder (as WANDR_BASE_URL) whose wandr is a script that reports `version`. */
function release(dir: string, version: string): string {
  const folder = join(dir, 'release');
  mkdirSync(join(folder, `wandr-${TARGET}`), { recursive: true });
  const exe = join(folder, `wandr-${TARGET}`, 'wandr');
  writeFileSync(exe, `#!/bin/sh\necho ${version}\n`);
  chmodSync(exe, 0o755);
  const asset = `wandr-${TARGET}.tar.gz`;
  execFileSync('tar', ['-czf', asset, `wandr-${TARGET}`], { cwd: folder });
  const sum = createHash('sha256')
    .update(readFileSync(join(folder, asset)))
    .digest('hex');
  writeFileSync(join(folder, 'SHA256SUMS'), `${sum}  ${asset}\n`);
  return folder;
}

test('a beta build keeps to betas, switches with --stable and --beta, and updates itself', async () => {
  test.setTimeout(90_000);
  const dir = scratch();
  const home = join(dir, 'state');
  const wandr = [compile(dir, '900.0.0-beta.3')];
  latest.set('beta', 'v899.9.0');
  releases.set('beta', [{ tag_name: 'v900.0.0-beta.2', prerelease: true }, ...tags('v899.9.0')]);

  // A beta saves the beta channel the first time it runs: the stable version it
  // updates to later stays on betas.
  let r = await update(wandr, home, 'beta');
  expect(r.out).toContain('wandr 900.0.0-beta.3 is the latest beta.');
  expect(r.code).toBe(0);
  expect(saved(home)['channel']).toBe('beta');

  // Back to stable versions: the stable one is older than this beta, which says so.
  r = await update(wandr, home, 'beta', ['--stable']);
  expect(r.out).toContain('Switched to stable versions only.');
  expect(r.out).toContain(
    'This is beta 900.0.0-beta.3, newer than the latest stable version (899.9.0). The next stable version is offered when it is out.',
  );
  expect(saved(home)['channel']).toBe('stable');
  // The channel chosen is kept, though this is a beta.
  r = await update(wandr, home, 'beta');
  expect(r.out).not.toContain('Switched');
  expect(r.out).toContain('newer than the latest stable version');
  expect(saved(home)['channel']).toBe('stable');

  // Betas again: beta.10 is newer than beta.9 and beta.3, and it is installed over this one.
  releases.set('beta', [
    ...tags('v900.0.0-beta.9', 'v900.0.0-beta.10', 'v899.9.0'),
    { tag_name: 'v900.0.0-beta.2', prerelease: true },
  ]);
  r = await update(wandr, home, 'beta', ['--beta'], {
    WANDR_INSTALL_SCRIPT: INSTALL_SH,
    WANDR_BASE_URL: `file://${release(dir, '900.0.0-beta.10')}`,
  });
  expect(r.out).toContain('Switched to beta versions');
  expect(r.out).toContain('wandr 900.0.0-beta.10 is available (this is 900.0.0-beta.3).');
  expect(r.out).toContain('Installed wandr 900.0.0-beta.10');
  expect(r.code).toBe(0);
  expect(execFileSync(wandr[0] ?? '', ['--version'], { encoding: 'utf8' }).trim()).toBe('900.0.0-beta.10');
  expect(saved(home)['channel']).toBe('beta');
});

/** A curl that hands out `$FAKE_RELEASES` as GitHub's release list and fails every download, saying which. */
const FAKE_CURL = `#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  https://api.github.com/*) cp "$FAKE_RELEASES" "$out" ;;
  *) echo "fake curl: no download of $url" >&2; exit 22 ;;
esac
`;

/** The tag `install.sh --beta` goes to download, or what it said when it did not. */
async function installShPicks(dir: string, list: string[]): Promise<string> {
  const bin = join(dir, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'curl'), FAKE_CURL);
  chmodSync(join(bin, 'curl'), 0o755);
  writeFileSync(join(dir, 'releases.json'), JSON.stringify(tags(...list), null, 2));
  const r = await run(['sh', INSTALL_SH, '--cli', '--beta'], {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
    HOME: dir,
    WANDR_INSTALL: join(dir, 'bin'),
    FAKE_RELEASES: join(dir, 'releases.json'),
  });
  expect(r.code).toBe(1);
  const tag = /releases\/download\/([^/]+)\/wandr-/.exec(r.out)?.[1];
  if (tag === undefined) return r.out.trim();
  // A stable version picked for --beta is said to be one.
  expect(r.out.includes('There is no beta newer than the latest stable version')).toBe(!tag.includes('-'));
  return tag;
}

/** The version `wandr update` on the beta channel is offered from `list`. */
async function updatePicks(key: string, list: string[]): Promise<string> {
  const home = scratch();
  writeFileSync(join(home, 'update.json'), JSON.stringify({ channel: 'beta' }));
  releases.set(key, tags(...list));
  const r = await update(FROM_SOURCE, home, key);
  const version = /wandr (\S+) is available/.exec(r.out)?.[1];
  return version === undefined ? r.out.trim() : `v${version}`;
}

test('install.sh --beta takes the newest tag by version, the one wandr update picks', async () => {
  const cases: Array<[string[], string]> = [
    // A hotfix of the stable version, published after a beta of the next one.
    [['v900.6.6', 'v900.7.0-beta.3', 'v900.6.5'], 'v900.7.0-beta.3'],
    // Numbers as numbers.
    [['v900.7.0-beta.2', 'v900.7.0-beta.10', 'v900.7.0-beta.9'], 'v900.7.0-beta.10'],
    [['v900.9.0', 'v900.10.0', 'v900.8.12'], 'v900.10.0'],
    // A release is above its pre-releases.
    [['v900.7.0-beta.10', 'v900.7.0', 'v900.7.0-rc.1'], 'v900.7.0'],
    // Pre-release parts compared one by one, words above numbers.
    [['v900.7.0-alpha', 'v900.7.0-beta.10.1', 'v900.7.0-beta.10', 'v900.7.0-beta'], 'v900.7.0-beta.10.1'],
    [['v900.7.0-beta.11', 'v900.7.0-rc.1'], 'v900.7.0-rc.1'],
    // What is not a version is skipped.
    [['nightly', 'v0901.2.3', 'v900.2.3-beta.01', 'v900.2', 'v900.1.0'], 'v900.1.0'],
  ];
  const picked = await Promise.all(
    cases.map(async ([list], i) => {
      const [sh, cli] = await Promise.all([installShPicks(scratch(), list), updatePicks(`case${i}`, list)]);
      return { sh, cli };
    }),
  );
  expect(picked).toEqual(cases.map(([, want]) => ({ sh: want, cli: want })));

  // Nothing that is a version: neither finds one.
  expect(await installShPicks(scratch(), ['nightly'])).toContain('no release found on GitHub');
  expect(await updatePicks('none', ['nightly'])).toContain('Could not find the latest version');
});
