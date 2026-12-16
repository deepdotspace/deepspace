/**
 * App-files limits, chunk planning, and failure reading — shared by every
 * caller of the files API: the browser hook (`client/storage/useR2Files.ts`),
 * the CLI (`cli/lib/app-files-api.ts`), the server handler
 * (`server/utils/scoped-r2-files.ts`), and the docs that quote them.
 *
 * There are three numbers here and they answer three different questions.
 * Conflating them is what produced the old 25 MiB per-file ceiling: that was
 * never a product decision, it was the size of one HTTP request leaking out as
 * a rule about files. A request is bounded by physics — Cloudflare rejects an
 * oversized body before any worker runs, and the worker's isolate is ~128 MiB.
 * A FILE is not, once it travels as a sequence of bounded requests.
 *
 * The other half of this module is failure reading. An upload refused at the
 * edge answers with a Cloudflare HTML page, which every caller used to feed
 * straight into `JSON.parse` and report as "Unexpected token '<' … is not
 * valid JSON". `describeFilesFailure` exists to make that impossible.
 */

/**
 * The largest single file the app-files API accepts.
 *
 * Reachable only through the multipart transport: a file above
 * {@link UPLOAD_PART_BYTES} is uploaded as a sequence of parts, so no request
 * and no isolate ever holds more than one part. Enforced by the shared handler
 * (`server/utils/scoped-r2-files.ts`) twice — once at init against the
 * declared total, so an impossible upload fails before a byte moves, and again
 * at complete against the assembled object, because the declared total is
 * client-supplied. Callers check it locally too, but only to fail early;
 * skipping the client check cannot widen what is accepted.
 */
export const MAX_APP_FILE_BYTES = 1024 * 1024 * 1024

/**
 * The most any ONE request body may carry — a whole small file on the
 * single-request path, or one part on the multipart path.
 *
 * This is the transport's real physical bound, and the only thing 25 MiB ever
 * meant. Above it the worker risks exhausting its isolate holding the body;
 * well above it (~100 MB) Cloudflare refuses the request before the worker
 * runs at all, which is why callers must read failures as text first.
 */
export const MAX_UPLOAD_REQUEST_BYTES = 25 * 1024 * 1024

/**
 * The part size clients chunk at, and the threshold above which they must.
 *
 * Below the {@link MAX_UPLOAD_REQUEST_BYTES} bound with headroom for the
 * request envelope, and comfortably inside R2's own part rules: parts must be
 * at least 5 MiB and every non-final part must be exactly the same size
 * (R2 errors 10011 / 10048). The server advertises this at init — a client
 * chunks at the size it is told, not at this constant, so the number can move
 * without stranding older callers mid-upload.
 */
export const UPLOAD_PART_BYTES = 20 * 1024 * 1024

/**
 * The highest part number the server accepts.
 *
 * The server derives the only valid part number and byte length from the
 * declared total and {@link UPLOAD_PART_BYTES}. The maximum part count is
 * therefore the exact number needed to reach the file ceiling.
 *
 * R2 allows 10,000 parts, so this is far inside what the API permits.
 */
export const MAX_UPLOAD_PARTS = uploadPartCount(MAX_APP_FILE_BYTES)

export function uploadPartCount(totalBytes: number): number {
  return Math.ceil(totalBytes / UPLOAD_PART_BYTES)
}

/**
 * The largest base64 payload the single-request JSON shape can carry.
 *
 * Derived from the ENCODED size, because that is what the request body is:
 * base64 spends 4 characters per 3 bytes, so a payload measured only by its
 * decoded size can sit under {@link MAX_UPLOAD_REQUEST_BYTES} and still
 * produce a body a third larger than the server will accept — a client check
 * that passes everything the server then refuses. Roughly 18.75 MiB.
 */
export const MAX_BASE64_UPLOAD_BYTES = Math.floor((MAX_UPLOAD_REQUEST_BYTES * 3) / 4)

/** Byte ranges for a chunked upload: `[start, end)`, `end` exclusive. */
export interface UploadPart {
  partNumber: number
  start: number
  end: number
}

/** One fixed layout for both chunking clients and the R2 admission check. */
export function uploadPartRange(totalBytes: number, partNumber: number): UploadPart {
  const start = (partNumber - 1) * UPLOAD_PART_BYTES
  return { partNumber, start, end: Math.min(start + UPLOAD_PART_BYTES, totalBytes) }
}

