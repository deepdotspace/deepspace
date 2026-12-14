import type { YjsDocKey } from '../types'

export function getYjsDocKey(collection: string, recordId: string, fieldName: string): YjsDocKey {
  return `${collection}:${recordId}:${fieldName}`
}

/** Parse a Yjs doc key (collection:recordId:fieldName). recordId may contain colons. */
export function parseYjsDocKey(
  docKey: YjsDocKey,
): { collection: string; recordId: string; fieldName: string } | null {
  const firstColon = docKey.indexOf(':')
  const lastColon = docKey.lastIndexOf(':')
  if (firstColon === -1 || lastColon === -1 || firstColon === lastColon) return null
  return {
    collection: docKey.slice(0, firstColon),
    recordId: docKey.slice(firstColon + 1, lastColon),
    fieldName: docKey.slice(lastColon + 1),
  }
}
