import { describe, expect, it } from 'vitest'
import type { ArgsDef, CommandDef } from 'citty'
import { parseCommandArgs, selectCommand } from '../invocation'

const args: ArgsDef = {
  app: { type: 'string', alias: 'a' },
  env: { type: 'string', alias: 'e' },
  limit: { type: 'string' },
  'password-stdin': { type: 'boolean' },
  json: { type: 'boolean', default: false },
  key: { type: 'positional', required: true },
}
const root: CommandDef = { subCommands: { secrets: { subCommands: { get: { args } } } } }
function parse(...argv: string[]) {
  const selected = selectCommand(root, argv)
  expect(selected.path).toEqual(['secrets', 'get'])
  return parseCommandArgs(selected.path.join(' '), selected.rawArgs, args)
}

describe('command invocation', () => {
  it('preserves values and aliases across group boundaries', () => {
    expect(
      parse('--json', 'secrets', '--env', 'get', 'get', 'KEY', '--passwordStdin'),
    ).toMatchObject({ env: 'get', key: 'KEY', json: true, 'password-stdin': true })
    expect(parse('-a', 'demo', 'secrets', 'get', '--no-json', 'KEY')).toMatchObject({
      app: 'demo',
      key: 'KEY',
      json: false,
    })
    expect(parse('secrets', '--env=test', 'get', '--', '-KEY')).toMatchObject({
      env: 'test',
      key: '-KEY',
    })
  })
  it.each(['--limitt', '--jsonn', '--drynrun', '--key', '--no-app'])(
    'rejects %s before binding required positionals',
    (flag) => {
      expect(() => parse('secrets', 'get', flag)).toThrow(/Unknown option/)
    },
  )
  it('rejects ambiguity, missing values and extra positionals', () => {
    expect(() => parse('secrets', '--app=one', 'get', 'KEY', '-a', 'two')).toThrow(/only once/)
    expect(() => parse('secrets', 'get', 'KEY', '--app', '--json')).toThrow(/Missing value/)
    expect(() => parse('secrets', 'get', 'KEY', '--json=maybe')).toThrow(/true or false/)
    expect(() => parse('secrets', 'get', 'KEY', 'extra')).toThrow(/Too many/)
    expect(() => parse('secrets', 'get', '--json')).toThrow(/required/)
  })
})