export function planUploadParts(totalBytes: number): UploadPart[] {
  return Array.from({ length: uploadPartCount(totalBytes) }, (_, i) => uploadPartRange(totalBytes, i + 1))
}

const GIB = 1024 * 1024 * 1024

/**
 * The customer-visible storage schedule, in bytes, PER ACCOUNT — the total an
 * owner's uploaded files may occupy across every app they own, not a budget
 * each app gets separately. This is the number the billing page advertises.
 *
 * Admitted by the shared files handler (`server/utils/scoped-r2-files.ts`),
 * which sums the owner's apps rather than the one being written to.
 *
 * It deliberately does NOT govern the repo store — see
 * `REPO_STORE_LIMIT_BYTES` below, and docs/platform/r2-storage.md.
 */
export const ACCOUNT_STORAGE_LIMIT_BYTES = {
  test: 0,
  free: 1 * GIB,
  starter: 10 * GIB,
  premium: 30 * GIB,
  admin: 100 * GIB,
} as const

/** The account storage limit for a billing tier; unknown or missing tiers get free. */
export function storageLimitForTier(tier: string | null | undefined): number {
  if (tier && Object.hasOwn(ACCOUNT_STORAGE_LIMIT_BYTES, tier)) {
    return ACCOUNT_STORAGE_LIMIT_BYTES[tier as keyof typeof ACCOUNT_STORAGE_LIMIT_BYTES]
  }
  return ACCOUNT_STORAGE_LIMIT_BYTES.free
}

/**
 * The repo store's budget, per app, flat across every tier.
 *
 * Two disjoint 200 MiB deploys leave 112 MiB for active Git packs and
 * rollback bundles. User uploads belong in the app-files allocation above.
 *
 * Being flat is the point. Tying it to the tier table meant every raise to the
 * customer-facing number silently multiplied platform-side storage per app,
 * and made a push depend on a billing lookup that could refuse it.
 */
export const REPO_STORE_LIMIT_BYTES = 512 * 1024 * 1024

/** The one storage-quota refusal sentence. `usedBytes` is net of any object
 *  the upload replaces, so an upsert is charged only for its growth. */
export function storageQuotaMessage(
  incomingBytes: number,
  usedBytes: number,
  limitBytes: number,
): string {
  const free = Math.max(0, limitBytes - usedBytes)
  return (
    `This upload needs ${formatBytes(incomingBytes)} but the app's file storage has ` +
    `${formatBytes(free)} free (${formatBytes(usedBytes)} of ${formatBytes(limitBytes)} used). ` +
    `Delete files with \`deepspace app files rm <key>\`, or upgrade the owner's plan.`
  )
}

/**
 * The largest single file a deploy may ship as a static asset.
 *
 * Cloudflare Static Assets refuses anything larger, so this is a hard edge of
 * the platform rather than a policy dial — which is why the CLI may check it
 * locally. It lives here so the deploy worker and the CLI cannot drift.
 */
export const MAX_DEPLOY_ASSET_FILE_BYTES = 25 * 1024 * 1024

/** Default budget for unique asset bytes. Only the worker knows the effective
 *  limit because an environment can override it with MAX_DEPLOY_TOTAL_BYTES. */
export const DEFAULT_MAX_TOTAL_DEPLOY_BYTES = 200 * 1024 * 1024

/** MIME types that must download rather than render in the app's origin. */
export const DANGEROUS_MIME_TYPES = new Set<string>([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
])

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`
  return `${bytes} B`
}

/** Encode an R2 key as URL path segments while preserving its hierarchy. */
export function encodeKeyPath(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

/**
 * Which files a request addresses. `self`: the signed-in user's private
 * folder, readable by that user alone. `app`: the app's public allocation,
 * readable by anyone.
 */
export type AppFileScope = 'self' | 'app'

/** The route the app worker mounts the platform files proxy at. */
export const APP_FILES_BASE_PATH = '/api/files'

const MOUNT_SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/

/**
 * The one spelling of a files mount, shared by the handler, the hook, and
 * `appFilePath` so the three can never disagree. A trailing slash is dropped;
 * anything other than a plain absolute path of unreserved segments throws,
 * because it cannot work: a relative path resolves against the current page,
 * `//host` is protocol-relative, percent-encodable characters never match the
 * encoded request path, and `/` would shadow every app route.
 */
