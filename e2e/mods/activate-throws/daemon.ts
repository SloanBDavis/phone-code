import type { Wandr } from '@wandr/mod-api';

export function activate(wandr: Wandr): void {
  wandr.command({ name: 'never-added', run: () => ({ note: 'unreachable' }) });
  throw new Error('activate failed on purpose');
}
