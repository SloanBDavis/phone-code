/**
 * Shortcuts in the app: something in each of the app's places (a chat's
 * header, the chips under the message box, Settings, the foot of the sidebar),
 * each asking the mod's daemon code (daemon.ts) with `wandr.call`.
 */
import type { WandrWeb } from '@wandr/mod-api';
import type { Stats } from './daemon.ts';
import { pings } from './format.ts';

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function activate(wandr: WandrWeb): () => void {
  const { ui, useEffect, useState } = wandr;

  /** The daemon's count, shared by every place that shows it. */
  let latest: Stats | undefined;
  const listeners = new Set<(s: Stats) => void>();
  const setStats = (s: Stats): void => {
    latest = s;
    for (const listen of listeners) listen(s);
  };
  function useStats(): Stats | undefined {
    const [stats, set] = useState(latest);
    useEffect(() => {
      listeners.add(set);
      void wandr.call<Stats>('stats').then(setStats);
      return () => listeners.delete(set);
    }, []);
    return stats;
  }

  const ping = async (title: string): Promise<void> => {
    try {
      const reply = await wandr.call<{ text: string; stats: Stats }>('ping', { title });
      setStats(reply.stats);
      if (!reply.stats.quiet) ui.toast(reply.text, 'check');
    } catch (err) {
      ui.toast(message(err), 'warn');
    }
  };

  wandr.slot('chat.actions', ({ chat }) => (
    <ui.HeaderButton icon="bolt" label="Ping the computer" onClick={() => void ping(chat.title)} />
  ));

  wandr.slot('composer.chips', ({ insert }) => (
    <ui.Chip icon="flask" label="Add tests" onClick={() => insert('Please add tests for this change.')} />
  ));

  wandr.slot(
    'settings.section',
    () => {
      const stats = useStats();
      return (
        <>
          <ui.SwitchRow
            icon="bell"
            title="Quiet pings"
            subtitle="Ping without a message"
            checked={stats?.quiet === true}
            disabled={stats === undefined}
            onChange={(quiet) => void wandr.call<Stats>('quiet', { quiet }).then(setStats)}
          />
          <ui.Row icon="bolt" title="Pings" value={stats === undefined ? '…' : String(stats.pings)} />
          <ui.Row
            icon="warn"
            title="Try a call that fails"
            onClick={() => void wandr.call('fail').catch((err: unknown) => ui.toast(message(err), 'warn'))}
          />
        </>
      );
    },
    { title: 'Shortcuts' },
  );

  wandr.slot('sidebar.footer', () => {
    const stats = useStats();
    return (
      <ui.Row
        icon="bolt"
        title="Ping the computer"
        subtitle={stats === undefined ? 'Shortcuts' : `${pings(stats.pings)} so far`}
        onClick={() => void ping('the sidebar')}
      />
    );
  });

  wandr.log.info(`ready on a ${wandr.device.type}${wandr.device.computer ? ', on the computer' : ''}`);
  return () => wandr.log.info('stopped');
}
