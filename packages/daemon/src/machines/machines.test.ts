import { describe, expect, test } from 'bun:test';
import type { ChatItem } from '@wandr/protocol';
import { turnAfter } from './delegate.ts';
import { parsePairLink, splitId } from './hub.ts';

describe('ids and links', () => {
  test('a session id on a linked computer', () => {
    expect(splitId('bx1~abc')).toEqual({ machine: 'bx1', id: 'abc' });
    expect(splitId('abc')).toBeUndefined();
    expect(splitId('~abc')).toBeUndefined();
  });

  test('pairing links', () => {
    expect(parsePairLink('https://box.example.ts.net/#/pair?c=ABC123')).toEqual({
      origin: 'https://box.example.ts.net',
      code: 'ABC123',
    });
    expect(parsePairLink(' http://localhost:7777/#/pair?c=X ')).toEqual({
      origin: 'http://localhost:7777',
      code: 'X',
    });
    expect(() => parsePairLink('nope')).toThrow('That is not a link');
    expect(() => parsePairLink('https://box.example/#/pair')).toThrow('no pairing code');
    expect(() => parsePairLink('ftp://box.example/#/pair?c=X')).toThrow('Only http(s)');
  });
});

describe('turnAfter', () => {
  const items: ChatItem[] = [
    { id: 'u1', ts: 1, kind: 'user', text: 'first' },
    { id: 't1', ts: 2, kind: 'text', text: 'one', streaming: false },
    { id: 'e1', ts: 3, kind: 'turn', outcome: 'completed' },
    { id: 'u2', ts: 4, kind: 'user', text: 'second' },
    { id: 't2', ts: 5, kind: 'text', text: 'thinking out loud', streaming: false },
    { id: 's1', ts: 6, kind: 'text', text: 'a sub-agent says', streaming: false, parentId: 'task' },
    { id: 't3', ts: 7, kind: 'text', text: '  the answer  ', streaming: false },
  ];

  test('not ended yet', () => {
    expect(turnAfter(items, 'u2')).toBeUndefined();
    expect(turnAfter(items, 'nope')).toBeUndefined();
  });

  test("ended: the agent's last message of that turn, not a sub-agent's, not another turn's", () => {
    expect(turnAfter(items, 'u1')).toEqual({ outcome: 'completed', answer: 'one' });
    const done: ChatItem[] = [...items, { id: 'e2', ts: 8, kind: 'turn', outcome: 'error', error: 'boom' }];
    expect(turnAfter(done, 'u2')).toEqual({ outcome: 'error', answer: 'the answer', error: 'boom' });
  });
});
