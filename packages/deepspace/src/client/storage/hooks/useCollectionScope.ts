import { useContext } from 'react'
import { RecordContext } from '../context'
import { useScopeRegistry, type ScopeEntry } from '../ScopeRegistry'

/**
 * The scope a record hook reads and writes `collection` through: the nearest
 * RecordScope when it registers the collection (the registry can still hold
 * the previous page's entry during navigation), else the registry's entry,
 * else the nearest scope. Throws when there is none, naming the hook.
 */
export function useCollectionScope(collection: string, hook: string): ScopeEntry {
  const registry = useScopeRegistry()
  const local = useContext(RecordContext)
  const scope = local?.registeredCollections?.has(collection)
    ? local
    : (registry?.resolve(collection) ?? local)
  if (!scope) {
    throw new Error(
      `${hook}('${collection}'): No scope found. Wrap this hook in a RecordScope that registers the collection.`,
    )
  }
  return scope
}
