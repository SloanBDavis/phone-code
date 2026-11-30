import { appendFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatItem } from '@wandr/protocol';
import { log } from '../log.ts';
import { writeFileAtomic } from '../util/files.ts';
import { isRecord, parseJson } from '../util/guards.ts';

const ITEM_KINDS = new Set(['user', 'text', 'thinking', 'tool', 'permission', 'question', 'notice', 'turn']);

/** Shallow check: our own files only ever contain items we serialized. */
function isChatItem(v: unknown): v is ChatItem {
  return (
    isRecord(v) && typeof v['id'] === 'string' && typeof v['kind'] === 'string' && ITEM_KINDS.has(v['kind'])
  );
}

const FLUSH_MS = 250;
/** How often a message that is still being written is saved (its final state: with the next flush). */
const STREAMING_MS = 3000;

function isStreaming(item: ChatItem): boolean {
  return (item.kind === 'text' || item.kind === 'thinking') && item.streaming;
}

/**
 * Append-only JSONL transcript: one line per item state. The last line for an
 * id wins; order is the order of first appearance. Writes are buffered and
 * coalesced: an item is written once per flush, and one that is still
 * streaming (rewritten in full each time) only every few seconds.
 */
export class TranscriptFile {
  private dirty = new Map<string, ChatItem>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private lines = 0;
  /** When a streaming item was last written. */
  private streamedAt = 0;
  /** Goes before the next write: a line break when the file ends in the middle of a line. */
  private lead = '';
  readonly path: string;

  constructor(
    dir: string,
    private readonly sessionId: string,
  ) {
    this.path = join(dir, `${sessionId}.jsonl`);
  }

  async load(): Promise<ChatItem[]> {
    const file = Bun.file(this.path);
    if (!(await file.exists())) return [];
    const text = await file.text();
    const items = new Map<string, ChatItem>();
    for (const line of text.split('\n')) {
      if (line === '') continue;
      this.lines += 1;
      // A torn final line after a crash fails to parse and is skipped.
      const item = parseJson(line);
      if (isChatItem(item)) items.set(item.id, item);
    }
    // The next item written must not join that torn line, or it is lost with it.
    if (text !== '' && !text.endsWith('\n')) this.lead = '\n';
    const list = [...items.values()].map(settle);
    this.compact(list);
    return list;
  }

  /** Record the current state of an item (call again after every mutation). */
  touch(item: ChatItem): void {
    this.dirty.delete(item.id);
    this.dirty.set(item.id, item);
    this.arm();
  }

  private arm(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.write(false);
    }, FLUSH_MS);
  }

  /** Write everything that changed, now. */
  flush(): Promise<void> {
    return this.write(true);
  }

  /** `all` false (the timer): a streaming item written a moment ago waits for its turn. */
  private write(all: boolean): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const now = Date.now();
    const recent = !all && now - this.streamedAt < STREAMING_MS;
    let chunk = '';
    for (const [id, item] of this.dirty) {
      if (isStreaming(item)) {
        if (recent) continue;
        this.streamedAt = now;
      }
      chunk += `${JSON.stringify(item)}\n`;
      this.lines += 1;
      this.dirty.delete(id);
    }
    // What waits may not change again (a stalled answer): the timer comes back for it.
    if (this.dirty.size > 0) this.arm();
    if (chunk === '') return this.chain;
    chunk = this.lead + chunk;
    this.lead = '';
    this.chain = this.chain
      .then(async () => {
        await mkdir(join(this.path, '..'), { recursive: true, mode: 0o700 });
        await appendFile(this.path, chunk, { mode: 0o600 });
        return undefined;
      })
      .catch((err: unknown) => log.error(`transcript write failed for ${this.sessionId}`, err));
    return this.chain;
  }

  /**
   * Rewrite the file as one line per item, once most of its lines are states
   * that a later line replaced. Called where it costs little: after loading
   * and at the end of a turn. `items`: the whole transcript as it is now.
   */
  compact(items: ChatItem[]): void {
    if (this.lines <= items.length * 2 + 64) return;
    const data = items.map((i) => JSON.stringify(i)).join('\n') + '\n';
    this.lines = items.length;
    this.lead = '';
    this.chain = this.chain
      .then(() => writeFileAtomic(this.path, data))
      .catch((err: unknown) => log.warn(`transcript compaction failed for ${this.sessionId}`, err));
  }

  async remove(): Promise<void> {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.dirty.clear();
    await this.chain;
    await rm(this.path, { force: true });
  }
}

/** Items restored from disk can no longer be streaming or pending. */
function settle(item: ChatItem): ChatItem {
  if ((item.kind === 'text' || item.kind === 'thinking') && item.streaming)
    return { ...item, streaming: false };
  if (item.kind === 'tool' && item.status === 'running') {
    return { ...item, status: 'error', output: item.output ?? 'Interrupted' };
  }
  if ((item.kind === 'permission' || item.kind === 'question') && item.status === 'pending') {
    return { ...item, status: 'cancelled' };
  }
  return item;
}
