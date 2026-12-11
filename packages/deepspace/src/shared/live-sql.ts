/** A live room query preserves duplicate column names and positional SQLite values. */
export interface LiveSqlResult {
  columns: string[]
  rows: (string | number | null | number[])[][]
  rowsRead: number
  rowsWritten: number
  truncated: boolean
  precisionWarning?: string
}

export const LIVE_SQL_PRECISION_WARNING =
  'Live SQL may round large numeric results. Use CAST(column AS TEXT) in a SELECT for exact integers.'

function isSqlValue(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (Array.isArray(value) &&
      value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255))
  )
}

function isRowCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isLiveSqlResult(value: unknown): value is LiveSqlResult {
  if (!value || typeof value !== 'object') return false
  const { columns, rows, rowsRead, rowsWritten, truncated, precisionWarning } =
    value as Partial<LiveSqlResult>
  return (
    Array.isArray(columns) &&
    columns.every((name) => typeof name === 'string') &&
    Array.isArray(rows) &&
    rows.every(
      (row) => Array.isArray(row) && row.length === columns.length && row.every(isSqlValue),
    ) &&
    isRowCount(rowsRead) &&
    isRowCount(rowsWritten) &&
    typeof truncated === 'boolean' &&
    (precisionWarning === undefined || typeof precisionWarning === 'string')
  )
}
