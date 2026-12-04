/**
 * A mod's web code (its manifest's `web`, API 1.1), bundled for the browser
 * with Bun's bundler: TypeScript, JSX and the mod's own files it imports, into
 * one ES module. No build step for the mod's author, and none in the app.
 *
 * JSX is compiled for the automatic runtime from "@wandr/mod-api", which is
 * not a package here: that import is answered with the app's own JSX functions
 * (Preact's), which the app puts on `globalThis[Symbol.for('wandr.jsx')]`
 * before it imports a mod. So a mod's elements are the app's, and its
 * components use the app's hooks.
 *
 * The bundle is served at `/mods/<id>/web-<hash>.js` (http/server.ts): the hash
 * is the bundle's, so a browser never runs a stale copy, and one that has it
 * keeps it.
 */
import { isAbsolute, relative, resolve } from 'node:path';
import { describeError } from '../log.ts';

/** The JSX runtime a mod's JSX imports (its tsconfig's jsxImportSource, for the editor). */
const JSX_SOURCE = '@wandr/mod-api';
const JSX_RUNTIME = /^@wandr\/mod-api\/jsx(?:-dev)?-runtime$/;
/** Where the app keeps its JSX functions for mods (lib/mods in the web app). */
const RUNTIME = `const r = globalThis[Symbol.for('wandr.jsx')];
if (!r) throw new Error('This page is not the wandr app: it has no JSX runtime for mods.');
export const jsx = r.jsx;
export const jsxs = r.jsxs;
export const jsxDEV = r.jsx;
export const Fragment = r.Fragment;
`;

export interface WebBundle {
  /** The bundle: an ES module whose `activate` the app calls. */
  code: string;
  /** Of the bundle: what its URL carries. */
  hash: string;
  /** The files it was made from (absolute paths). */
  inputs: string[];
}

/** Bundles `entry` (a path inside `dir`). Throws with the bundler's messages when it cannot. */
export async function bundleWeb(dir: string, entry: string, label: string): Promise<WebBundle> {
  const result = await Bun.build({
    entrypoints: [resolve(dir, entry)],
    target: 'browser',
    format: 'esm',
    minify: false,
    metafile: true,
    throw: false,
    jsx: { runtime: 'automatic', importSource: JSX_SOURCE, development: false },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'wandr-mod-jsx',
        setup(build) {
          build.onResolve({ filter: JSX_RUNTIME }, (args) => ({ path: args.path, namespace: 'wandr' }));
          build.onLoad({ filter: /.*/, namespace: 'wandr' }, () => ({ contents: RUNTIME, loader: 'js' }));
        },
      },
    ],
  });
  const out = result.outputs.find((o) => o.kind === 'entry-point') ?? result.outputs[0];
  if (!result.success || out === undefined) {
    const messages = result.logs.filter((l) => l.level === 'error').map((l) => describeError(l));
    throw new Error(`${entry} could not be bundled: ${messages.join('; ') || 'no output'}`);
  }
  const files = Object.keys(result.metafile?.inputs ?? {}).filter((p) => !p.startsWith('wandr:'));
  let text = await out.text();
  // The bundler heads each file's part with its path from here: from the mod's folder instead.
  for (const f of files) text = text.replaceAll(`\n// ${f}\n`, `\n// ${relative(dir, resolve(f))}\n`);
  // Named in the browser's tools (stack traces, the debugger) after the mod.
  const code = `${text}\n//# sourceURL=wandr-mod://${label}/${entry}\n`;
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(code);
  const inputs = files.map((p) => (isAbsolute(p) ? p : resolve(p)));
  return { code, hash: hasher.digest('hex').slice(0, 20), inputs };
}

/**
 * The files of the mod's own folder that its daemon code imports (absolute paths),
 * or undefined when that cannot be told: what tells whether a change to the mod
 * is a change to its daemon code (which runs again only after a restart).
 */
export async function daemonInputs(dir: string, entry: string): Promise<string[] | undefined> {
  try {
    const result = await Bun.build({
      entrypoints: [resolve(dir, entry)],
      target: 'bun',
      format: 'esm',
      packages: 'external',
      metafile: true,
      throw: false,
    });
    if (!result.success) return undefined;
    return Object.keys(result.metafile?.inputs ?? {}).map((p) => (isAbsolute(p) ? p : resolve(p)));
  } catch {
    return undefined;
  }
}
