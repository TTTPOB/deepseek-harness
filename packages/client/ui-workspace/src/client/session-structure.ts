/** Workspace rows and retention depend on list structure, including the subagent catalog. */
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'

/**
 * @param previous - Last selected list.
 * @param next - Latest publication.
 * @returns Whether readers that ignore projection values may reuse the previous list.
 */
export function sameSessionStructure(previous: SessionListState, next: SessionListState): boolean {
  return previous.structureVersion !== undefined && previous.structureVersion === next.structureVersion
}

/**
 * @param list - Session list for this navigation service.
 * @param reconcile - Recheck selection or retention on structural changes.
 * @returns Unsubscribe callback.
 */
export function subscribeSessionStructure(list: ISessions['list'], reconcile: () => void): () => void {
  let version = list.getSnapshot().structureVersion
  return list.subscribe(() => {
    const next = list.getSnapshot().structureVersion
    if (version !== undefined && version === next) return
    version = next
    reconcile()
  })
}
