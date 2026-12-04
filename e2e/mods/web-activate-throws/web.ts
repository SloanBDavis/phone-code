import type { WandrWeb } from '@wandr/mod-api';

export function activate(wandr: WandrWeb): void {
  wandr.slot('chat.actions', () => wandr.h(wandr.ui.HeaderButton, { icon: 'trash', label: 'Never shown' }));
  throw new Error('web activate failed on purpose');
}
