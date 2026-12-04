/** A component that throws (taken away by itself, and reported), and one that works. */
import type { WandrWeb } from '@wandr/mod-api';

export function activate(wandr: WandrWeb): void {
  wandr.slot('chat.actions', () => {
    throw new Error('this button is broken on purpose');
  });
  wandr.slot('composer.chips', () => <wandr.ui.Chip icon="check" label="Still here" />);
}
