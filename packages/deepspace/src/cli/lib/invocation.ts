import { parseArgs } from 'node:util'
import type { ArgsDef, CommandDef, ParsedArgs } from 'citty'
import { InputError } from './cli-errors'

interface Option {
  name: string
  type: 'boolean' | 'string'
  negative: boolean
}

function optionsFor(defs: ArgsDef): Map<string, Option> {
  const options = new Map<string, Option>()
  for (const [name, def] of Object.entries(defs)) {
    if (def.type === 'positional') continue
    const type = def.type === 'boolean' ? 'boolean' : 'string'
    const alias = 'alias' in def ? def.alias : undefined
    const aliases = Array.isArray(alias) ? alias : alias ? [alias] : []
    const camel = name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    const kebab = name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
    for (const key of [name, camel, kebab, ...aliases]) {
      options.set(key, { name, type, negative: false })
      if (type === 'boolean') options.set('no-' + key, { name, type, negative: true })
    }
  }
  return options
}

// A value before the command path can itself look like a command. Only
// consume it when all descendants declaring this option agree on its arity.
function takesValue(group: CommandDef, flag: string): boolean {
  const types = new Set<Option['type']>()
  function visit(command: CommandDef): void {
    const option = optionsFor((command.args ?? {}) as ArgsDef).get(flag)
    if (option) types.add(option.type)
    for (const child of Object.values(command.subCommands ?? {})) visit(child as CommandDef)
  }
  visit(group)
  if (types.size > 1)
    throw new InputError('Place this option after the command name: -' + flag, 'ambiguous_option')
  return types.has('string')
}

/** Citty discards everything before each subcommand. Resolve the path once
 * and give the executable leaf every option, in the order it was supplied. */
export function selectCommand(root: CommandDef, argv: string[]) {
  let command = root
  const path: string[] = []
  const prefix: string[] = []
  let index = 0
  while (command.subCommands && index < argv.length) {
    const word = argv[index++]
    if (word.startsWith('-')) {
      if (word === '--') throw new InputError('Specify a command before --.', 'no_command')
      prefix.push(word)
      const flag = word.replace(/^--?/, '')
      if (!word.includes('=') && takesValue(command, flag)) {
        if (index === argv.length || argv[index].startsWith('-')) {
          throw new InputError('Missing value for ' + word, 'missing_argument')
        }
        prefix.push(argv[index++])
      }
      continue
    }
    const children = command.subCommands as Record<string, CommandDef>
    path.push(word)
    if (!Object.hasOwn(children, word)) {
      return { command: null, path, rawArgs: [...prefix, ...argv.slice(index)] }
    }
    command = children[word]
  }
  return { command, path, rawArgs: [...prefix, ...argv.slice(index)] }
}

/** Bind against the same static definitions that render help. Retain each
 * token until aliases, duplicates and option values have been checked. */
export function parseCommandArgs(path: string, rawArgs: string[], defs: ArgsDef): ParsedArgs {
  const options = optionsFor(defs)
  const { tokens, positionals } = parseArgs({
    args: rawArgs,
    options: Object.fromEntries([...options].map(([key, { type }]) => [key, { type }])),
    allowPositionals: true,
    strict: false,
    tokens: true,
  })
  const values = new Map<string, string | boolean>()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    const option = options.get(token.name)
    if (!option) {
      const valid = Object.keys(defs).filter((key) => defs[key].type !== 'positional').sort()
      throw new InputError(
        `Unknown option: ${token.rawName}. ${path} accepts: ${valid.join(', ') || '(none)'}.`,
        'unknown_option',
      )
    }
    const { name, type, negative } = option
    const raw = token.value
    let value: string | boolean
    if (type === 'boolean') {
      if (raw !== undefined && (negative || !['true', 'false'].includes(raw))) {
        throw new InputError('Expected true or false for --' + name, 'invalid_flags')
      }
      value = !negative && raw !== 'false'
    } else {
      if (raw === undefined || (!token.inlineValue && /^--|^-[a-zA-Z]/.test(raw))) {
        throw new InputError(
          `Missing value for --${name}. Use --${name}=VALUE for values starting with a dash.`,
          'missing_argument',
        )
      }
      value = raw
    }
    if (values.has(name) && (type !== 'boolean' || values.get(name) !== value)) {
      throw new InputError('Supply --' + name + ' only once.', 'conflicting_option')
    }
    values.set(name, value)
  }
  let index = 0
  for (const [name, def] of Object.entries(defs)) {
    const positional = def.type === 'positional'
    const value = (positional ? positionals[index++] : values.get(name)) ?? def.default
    if (value === undefined) {
      if (def.required ?? positional) {
        throw new InputError(
          'Missing required argument: ' + (positional ? name.toUpperCase() : '--' + name),
          'missing_argument',
        )
      }
      continue
    }
    if (def.type === 'enum' && def.options && !def.options.includes(String(value))) {
      throw new InputError(
        'Invalid value for --' + name + '. Expected ' + def.options.join(', '),
        'invalid_argument',
      )
    }
    values.set(name, value)
  }
  if (positionals.length > index && path !== 'secrets set' && path !== 'secrets delete') {
    if (path === 'data sql')
      throw new InputError('Supply one SQL statement as a single quoted argument.', 'invalid_query')
    throw new InputError(
      'Too many arguments for ' + path + '. Check --help.',
      'unexpected_argument',
    )
  }
  return { ...Object.fromEntries(values), _: positionals } as ParsedArgs
}
