/**
 * Pi's tool calls and messages as ChatItems, live (index.ts) and replayed from its
 * session files (history.ts). Shapes from pi 1.1.0 (`@earendil-works/pi-coding-agent`,
 * docs/json.md, docs/message-types.md and dist/core/tools/*.js):
 *
 *   read  {path, offset?, limit?}            -> content: text, or an image block
 *   bash  {command, timeout?}                -> content: output (+ "Command exited with code N"),
 *                                               structuredContent {output, exit_code}
 *   edit  {path, edits: [{oldText, newText}]} -> details {diff, patch}: a unified patch
 *   write {path, content}
 *   grep  {pattern, path?, glob?}   find {pattern, path?}   ls {path?}
 *
 * Any other tool (an extension's, an MCP server's) is shown by its name and arguments.
 */
import type { ToolDetail, ToolItem, ToolStatus } from '@phone-code/protocol';
import { arr, displayPath, oneLine, rec, str, truncateOutput, type Rec } from '../shared/common.ts';
import { countPatch, unifiedDiff } from '../shared/diff.ts';

export interface PiToolView {
  name: string;
  title: string;
  detail?: ToolDetail;
}

/** What a tool call shows before it has a result. */
export function toolView(toolName: string, args: Rec, cwd: string): PiToolView {
  const p = str(args.path);
  const shown = p === undefined ? undefined : displayPath(p, cwd);
  switch (toolName) {
    case 'bash': {
      const command = str(args.command) ?? '';
      return { name: 'Bash', title: oneLine(command, 80), detail: { type: 'command', command } };
    }
    case 'read':
      return {
        name: 'Read',
        title: shown ?? 'file',
        ...(shown ? { detail: { type: 'file', path: shown } } : {}),
      };
    case 'write':
      return {
        name: 'Write',
        title: shown ?? 'file',
        ...(shown ? { detail: { type: 'file', path: shown, content: str(args.content) ?? '' } } : {}),
      };
    case 'edit': {
      const name = 'Edit';
      if (!shown) return { name, title: 'file' };
      // Before the result: the edits as one diff of their old and new text.
      const edits = arr(args.edits).map(rec);
      const oldText = edits.map((e) => str(e.oldText) ?? '').join('\n');
      const newText = edits.map((e) => str(e.newText) ?? '').join('\n');
      const d = unifiedDiff(oldText, newText, shown);
      return { name, title: shown, detail: { type: 'diff', path: shown, ...d } };
    }
    case 'grep':
    case 'find': {
      const query = str(args.pattern) ?? '';
      return {
        name: toolName === 'grep' ? 'Grep' : 'Glob',
        title: oneLine(query, 80),
        detail: { type: 'search', query, ...(shown ? { path: shown } : {}) },
      };
    }
    case 'ls':
      return {
        name: 'Glob',
        title: shown ?? '.',
        detail: { type: 'search', query: 'ls', path: shown ?? '.' },
      };
    default: {
      const brief = oneLine(JSON.stringify(args), 60);
      return { name: toolName, title: brief === '{}' ? toolName : brief };
    }
  }
}

/** The text of a tool result's content blocks. */
export function resultText(result: unknown): string {
  return arr(rec(result).content)
    .map(rec)
    .filter((b) => b.type === 'text')
    .map((b) => str(b.text) ?? '')
    .join('\n');
}

/** Base64 images in a tool result's content blocks (a read of an image file). */
export function resultImages(result: unknown): Array<{ data: string; mimeType: string }> {
  return arr(rec(result).content)
    .map(rec)
    .filter((b) => b.type === 'image' && typeof b.data === 'string')
    .map((b) => ({ data: str(b.data) ?? '', mimeType: str(b.mimeType) ?? 'image/png' }));
}

const EXIT_LINE = /\n*Command exited with code (-?\d+)\s*$/;

/** A finished tool call: its status, output and the detail its result completes. */
export function finishTool(item: ToolItem, toolName: string, result: unknown, isError: boolean): ToolItem {
  let text = resultText(result);
  let detail = item.detail;
  let status: ToolStatus = isError ? 'error' : 'done';
  if (toolName === 'bash' && detail?.type === 'command') {
    const structured = rec(rec(result).structuredContent);
    let exitCode = typeof structured.exit_code === 'number' ? structured.exit_code : undefined;
    const m = EXIT_LINE.exec(text);
    if (m?.[1] !== undefined) {
      exitCode ??= Number(m[1]);
      text = text.slice(0, m.index);
    }
    if (exitCode !== undefined) detail = { ...detail, exitCode };
  } else if (toolName === 'edit' && !isError) {
    // From its file headers on: an "Index:" or "=====" line before them is not part of the diff.
    const raw = str(rec(rec(result).details).patch);
    const at = raw?.search(/^--- /m) ?? -1;
    const patch = raw && at > 0 ? raw.slice(at) : raw;
    if (patch && detail?.type === 'diff') detail = { ...detail, patch, ...countPatch(patch) };
    // "Successfully replaced 1 block(s) in a.txt.": the diff says it.
    text = '';
  } else if (toolName === 'write' && !isError) {
    text = '';
  }
  if (isError && text === '') status = 'error';
  const { output, truncated } = truncateOutput(text);
  return {
    ...item,
    status,
    ...(detail ? { detail } : {}),
    ...(output ? { output } : {}),
    ...(truncated ? { outputTruncated: true } : {}),
  };
}

/** A user message's text (content is a string or text/image blocks). */
export function userText(message: Rec): string {
  const c = message.content;
  if (typeof c === 'string') return c;
  return arr(c)
    .map(rec)
    .filter((b) => b.type === 'text')
    .map((b) => str(b.text) ?? '')
    .join('\n');
}

/** Pi's model id for `--model` and the pickers: "provider/id". */
export function modelKey(m: Rec): string | undefined {
  const provider = str(m.provider);
  const id = str(m.id);
  return provider && id ? `${provider}/${id}` : undefined;
}

/** "provider/some/id" -> its provider and id (the id may contain slashes: "openrouter/anthropic/x"). */
export function splitModel(key: string): { provider: string; modelId: string } | undefined {
  const at = key.indexOf('/');
  return at <= 0 ? undefined : { provider: key.slice(0, at), modelId: key.slice(at + 1) };
}