export function normalizeFilesBasePath(basePath: string = APP_FILES_BASE_PATH): string {
  if (typeof basePath !== 'string') {
    throw new TypeError(
      `Invalid files basePath ${String(basePath)}: expected a route such as '/api/media'.`,
    )
  }
  const trimmed = basePath.trim().replace(/\/+$/, '')
  const segments = trimmed.split('/').slice(1)
  if (
    !trimmed.startsWith('/') ||
    segments.length === 0 ||
    !segments.every((segment) => MOUNT_SEGMENT.test(segment))
  ) {
    throw new TypeError(
      `Invalid files basePath ${JSON.stringify(basePath)}: use an absolute route such as '/api/media'.`,
    )
  }
  return trimmed
}

/**
 * Where the app serves a stored key, relative to its origin: the URL
 * `useR2Files().getUrl`, native `useFileSource`, Worker `appFiles` and the
 * CLI all report. `basePath` names a different mount of the same protocol,
 * such as an app-owned bucket served through `createScopedR2Handler`.
 */
export function appFilePath(key: string, scope: AppFileScope, basePath?: string): string {
  return `${normalizeFilesBasePath(basePath)}/${encodeKeyPath(key)}?scope=${scope}`
}

/** The one oversize sentence, for whichever caller notices first. */
export function oversizeMessage(bytes: number, limit = MAX_APP_FILE_BYTES): string {
  return `That file is ${formatBytes(bytes)}; the limit is ${formatBytes(limit)} per file.`
}

/**
 * The one over-the-request-bound sentence. Distinct from
 * {@link oversizeMessage} because it names a fixable mistake: the file is fine,
 * the caller just sent it in one piece instead of in parts.
 */
export function oversizeRequestMessage(bytes: number): string {
  return (
    `This request carries ${formatBytes(bytes)}; one request may carry ` +
    `${formatBytes(MAX_UPLOAD_REQUEST_BYTES)}. Files above ` +
    `${formatBytes(UPLOAD_PART_BYTES)} upload in parts.`
  )
}

/** A part is bounded tighter than a request; say which number was crossed. */
export function oversizePartMessage(bytes: number): string {
  return (
    `This part carries ${formatBytes(bytes)}; a part may carry ` +
    `${formatBytes(UPLOAD_PART_BYTES)} — the size the upload advertised.`
  )
}

/**
 * Turn a failed files-API response into a sentence worth showing.
 *
 * `body` is the raw response text. A JSON `{ error }` is the app's own
 * refusal and is passed through; anything else came from the edge (an HTML
 * error page, an empty body, a proxy) and is described by its status instead
 * of being echoed, because echoing it is what produced the JSON-parse noise.
 */
export function describeFilesFailure(status: number, body: string): string {
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: string }
      if (parsed.error) return parsed.error
    } catch {
      // Not the app's JSON after all — fall through to the status description.
    }
  }
  if (status === 413) {
    return (
      `The upload is too large. Files are limited to ${formatBytes(MAX_APP_FILE_BYTES)}, ` +
      `and one request may carry ${formatBytes(MAX_UPLOAD_REQUEST_BYTES)} — a larger request ` +
      `is rejected by the network before the app receives it.`
    )
  }
  if (status === 411) return 'The upload did not declare its length.'
  if (status === 401 || status === 403) return 'Not authorized to write these files.'
  if (status === 415) return 'That file type is not accepted.'
  if (status >= 500) return `The files service failed (HTTP ${status}). Retry shortly.`
  return `Upload failed (HTTP ${status}).`
}

type ByteRange = { offset: number; length: number }

/**
 * The single-range forms of RFC 9110 (`bytes=a-b`, `bytes=a-`, `bytes=-n`),
 * clamped to `size`. Anything else — malformed, multi-range, `a > b` — is
 * ignored (`undefined`), which the RFC spells as a plain 200.
 */
export function parseByteRange(header: string, size: number): ByteRange | 'unsatisfiable' | undefined {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/i.exec(header.trim()) ?? []
  if (first === undefined || (first === '' && last === '')) return undefined
  const offset = first === '' ? Math.max(0, size - Number(last)) : Number(first)
  if (offset >= size) return 'unsatisfiable'
  const end = first === '' || last === '' ? size - 1 : Math.min(Number(last), size - 1)
  return end < offset ? undefined : { offset, length: end - offset + 1 }
}
