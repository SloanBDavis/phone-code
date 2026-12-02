/**
 * The computers this one is linked to (links.json in the state folder, 0600):
 * where each one's wandr is and the device token it gave this one when they
 * were linked. The token is what a phone would hold: keep it private.
 */
import { rename } from 'node:fs/promises';
import { log } from '../log.ts';
import { UserError } from '../util/errors.ts';
import { randomId, writeFileAtomic } from '../util/files.ts';
import { isRecord, parseJson } from '../util/guards.ts';

export interface MachineLink {
  /** Short id here: the prefix of its sessions' ids. */
  id: string;
  name: string;
  /** Its wandr's origin, e.g. https://studio.tailnet.ts.net */
  url: string;
  token: string;
  /** This computer's device id there (to unpair). */
  deviceId: string;
  platform?: string;
  /** Its daemon's instance id (/api/health): the same computer under another URL is refused. */
  instance?: string;
  linkedAt: number;
}

function isLink(v: unknown): v is MachineLink {
  return (
    isRecord(v) &&
    typeof v['id'] === 'string' &&
    typeof v['name'] === 'string' &&
    typeof v['url'] === 'string' &&
    typeof v['token'] === 'string' &&
    typeof v['deviceId'] === 'string' &&
    typeof v['linkedAt'] === 'number' &&
    (v['instance'] === undefined || typeof v['instance'] === 'string')
  );
}

export class LinkStore {
  private links: MachineLink[] = [];
  /** The file could not be read nor moved aside: it is not written over. */
  private unreadable = false;

  private constructor(private readonly path: string) {}

  static async load(path: string): Promise<LinkStore> {
    const store = new LinkStore(path);
    const file = Bun.file(path);
    if (!(await file.exists())) return store;
    const data = parseJson(await file.text());
    if (isRecord(data) && Array.isArray(data['links'])) {
      store.links = data['links'].filter(isLink);
      return store;
    }
    // Saved over, it would lose tokens that still work on the computers linked: kept aside instead.
    const aside = `${path}.corrupt-${Date.now()}`;
    try {
      await rename(path, aside);
      log.warn(`${path} could not be read: moved to ${aside}, and no computers are linked now`);
    } catch (err) {
      log.warn(`${path} could not be read, nor moved aside`, err);
      store.unreadable = true;
    }
    return store;
  }

  all(): MachineLink[] {
    return [...this.links];
  }

  /** A new id: short, and not one in use (it prefixes session ids). */
  newId(): string {
    for (;;) {
      const id = randomId(3)
        .replace(/[^A-Za-z0-9]/g, '')
        .toLowerCase();
      if (id.length >= 3 && !this.links.some((l) => l.id === id)) return id;
    }
  }

  async add(link: MachineLink): Promise<void> {
    // Linked again (a new token): one entry for that computer.
    this.links = [...this.links.filter((l) => l.url !== link.url), link];
    await this.save();
  }

  async remove(id: string): Promise<MachineLink | undefined> {
    const link = this.links.find((l) => l.id === id);
    if (link === undefined) return undefined;
    this.links = this.links.filter((l) => l.id !== id);
    await this.save();
    return link;
  }

  private save(): Promise<void> {
    if (this.unreadable)
      return Promise.reject(new UserError(`${this.path} cannot be read: move it away, then link again.`));
    return writeFileAtomic(this.path, JSON.stringify({ v: 1, links: this.links }));
  }
}
