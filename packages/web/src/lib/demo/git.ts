/**
 * The demo's git: acme-api has the change its chats talk about (session.ts
 * tolerating clock skew) and site the Vite 6 migration, both not committed
 * yet; other folders are not repositories.
 */
import type {
  GitDiff,
  GitDiffFile,
  GitDiffScope,
  GitPr,
  GitPrInfo,
  GitStatus,
  SessionWorktree,
} from '@wandr/protocol';

const SESSION_PATCH = `@@ -12,9 +12,11 @@ export class SessionStore {
   }

   assertFresh(session: Session): void {
-    if (session.expiresAt < Date.now()) {
+    // Tokens minted on another host can be a few seconds ahead of us.
+    const skewMs = 30_000;
+    if (session.expiresAt + skewMs < Date.now()) {
       throw new SessionExpired(session.id);
     }
   }
`;

const TEST_PATCH = `@@ -4,7 +4,8 @@ import { SessionStore } from '../../src/auth/session';
 describe('refresh', () => {
   it('accepts a token minted slightly in the future', () => {
-    const store = new SessionStore({ ttlMs: 0 });
+    const store = new SessionStore({ ttlMs: 60_000 });
+    vi.setSystemTime(Date.now() - 10_000);
     expect(() => store.assertFresh(fixture())).not.toThrow();
   });
 });
`;

const NOTES_PATCH = `@@ -0,0 +1,4 @@
+# Clock skew
+
+Sessions minted on another host may be ahead by a few seconds.
+We accept up to 30s of skew before treating a session as expired.
`;

const PKG_PATCH = `@@ -14,9 +14,9 @@
   "devDependencies": {
-    "vite": "^5.4.11",
-    "@vitejs/plugin-react": "^4.3.4",
+    "vite": "^6.0.7",
+    "@vitejs/plugin-react": "^4.3.4",
     "sass": "^1.83.0",
     "typescript": "^5.7.2"
   }
 }
`;

const VITE_PATCH = `@@ -1,12 +1,10 @@
 import { defineConfig } from 'vite';
 import react from '@vitejs/plugin-react';

 export default defineConfig({
   plugins: [react()],
-  css: {
-    preprocessorOptions: {
-      scss: { additionalData: \`@import "tokens";\` },
-    },
-  },
+  css: { preprocessorOptions: { scss: { api: 'modern-compiler' } } },
   build: { target: 'es2022' },
 });
`;

const SCSS_PATCH = `@@ -1,4 +1,4 @@
-@import 'tokens';
+@use 'tokens' as *;

 body {
   font: 16px/1.5 $font-body;
`;

interface DemoRepo {
  branch: string;
  head: string;
  ahead: number;
  /** Has an upstream branch (it was pushed). */
  pushed: boolean;
  pr?: GitPr;
  /** Not committed. */
  files: GitDiffFile[];
  /** What the chat's last turn changed (its TurnChanges.checkpoint is `demo-<repo>`). */
  turn: string[];
}

const REPOS: Record<string, DemoRepo> = {
  'acme-api': {
    branch: 'fix/session-clock-skew',
    head: '4f1c2a9e07b3',
    ahead: 1,
    pushed: true,
    pr: {
      number: 418,
      url: 'https://github.com/acme/api/pull/418',
      title: 'Tolerate 30s of clock skew in session expiry',
      state: 'open',
      draft: false,
      base: 'main',
      checks: 'failing',
    },
    files: [
      { path: 'src/auth/session.ts', kind: 'modified', added: 3, removed: 1, patch: SESSION_PATCH },
      { path: 'test/auth/refresh.test.ts', kind: 'modified', added: 2, removed: 1, patch: TEST_PATCH },
      // A new file: the working tree's diff shows it added; status calls it untracked.
      { path: 'docs/clock-skew.md', kind: 'added', added: 4, removed: 0, patch: NOTES_PATCH },
    ],
    turn: ['src/auth/session.ts', 'test/auth/refresh.test.ts'],
  },
  site: {
    branch: 'vite-6',
    head: '9b07d51c2e44',
    ahead: 0,
    pushed: false,
    files: [
      { path: 'package.json', kind: 'modified', added: 2, removed: 2, patch: PKG_PATCH },
      { path: 'vite.config.ts', kind: 'modified', added: 1, removed: 5, patch: VITE_PATCH },
      { path: 'src/styles/main.scss', kind: 'modified', added: 1, removed: 1, patch: SCSS_PATCH },
    ],
    turn: ['package.json', 'vite.config.ts', 'src/styles/main.scss'],
  },
};

