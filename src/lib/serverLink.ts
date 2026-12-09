/**
 * The office server's connection state. Pure, so the rule is tested.
 *
 * No automatic fallback (owner, 2026-12-03): the panel only ever uses the
 * server (the old load-everything way was removed on 2026-12-04). If the
 * office PC can't be reached the panel says "Server not connected" and keeps
 * checking; it never loads every order itself (that costs Firestore reads).
 */
export type ServerStatus = 'checking' | 'connected' | 'disconnected';

/** Missed checks in a row before a working connection counts as lost. */
export const MISSES_BEFORE_DISCONNECTED = 2;

/** State after one check of `<apiUrl>/health`. `misses` = failed checks in a row, this one included. */
export function statusAfterCheck(prev: ServerStatus, ok: boolean, misses: number): ServerStatus {
  if (ok) return 'connected';
  if (prev === 'connected' && misses < MISSES_BEFORE_DISCONNECTED) return 'connected';
  return 'disconnected';
}

/** How often to check: often while down (to come back quickly), calmly while up. */
export const checkEveryMs = (status: ServerStatus) => (status === 'connected' ? 30_000 : 10_000);
