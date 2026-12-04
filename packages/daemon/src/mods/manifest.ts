/**
 * A mod's manifest, `mod.json` in its folder (docs/mods.md):
 *
 *   { "id": "acme-agent", "name": "Acme Agent", "version": "1.2.0",
 *     "description": "…", "api": "^1",
 *     "harnesses": [ { "id": "acme", "name": "Acme", "command": "acme", "args": ["--acp"] } ],
 *     "daemon": "daemon.ts", "web": "web.tsx", "theme": "theme.css" }
 *
 * Read and checked here; whether this wandr gives the API it asks for is
 * api.ts's question. Keys this version does not know are ignored, so a newer
 * mod's manifest is still read (its `api` range is what keeps it out).
 */
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseAgentEntry, type AgentEntry } from '../agents/acp/config.ts';
import { isRecord } from '../util/guards.ts';

export const MANIFEST = 'mod.json';
/** A mod's id: its folder's name, and how the CLI names it. */
export const MOD_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const CODE = /\.(?:ts|mts|js|mjs)$/;
/** Web code: TypeScript or JavaScript, with JSX or without. */
const WEB_CODE = /\.(?:tsx?|jsx?|mts|mjs)$/;

/** A `harnesses` entry: an ACP agent, the shape of an agents.json entry, with a command of its own. */
export type ManifestHarness = AgentEntry & { name: string; command: string };

export interface ModManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** The semver range of mod API versions it works with. */
  api: string;
  harnesses: ManifestHarness[];
  /** Its daemon code, relative to its folder. */
  daemon?: string;
  /** Its web code (API 1.1), relative to its folder. */
  web?: string;
  /** Its stylesheet, relative to its folder. */
  theme?: string;
}

/** What could be read of a manifest that is not valid: enough to name the mod. */
export interface ManifestError {
  error: string;
  name?: string;
  version?: string;
  description?: string;
}

function text(o: Record<string, unknown>, key: string, max: number): string | undefined {
  const v = o[key];
  return typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : undefined;
}

/** A file named in the manifest: inside the mod's folder (symlinks followed), and there. */
async function inside(dir: string, file: string, what: string): Promise<string> {
  if (isAbsolute(file)) throw new Error(`"${what}" must be a path inside the mod's folder`);
  const root = await realpath(dir);
  let real: string;
  try {
    real = await realpath(join(root, file));
  } catch {
    throw new Error(`"${what}" names ${file}, which is not in the mod's folder`);
  }
  const rel = relative(root, real);
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel))
    throw new Error(`"${what}" must be a path inside the mod's folder`);
  if (!(await stat(real)).isFile()) throw new Error(`"${what}" (${file}) is not a file`);
  return file;
}

/** Checks a parsed mod.json. Throws with what is wrong. */
async function check(dir: string, raw: Record<string, unknown>): Promise<ModManifest> {
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  if (!MOD_ID.test(id))
    throw new Error('"id" must be lowercase letters, digits, ".", "_" or "-" (64 at most)');
  const name = text(raw, 'name', 60);
  if (name === undefined) throw new Error('"name" is missing');
  const version = text(raw, 'version', 40);
  if (version === undefined || !VERSION.test(version))
    throw new Error('"version" must be a version like 1.2.0');
  const api = text(raw, 'api', 60);
  if (api === undefined) throw new Error('"api" is missing: the mod API versions it works with, e.g. "^1"');
  const description = text(raw, 'description', 300);

  const harnesses: ManifestHarness[] = [];
  const list = raw['harnesses'];
  if (list !== undefined && !Array.isArray(list)) throw new Error('"harnesses" must be a list');
  for (const e of Array.isArray(list) ? (list as unknown[]) : []) {
    const entry = parseAgentEntry(e);
    if (typeof entry === 'string') throw new Error(`a harness has an ${entry}`);
    if (entry.command === undefined) throw new Error(`harness "${entry.id}" has no "command"`);
    if (harnesses.some((h) => h.id === entry.id)) throw new Error(`two harnesses have the id "${entry.id}"`);
    harnesses.push({ ...entry, name: entry.name ?? entry.id, command: entry.command });
  }

  const manifest: ModManifest = { id, name, version, api, harnesses };
  if (description !== undefined) manifest.description = description;
  if (raw['daemon'] !== undefined) {
    if (typeof raw['daemon'] !== 'string' || !CODE.test(raw['daemon']))
      throw new Error('"daemon" must name a .ts or .js file');
    manifest.daemon = await inside(dir, raw['daemon'], 'daemon');
  }
  if (raw['web'] !== undefined) {
    if (typeof raw['web'] !== 'string' || !WEB_CODE.test(raw['web']))
      throw new Error('"web" must name a .tsx, .ts, .jsx or .js file');
    manifest.web = await inside(dir, raw['web'], 'web');
  }
  if (raw['theme'] !== undefined) {
    if (typeof raw['theme'] !== 'string' || !raw['theme'].endsWith('.css'))
      throw new Error('"theme" must name a .css file');
    manifest.theme = await inside(dir, raw['theme'], 'theme');
  }
  if (
    harnesses.length === 0 &&
    manifest.daemon === undefined &&
    manifest.web === undefined &&
    manifest.theme === undefined
  )
    throw new Error('it adds nothing: no "harnesses", "daemon", "web" or "theme"');
  return manifest;
}

/** The manifest in `dir`, checked; or what is wrong with it. */
export async function readManifest(dir: string): Promise<ModManifest | ManifestError> {
  let raw: unknown;
  try {
    raw = await Bun.file(join(dir, MANIFEST)).json();
  } catch (err) {
    const missing = isRecord(err) && err['code'] === 'ENOENT';
    return { error: missing ? `there is no ${MANIFEST}` : `${MANIFEST} is not valid JSON` };
  }
  if (!isRecord(raw)) return { error: `${MANIFEST} must hold an object` };
  try {
    return await check(dir, raw);
  } catch (err) {
    const known: ManifestError = { error: err instanceof Error ? err.message : String(err) };
    const name = text(raw, 'name', 60);
    const version = text(raw, 'version', 40);
    const description = text(raw, 'description', 300);
    if (name !== undefined) known.name = name;
    if (version !== undefined) known.version = version;
    if (description !== undefined) known.description = description;
    return known;
  }
}

export function isManifest(m: ModManifest | ManifestError): m is ModManifest {
  return !('error' in m);
}
