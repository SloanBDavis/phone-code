import { effect, signal } from '@preact/signals';
import { host } from './state';
import { settings } from './storage';

const darkMq = matchMedia('(prefers-color-scheme: dark)');
const systemDark = signal(darkMq.matches);
darkMq.addEventListener('change', () => {
  systemDark.value = darkMq.matches;
});

export const resolvedTheme = signal<'dark' | 'light'>('dark');

/** Background colors per theme; mirrors --bg in tokens.css. */
const BG = { dark: '#0b0b0c', light: '#ffffff' } as const;

/**
 * The stylesheets of the computer's theme mods (ModInfo.theme), after the app's own
 * so their `:root` tokens win; kept in step with the mods running there.
 */
function modThemes(): void {
  const want = new Map<string, string>();
  for (const m of host.value?.mods ?? []) if (m.theme !== undefined) want.set(m.id, m.theme);
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[data-mod-theme]')) {
    const id = link.dataset.modTheme ?? '';
    if (want.get(id) === link.getAttribute('href')) want.delete(id);
    else link.remove();
  }
  for (const [id, href] of want) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.modTheme = id;
    document.head.append(link);
  }
}

export function startTheme(): void {
  effect(modThemes);
  // Styles loaded later (a screen's own) go before the mods' again, so the mods' still win.
  new MutationObserver((changes) => {
    const added = changes.some((c) =>
      [...c.addedNodes].some((n) => n instanceof HTMLElement && n.dataset.modTheme === undefined),
    );
    if (!added) return;
    const links = document.querySelectorAll<HTMLLinkElement>('link[data-mod-theme]');
    if (links.length > 0 && document.head.lastElementChild !== links[links.length - 1])
      for (const link of links) document.head.append(link);
  }).observe(document.head, { childList: true });
  effect(() => {
    const pref = settings.value.theme;
    const theme = pref === 'system' ? (systemDark.value ? 'dark' : 'light') : pref;
    resolvedTheme.value = theme;
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    // One theme-color meta that tracks the active theme (the static pair in
    // index.html covers first paint).
    for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
      m.content = BG[theme];
    }
  });
}
