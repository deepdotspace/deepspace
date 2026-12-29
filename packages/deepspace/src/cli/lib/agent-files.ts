import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { AGENT_FILE_LIMITS, AGENT_HTTP_LIMITS } from '../../shared/agent-tool-protocol'
import { Refusal } from './cli-errors'

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

async function readInput(path: string, text = false) {
  const chunks: Buffer[] = []
  let size = 0
  try {
    const source = path === '-' ? process.stdin : createReadStream(path)
    for await (const chunk of source) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > AGENT_FILE_LIMITS.requestBytes)
        throw new Refusal(
          `File exceeds ${AGENT_FILE_LIMITS.requestBytes} bytes. Use private app files for larger objects.`,
          'input_too_large',
        )
      chunks.push(buffer)
    }
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal(`Could not read input file '${path}'.`, 'input_file_unreadable')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: text }).decode(Buffer.concat(chunks))
  } catch {
    throw new Refusal('File must contain valid UTF-8.', 'invalid_input_encoding')
  }
}

export interface AgentInput {
  input?: string
  inputFile?: string
  textFile?: string
}

export async function resolveAgentInput({
  input,
  inputFile,
  textFile,
}: AgentInput): Promise<unknown> {
  if (input != null && inputFile != null)
    throw new Refusal('Pass either inline JSON or a JSON file.', 'conflicting_input_args')
  if (input && Buffer.byteLength(input) > AGENT_HTTP_LIMITS.requestBytes)
    throw new Refusal(
      'Inline input exceeds 1 MiB. Use --input-file for larger inputs.',
      'input_too_large',
    )
  const field = textFile?.split('=', 1)[0]
  const path = textFile?.slice((field?.length ?? 0) + 1)
  if (
    textFile != null &&
    (!path || !field || !/^[a-zA-Z_][\w-]*$/.test(field) || Object.hasOwn(Object.prototype, field))
  )
    throw new Refusal(
      'Use --text-file FIELD=PATH for one top-level string field.',
      'invalid_text_file',
    )
  if (path === '-' && inputFile === '-')
    throw new Refusal('Only one input may use stdin.', 'conflicting_input_args')
  const raw = inputFile == null ? (input ?? '{}') : await readInput(inputFile)
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Refusal('Input is not valid JSON.', 'invalid_input_json')
  }
  if (field && path) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value, field))
      throw new Refusal(
        'Use a JSON object and leave the text field out of it.',
        'conflicting_input_args',
      )
    return { ...value, [field]: await readInput(path, true) }
  }
  return value
}

export function serializeAgentInput(input: unknown, file: boolean) {
  let body: string
  try {
    body = JSON.stringify({ input })
  } catch {
    throw new Refusal('Input is nested too deeply.', 'invalid_input_json')
  }
  const limit = file ? AGENT_FILE_LIMITS.requestBytes : AGENT_HTTP_LIMITS.requestBytes
  const size = Buffer.byteLength(body)
  if (size > limit)
    throw new Refusal(
      `Serialized tool request is ${size} bytes. The ${limit}-byte limit includes JSON escapes and the input envelope. ` +
        (file
          ? 'Use a private app file and a tool that accepts its reference.'
          : 'Use --input-file for larger requests.'),
      'input_too_large',
    )
  return body
}

/** Retry only idempotent part writes. Each reply names the next byte,
 * including when an earlier process already sent several parts. */
export async function stageAgentInput(body: string, send: (init: RequestInit) => Promise<unknown>) {
  const bytes = Buffer.from(body)
  const headers = { 'x-deepspace-sha256': sha256(bytes), 'x-deepspace-size': String(bytes.length) }
  const { chunkBytes } = AGENT_FILE_LIMITS
  for (let offset = 0; offset < bytes.length; ) {
    const end = Math.min(offset + chunkBytes, bytes.length)
    const put = () =>
      send({
        method: 'PUT',
        headers: {
          ...headers,
          'x-deepspace-offset': String(offset),
          'content-type': 'application/octet-stream',
        },
        body: bytes.subarray(offset, end),
      })
    const reply = await put().catch((err) => {
      if (err instanceof Refusal && err.code === 'agent_network_error') return put()
      throw err
    })
    const next = reply as { ok?: unknown; offset?: unknown } | null
    if (
      next?.ok !== true ||
      typeof next.offset !== 'number' ||
      !Number.isSafeInteger(next.offset) ||
      next.offset < end ||
      next.offset > bytes.length ||
      (next.offset !== bytes.length && next.offset % chunkBytes)
    )
      throw new Refusal(
        'The app returned an invalid upload offset. No tool ran.',
        'invalid_upload_offset',
      )
    offset = next.offset
  }
  return { ...headers, 'x-deepspace-upload': 'complete' }
}

function afterCall(reason: string) {
  return new Refusal(
    'The tool ran. ' + reason + ' Verify the saved state before retrying.',
    'agent_output_failed',
    { actionRequired: true, extra: { toolRan: true } },
  )
}

/** Preflight before a possible mutation. A same-directory hard link publishes
 * only complete bytes and refuses even a concurrent writer or a dangling symlink. */
export async function withAgentOutput<T>(
  path: string,
  field: string | undefined,
  run: (
    save: (result: unknown) => Promise<{ outputFile: string; bytes: number; sha256: string }>,
  ) => Promise<T>,
) {
  if (
    !path ||
    path === '-' ||
    /[\\/]$/.test(path) ||
    (field !== undefined && !/^[\w-]+(?:\.[\w-]+)*$/.test(field))
  )
    throw new Refusal(
      'Use a new --output-file path and an optional dotted --output-field.',
      'invalid_output_file',
    )
  let dir: string
  try {
    if (
      await lstat(path).catch((err) => {
        if (err.code !== 'ENOENT') throw err
      })
    )
      throw new Refusal('Output file already exists. Choose a new path.', 'output_exists')
    dir = await mkdtemp(join(dirname(path), '.deepspace-result-'))
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('Cannot create an output file in that directory.', 'invalid_output_file')
  }
  try {
    return await run(async (result) => {
      let value = result
      if (field) {
        for (const part of field.split('.')) {
          if (!value || typeof value !== 'object' || !Object.hasOwn(value, part))
            throw afterCall('The requested output field is missing.')
          value = (value as Record<string, unknown>)[part]
        }
        if (typeof value !== 'string') throw afterCall('The requested output field is not text.')
        if (Buffer.from(value).toString('utf8') !== value)
          throw afterCall('The requested text cannot be saved as valid UTF-8.')
      }
      try {
        const contents = field ? (value as string) : JSON.stringify(value)
        const file = join(dir, 'result')
        await writeFile(file, contents, { flag: 'wx', mode: 0o600 })
        await link(file, path)
        return { outputFile: path, bytes: Buffer.byteLength(contents), sha256: sha256(contents) }
      } catch {
        throw afterCall('The result could not be saved. No existing file was replaced.')
      }
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
