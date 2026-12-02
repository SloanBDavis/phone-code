/**
 * The demo's git: acme-api has the change its chats talk about (session.ts
 * tolerating clock skew) and site the Vite 6 migration, both not committed
 * yet; other folders are not repositories.
 */
import type { GitDiff, GitDiffFile, GitDiffScope, GitStatus } from '@wandr/protocol';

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
    upstream: `origin/${repo.branch}`,
    ahead: repo.ahead,
    behind: 0,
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
