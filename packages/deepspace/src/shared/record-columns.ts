/** Column names and stored values shared by SQLite queries and live subscriptions. */
import type { ColumnDefinition, ColumnInterpretation } from './types'

export interface ResolvedColumn {
  id: string
  name: string
  storage: 'number' | 'text'
  interpretation: ColumnInterpretation
  expression?: string
  readonly: boolean
  userBound?: boolean
  immutable?: boolean
  required?: boolean
  maxLength?: number
  default?: unknown
  timestampTrigger?: { field: string; value?: unknown }
}

export function columnId(name: string): string {
  return `col_${name.toLowerCase().replace(/[^a-z0-9]/g, '_')}`
}

export function resolveColumn(col: ColumnDefinition): ResolvedColumn {
  const interp: ColumnInterpretation =
    typeof col.interpretation === 'string'
      ? ({ kind: col.interpretation } as ColumnInterpretation)
      : col.interpretation
  return {
    id: col.id ?? columnId(col.name),
    name: col.name,
    storage: col.storage,
    interpretation: interp,
    expression: col.expression,
    readonly: !!col.expression,
    userBound: col.userBound,
    immutable: col.immutable,
    required: col.required,
    maxLength: col.maxLength,
    default: col.default,
    timestampTrigger: col.timestampTrigger,
  }
}

export function queryColumn(columns: ResolvedColumn[], field: string): ResolvedColumn | undefined {
  const id = columnId(field)
  return columns.find((column) => column.id === id || column.name === field)
}

export function coerceValue(
  value: unknown,
  storage: 'number' | 'text',
  interpretation: ColumnInterpretation,
): unknown {
  if (value === null || value === undefined) return null
  // An empty string is a value on a text column, not an absence (folding it
  // into NULL lost a field written as `''` and a `column.default = ''`). A
  // `number` column has nothing to store for it, so there it is NULL.
  if (value === '') return storage === 'text' ? '' : null
  return storage === 'text'
    ? coerceText(value, interpretation)
    : coerceNumber(value, interpretation)
}

function coerceText(value: unknown, interpretation: ColumnInterpretation): unknown {
  if (typeof value === 'string') return value
  if (interpretation.kind !== 'json') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

/**
 * A number column's value. Strings are read per interpretation (a boolean
 * word, a percentage, a currency amount, a date); one that doesn't parse is
 * stored as given, so nothing the caller sent is silently lost.
 */
function coerceNumber(value: unknown, interpretation: ColumnInterpretation): unknown {
  if (typeof value === 'number') return isFinite(value) ? value : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value !== 'string') return String(value)
  const text = value.trim()
  const parse = Object.hasOwn(NUMBER_PARSERS, interpretation.kind)
    ? NUMBER_PARSERS[interpretation.kind]
    : undefined
  return parse?.(text) ?? parseLooseNumber(text) ?? text
}

const BOOLEAN_WORDS: Record<string, 0 | 1> = { true: 1, '1': 1, yes: 1, false: 0, '0': 0, no: 0 }

/** Per-interpretation readings of a string; undefined falls through to a plain number, then the string itself. */
const NUMBER_PARSERS: Partial<Record<ColumnInterpretation['kind'], (text: string) => unknown>> = {
  boolean: (text) =>
    Object.hasOwn(BOOLEAN_WORDS, text.toLowerCase()) ? BOOLEAN_WORDS[text.toLowerCase()] : text,
  percent: (text) => {
    const match = /^(-?\d+(?:\.\d+)?)\s*%$/.exec(text)
    return match ? parseFloat(match[1]) / 100 : undefined
  },
  currency: (text) => {
    const amount = parseFloat(text.replace(/[^0-9.-]/g, ''))
    return isNaN(amount) ? text : amount
  },
  date: parseDateSeconds,
  datetime: parseDateSeconds,
}

function parseDateSeconds(text: string): unknown {
  const date = new Date(text)
  return isNaN(date.getTime()) ? text : epochSeconds(date)
}

function parseLooseNumber(text: string): number | undefined {
  const n = parseFloat(text.replace(/[$€£¥,\s]/g, ''))
  return !isNaN(n) && isFinite(n) ? n : undefined
}

/** Canonical numeric representation for date/datetime storage and triggers. */
export function epochSeconds(date: Date = new Date()): number {
  return Math.floor(date.getTime() / 1000)
}
