/**
 * The demo's git: the acme-api repository has the change its chats talk about
 * (session.ts tolerating clock skew), uncommitted; other folders are not repositories.
 */
import type { GitDiff, GitDiffScope, GitStatus } from '@wandr/protocol';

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

const DIFF: GitDiff = {
  files: [
    { path: 'src/auth/session.ts', kind: 'modified', added: 3, removed: 1, patch: SESSION_PATCH },
    { path: 'test/auth/refresh.test.ts', kind: 'modified', added: 2, removed: 1, patch: TEST_PATCH },
    // A new file: the working tree's diff shows it added; status calls it untracked.
    { path: 'docs/clock-skew.md', kind: 'added', added: 4, removed: 0, patch: NOTES_PATCH },
  ],
  added: 9,
  removed: 2,
};

function repoOf(cwd: string): string | undefined {
  return /\/code\/acme-api(\/|$)/.test(cwd) ? cwd.replace(/(\/code\/acme-api).*$/, '$1') : undefined;
}

export function demoGitStatus(cwd: string): GitStatus | null {
  const root = repoOf(cwd);
  if (root === undefined) return null;
  return {
    root,
    branch: 'fix/session-clock-skew',
    head: '4f1c2a9e07b3',
    upstream: 'origin/fix/session-clock-skew',
    ahead: 1,
    behind: 0,
    files: DIFF.files.map(({ patch: _patch, ...f }) => ({
      ...f,
      kind: f.kind === 'added' ? 'untracked' : f.kind,
      staged: false,
    })),
    added: DIFF.added,
    removed: DIFF.removed,
  };
}

export function demoGitDiff(cwd: string, scope: GitDiffScope, path?: string): GitDiff | string {
  if (repoOf(cwd) === undefined) return 'not in a git repository';
  // A turn changed the first two files; the working tree has the notes as well.
  const files = (scope.kind === 'turn' ? DIFF.files.slice(0, 2) : DIFF.files).filter(
    (f) => path === undefined || f.path === path,
  );
  return {
    files,
    added: files.reduce((n, f) => n + (f.added ?? 0), 0),
    removed: files.reduce((n, f) => n + (f.removed ?? 0), 0),
  };
}
