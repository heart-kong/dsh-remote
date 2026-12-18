/**
 * Sandbox grants for `.code-workspace` aggregate sessions: a session whose
 * workspace is the aggregate directory writes through symlinks to the original
 * repositories, and DSH's sandbox canonicalizes paths, so those targets must
 * be registered as extra writable roots or the writes are denied as outside
 * the session workspace.
 *
 * @module dsh-remote-companion/workspace-roots
 */

import { codeWorkspaceWritableRoots } from './code-workspace.ts'

/** The slice of DSH's `sandboxPolicy` service used here (0.3 adds the registration API). */
export interface WritableRootPolicy {
  registerWritableRoot?(session: object, directory: string): () => void
}

interface SessionWithCwd {
  header?: { cwd?: unknown }
}

/**
 * Grant one live session write access to the physical repositories behind its
 * `.code-workspace` aggregate workspace.
 * @param policy - the session's `sandboxPolicy` service, when the host has one.
 * @param session - the live session whose header carries the aggregate cwd.
 * @param warn - receives a failed registration instead of throwing inside a `session/created` listener, which would veto session creation.
 * @returns the grant disposers to release when the session is disposed.
 */
export function grantCodeWorkspaceRoots(policy: unknown, session: object & SessionWithCwd, warn?: (message: string) => void): (() => void)[] {
  const register = (policy as WritableRootPolicy | undefined)?.registerWritableRoot
  const cwd = session.header?.cwd
  if (typeof register !== 'function' || typeof cwd !== 'string' || cwd === '') return []
  const roots = codeWorkspaceWritableRoots(cwd)
  if (roots.length === 0) return []
  const disposers: (() => void)[] = []
  for (const root of roots) {
    try {
      disposers.push(register.call(policy, session, root))
    } catch (error) {
      warn?.(`could not grant ${root} as a writable root: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return disposers
}
