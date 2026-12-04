import type { Wandr } from '@wandr/mod-api';

export function activate(wandr: Wandr): void {
  wandr.on('turnEnd', () => {
    throw new Error('the turnEnd hook failed on purpose');
  });
  wandr.command({
    name: 'oops',
    description: 'Fails, on purpose',
    run: () => {
      throw new Error('this command always fails');
    },
  });
}
