import { describe, expect, test } from 'bun:test';
import type { ChatItem } from '@wandr/protocol';
import { turnAfter } from '../sessions/turn-result.ts';
import { delegateResult } from './delegate.ts';
import { parsePairLink, splitId } from './hub.ts';
import { protocolVersion } from './mcp.ts';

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

  test('plain http only to this same computer: elsewhere the token would cross the network in the clear', () => {
    expect(() => parsePairLink('http://192.168.1.20:7777/#/pair?c=X')).toThrow('only an https link');
    expect(() => parsePairLink('http://box.local/#/pair?c=X')).toThrow('only an https link');
    expect(parsePairLink('http://127.0.0.1:7777/#/pair?c=X').origin).toBe('http://127.0.0.1:7777');
    expect(parsePairLink('http://[::1]:7777/#/pair?c=X').origin).toBe('http://[::1]:7777');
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

describe('how a delegated chat is doing', () => {
  const items: ChatItem[] = [{ id: 'u1', ts: 1, kind: 'user', text: 'task' }];

  test('still at it, or waiting for the user', () => {
    expect(delegateResult('c', 'u1', 'running', items).state).toBe('running');
    expect(delegateResult('c', 'u1', 'idle', items).state).toBe('running');
    expect(delegateResult('c', 'u1', 'waiting', items).state).toBe('needs-you');
  });

  test('an agent that failed or exited before the turn ended will not end it: failed', () => {
    expect(delegateResult('c', 'u1', 'error', items)).toMatchObject({ state: 'failed' });
    expect(delegateResult('c', 'u1', 'exited', items)).toMatchObject({ state: 'failed' });
    expect(delegateResult('c', 'missing', 'error', [])).toMatchObject({ state: 'failed' });
  });

  test('ended', () => {
    const done: ChatItem[] = [
      ...items,
      { id: 't1', ts: 2, kind: 'text', text: 'answer', streaming: false },
      { id: 'e1', ts: 3, kind: 'turn', outcome: 'completed' },
    ];
    expect(delegateResult('c', 'u1', 'idle', done)).toEqual({ chat: 'c', state: 'done', answer: 'answer' });
  });
});

describe('MCP version', () => {
  test("the client's when we speak it, else our newest", () => {
    expect(protocolVersion('2025-03-26')).toBe('2025-03-26');
    expect(protocolVersion('2024-11-05')).toBe('2024-11-05');
    expect(protocolVersion('2099-01-01')).toBe('2025-06-18');
    expect(protocolVersion(undefined)).toBe('2025-06-18');
  });
});
