/**
 * A session's working folder as the knowledge store and the Sessions chooser name it
 * (docs/extensions/silica.md → "Folders"). One rule, **byte-identical** in
 * `packages/server/src/knowledge/folder.ts` and `packages/web/src/lib/knowledge-folder.ts` (a web
 * test fails if they differ), so the chooser's In folder and the store's `folder` fact agree.
 * No imports, so the copies can match.
 */

/**
 * A home folder as an absolute path: the PII filter's rule (`/Users/<name>`, `/home/<name>`,
 * `C:/Users/<name>`), in any case (Windows ignores it), but not macOS's `/Users/Shared`.
 */
const HOME = /^(?:[A-Za-z]:)?\/(?:users|home)\/(?!shared(?:\/|$))[^/]+(?=\/|$)/i;

/**
 * What the PII filter leaves of a home folder whose name holds a space (`/Users/Ann Lee` → `~ Lee`,
 * its rule stops at whitespace), and a shell's `~name`: the first segment, starting with `~`, is home.
 */
const TILDE = /^~[^/]+(?=\/|$)/;

/**
 * A working folder as the store holds it: relative to the home folder of the host that recorded
 * it, written `~/a/b/c`; a folder outside home as recorded; empty when unknown or when it is the
 * home folder itself (or `/`), which says nothing. Separators become `/`, repeated and trailing
 * ones go. Pure, by the shape of the path alone (the PII filter's home rule, which also gives the
 * `~` most records already hold), so the store never holds a user's home path and never depends
 * on the machine that renders it. A gloved session's is `/work`, glove's mount inside the sandbox,
 * kept as recorded: the session's folder on the host is only in glove's registry.
 */
export function folderOf(cwd: string): string {
  // A UNC path keeps its leading `//`, or it would read as a local folder.
  const path = cwd.trim().replace(/\\/g, '/').replace(/(?<!^)\/{2,}/g, '/').replace(/(.)\/+$/, '$1');
  const folder = path.replace(HOME, '~').replace(TILDE, '~');
  return folder === '~' || folder === '/' || /^[A-Za-z]:\/?$/.test(folder) ? '' : folder;
}

/** The names in a folder, in order: every segment but `~` and a drive letter, the last 8 at most. */
export function folderNames(folder: string): string[] {
  const names = folder.split('/').filter((n) => n !== '' && !n.startsWith('~') && !/^[A-Za-z]:$/.test(n));
  return names.slice(-8);
}
