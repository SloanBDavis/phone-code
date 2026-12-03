import { focused, panes } from './nav';

/**
 * A browser panel's controls, for the keyboard (screens/shortcuts.tsx) and the Mac
 * app's menu: ⌘L goes to its address, ⌘R reloads it, ⌘[ and ⌘] go back and forward,
 * when its tile is the focused one.
 */
export interface BrowserControls {
  focusAddress: () => void;
  /** The page itself takes the keyboard (moving to the tile with the keyboard). */
  focusPage: () => void;
  back: () => void;
  forward: () => void;
  reload: () => void;
}

const byPane = new Map<number, BrowserControls>();

/** A panel's controls, in tile `k`, until the returned function is called. */
export function registerBrowser(k: number, controls: BrowserControls): () => void {
  byPane.set(k, controls);
  return () => {
    if (byPane.get(k) === controls) byPane.delete(k);
  };
}

/** The focused tile's browser, when it is one. */
export function focusedBrowser(): BrowserControls | undefined {
  const p = panes.peek()[focused.peek()];
  return p === undefined ? undefined : byPane.get(p.k);
}
