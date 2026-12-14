// Keep internal field framing out of the public wire API.
export {
  MSG_SYNC,
  MSG_AWARENESS,
  MSG_SYNC_STEP1,
  MSG_SYNC_STEP2,
  MSG_SYNC_UPDATE,
  createEncoder,
  toUint8Array,
  writeVarUint,
  writeVarUint8Array,
  createDecoder,
  readVarUint,
  readVarUint8Array,
  hasContent,
  encodeSyncStep1,
  encodeSyncStep2,
  encodeUpdate,
  type SyncResult,
  handleSyncMessage,
  type AwarenessState,
  type AwarenessStates,
  type AwarenessOrigin,
  AWARENESS_OUTDATED_TIMEOUT_MS,
  Awareness,
  encodeAwarenessMessage,
  handleAwarenessMessage,
  getMessageType,
  YJS_DOCUMENT_DELETED_CLOSE_CODE,
  YjsDocumentDeletedError,
  YjsUpdateMissingDependenciesError,
  yjsRoomErrorStatus,
  yjsRoomErrorFromStatus,
} from './yjs'
export * from './constants'
export * from './messages'
export * from './types'
export * from './app-migrations'
export * from './app-availability'
