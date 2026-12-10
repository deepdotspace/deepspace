/**
 * Who a record operation runs as. `rbac: false` skips the role checks: server
 * actions and cron (already authorized at the app level, `X-App-Action`) and
 * the room's own writes.
 */
export interface RecordCaller {
  userId: string
  role: string
  rbac: boolean
}
