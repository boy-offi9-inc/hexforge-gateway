import path from "node:path";
import { realpath } from "node:fs/promises";

/**
 * Shared path containment guard, used by every writer that turns an
 * externally supplied id or filename into a path under WORKSPACES_ROOT.
 * Extracted from the inbox watcher so the guarantee is written once and
 * every caller inherits it: a hostile or malformed id can never steer a
 * write outside the workspace root.
 */

export function sanitizeWorkspaceId(workspaceId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId)) {
    throw new Error(`Invalid workspace id: ${JSON.stringify(workspaceId.slice(0, 64))}`);
  }
  return workspaceId;
}

/**
 * Joins segments under a root and proves the result is still inside it.
 * The regex in sanitizeWorkspaceId already rejects traversal shapes; this
 * is the containment check that makes the guarantee visible to both a
 * reader and a static analyzer: whatever the segments are, the returned
 * path is inside `root` or the call throws.
 */
export function resolveWithin(root: string, ...segments: string[]): string {
  const resolved = path.resolve(root, ...segments);
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Refusing path outside ${base}: ${JSON.stringify(resolved)}`);
  }
  return resolved;
}

function isInsideDir(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Realpaths the deepest ancestor of `p` that exists, returning that realpath
 * plus the not-yet-existing remainder joined back on lexically.
 */
async function deepestExistingReal(p: string): Promise<{ real: string; remainder: string }> {
  let current = path.resolve(p);
  let remainder = "";
  for (;;) {
    try {
      return { real: await realpath(current), remainder };
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return { real: current, remainder };
      remainder = path.join(path.basename(current), remainder);
      current = parent;
    }
  }
}

/**
 * Realpath-aware containment check, for operations that follow symlinks
 * (mkdir/writeFile/rm). Resolves the final target's realpath - or, for a
 * target that does not exist yet, the realpath of its deepest existing
 * ancestor plus the lexical remainder - and proves it is inside `root`.
 * Returns the lexical path the caller asked for: the write/delete happens
 * exactly where requested, but only after containment was proven on the
 * real location. Throws if the target escapes `root` through a symlink.
 */
export async function resolveWithinReal(root: string, target: string): Promise<string> {
  const base = path.resolve(root);
  const baseReal = (await deepestExistingReal(base)).real;
  const resolved = await deepestExistingReal(path.resolve(target));
  const finalPath = path.resolve(resolved.real, resolved.remainder);
  if (!isInsideDir(baseReal, finalPath)) {
    throw new Error(`Refusing path outside ${base}: ${JSON.stringify(path.resolve(target))}`);
  }
  return path.resolve(target);
}