function repoOf(cwd: string): { root: string; repo: DemoRepo } | undefined {
  const m = /^(.*\/code\/([^/]+))(\/|$)/.exec(cwd);
  const repo = m?.[2] === undefined ? undefined : REPOS[m[2]];
  return m?.[1] === undefined || repo === undefined ? undefined : { root: m[1], repo };
}

const total = (files: GitDiffFile[]): GitDiff => ({
  files,
  added: files.reduce((n, f) => n + (f.added ?? 0), 0),
  removed: files.reduce((n, f) => n + (f.removed ?? 0), 0),
});

export function demoGitStatus(cwd: string): GitStatus | null {
  const found = repoOf(cwd);
  if (found === undefined) return null;
  const { root, repo } = found;
  const sum = total(repo.files);
  return {
    root,
    branch: repo.branch,
    head: repo.head,
    ...(repo.pushed ? { upstream: `origin/${repo.branch}`, ahead: repo.ahead, behind: 0 } : {}),
    files: repo.files.map((f) => ({
      path: f.path,
      kind: f.kind === 'added' ? 'untracked' : f.kind,
      staged: false,
      added: f.added ?? 0,
      removed: f.removed ?? 0,
    })),
    added: sum.added,
    removed: sum.removed,
  };
}

export function demoGitDiff(cwd: string, scope: GitDiffScope, path?: string): GitDiff | string {
  const found = repoOf(cwd);
  if (found === undefined) return 'not in a git repository';
  const { repo } = found;
  const files = repo.files
    .filter((f) => scope.kind === 'worktree' || repo.turn.includes(f.path))
    .filter((f) => path === undefined || f.path === path);
  return total(files);
}

/** What the demo does for the git requests that change something, and the drafts. */
export function demoGitAct(
  cwd: string,
  req:
    | { t: 'git.commit'; message: string; paths?: string[] }
    | { t: 'git.push' }
    | { t: 'git.draft'; kind: 'commit' | 'pr' }
    | { t: 'git.pr' }
    | { t: 'git.createPr'; title: string; draft?: boolean },
): GitStatus | GitPr | GitPrInfo | { text: string } | string {
  const found = repoOf(cwd);
  if (found === undefined) return 'not in a git repository';
  const { repo } = found;
  switch (req.t) {
    case 'git.commit':
      repo.files = req.paths === undefined ? [] : repo.files.filter((f) => !req.paths?.includes(f.path));
      repo.turn = [];
      repo.ahead += 1;
      return demoGitStatus(cwd) ?? 'not in a git repository';
    case 'git.push':
      repo.pushed = true;
      repo.ahead = 0;
      return demoGitStatus(cwd) ?? 'not in a git repository';
    case 'git.draft':
      return {
        text:
          req.kind === 'commit'
            ? repo.branch === 'vite-6'
              ? 'Move the site to Vite 6\n\nSass uses the modern compiler, so tokens come in with @use instead of\nan injected @import.'
              : 'Tolerate 30s of clock skew in session expiry\n\nTokens minted on another host can be slightly ahead of this one.'
            : `${repo.branch === 'vite-6' ? 'Move the site to Vite 6' : 'Tolerate clock skew in session expiry'}\n\n## What\n\n- Upgrades the build and its config.\n\n## Testing\n\n- \`npm run build\` and the preview.`,
      };
    case 'git.pr':
      return repo.pr === undefined ? {} : { pr: repo.pr };
    case 'git.createPr':
      repo.pushed = true;
      repo.ahead = 0;
      repo.pr = {
        number: 52,
        url: 'https://github.com/acme/site/pull/52',
        title: req.title,
        state: 'open',
        draft: req.draft === true,
        base: 'main',
        checks: 'pending',
      };
      return repo.pr;
    default:
      return 'unknown request';
  }
}

/** A demo chat's worktree (the daemon's git/worktrees.ts names them the same way). */
export function demoWorktree(cwd: string, name: string | undefined): SessionWorktree {
  const slug =
    (name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'chat';
  const root = repoOf(cwd)?.root ?? cwd;
  const home = root.replace(/\/code\/.*$/, '');
  return {
    branch: `wandr/${slug}`,
    path: `${home}/.wandr/worktrees/${root.split('/').at(-1) ?? 'repo'}-3f9a1c2e/${slug}`,
    repo: root,
  };
}
