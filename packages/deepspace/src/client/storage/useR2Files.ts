/**
 * useR2Files — Scoped file storage hook for DeepSpace apps.
 *
 * Provides upload, download, list, and delete for files in R2.
 *
 * Uploads pick their own transport. A small file goes in one request; a large
 * one is chunked into parts with `Blob.slice`, so peak memory is bounded by
 * the PART SIZE rather than by the file — a 1 GiB video costs one part, not a
 * gibibyte — and the file ceiling becomes a product decision rather than a
 * request-size accident. Callers do nothing differently either way.
 *
 * Two scopes are supported via the `scope` option:
 *   - `'self'` (default): per-user storage. Reads are private to the owner:
 *     the URL works in `<img>`/`<audio>`/`<video>` for the signed-in user of
 *     this origin (the session cookie identifies the load), and for nobody
 *     else.
 *   - `'app'`: app-wide storage. Reads are public — the upload URL works
 *     for anyone, embedded anywhere. Use for logos, shared assets, etc.
 *
 * @example
 * ```tsx
 * // Per-user files (default):
 * const { upload, downloadFile } = useR2Files()
 * await upload(myFile, 'photo.png')
 *
 * // App-shared files (public reads — usable in <img src>):
 * const { upload } = useR2Files({ scope: 'app' })
 * const r = await upload(file, `avatars/${userId}.png`)
 * // r.url is a plain, anon-readable URL.
 * ```
 */

import { useCallback, useState, useMemo } from 'react'
import { getAuthToken } from '../auth'
import {
  MAX_APP_FILE_BYTES,
  MAX_BASE64_UPLOAD_BYTES,
  UPLOAD_PART_BYTES,
  appFilePath,
  normalizeFilesBasePath,
  describeFilesFailure,
  encodeKeyPath,
  oversizeMessage,
  planUploadParts,
  type AppFileScope,
} from '../../shared/app-files'

// ============================================================================
// Types
// ============================================================================

export interface R2UploadResult {
  success: boolean
  key?: string
  /**
   * `key` minus the scope prefix — the spelling that works with `list(prefix)`
   * filters and `upload(..., { key })` upserts, which never see the prefix.
   * Older servers omit it.
   */
  relativeKey?: string
  url?: string
  name?: string
  error?: string
}

/**
 * Read an upload response without assuming it is JSON.
 *
 * An over-limit upload is refused by the edge, not the app, and comes back as
 * an HTML error page — `response.json()` on that throws `Unexpected token '<'`,
 * which is what users saw instead of "your file is too big".
 */
/** The one client-side size check, for both upload shapes. */
function oversize(bytes: number, limit = MAX_APP_FILE_BYTES): R2UploadResult | null {
  return bytes > limit ? { success: false, error: oversizeMessage(bytes, limit) } : null
}

async function readUploadResult(response: Response): Promise<R2UploadResult> {
  const text = await response.text()
  if (response.ok) {
    try {
      return JSON.parse(text) as R2UploadResult
    } catch {
      return { success: false, error: 'The files service returned a malformed response.' }
    }
  }
  return { success: false, error: describeFilesFailure(response.status, text) }
}

export interface R2FileInfo {
  key: string
  /** `key` minus the scope prefix (see {@link R2UploadResult.relativeKey}). Older servers omit it. */
  relativeKey?: string
  size: number
  uploaded: string
  url: string
  originalName?: string
  uploadedBy?: string
}

/** One page of a listing: the entries plus the continuation state. */
export interface R2FileListPage {
  files: R2FileInfo[]
  /**
   * Opaque continuation token — pass it back as `cursor` to fetch the next
   * page. Present only while `truncated`; older servers never send one.
   */
  cursor?: string
  /** Whether entries exist past this page. */
  truncated: boolean
}

/** Told after each part lands, so a long upload can drive a progress bar. */
export type UploadProgress = (sent: number, total: number) => void

export interface UploadOptions {
  onProgress?: UploadProgress
  /**
   * Exact key for the file within the scope (slashes allowed), so
   * `upload(file, 'report.csv', { key: 'showcase/report.csv' })` is found by
   * `list('showcase')` and uploading to the same key again replaces the file.
   * Without it the server generates a unique key per upload — a location no
   * prefix you choose can address. `name` stays display metadata either way.
   */
  key?: string
}

export interface UseR2FilesReturn {
  /**
   * Upload a File or Blob. Optionally provide a display name.
   *
   * A file above the single-request bound is chunked automatically and sent as
   * parts — nothing to opt into, and nothing held in memory beyond one part.
   * Pass `onProgress` to follow a large one.
   */
  upload: (file: File | Blob, name?: string, options?: UploadOptions) => Promise<R2UploadResult>
  /**
   * Upload raw base64 data.
   *
   * Single-request only: base64 has to be materialized whole to be decoded, so
   * this path keeps the one-request bound rather than the file ceiling — and
   * because the request carries the ENCODED string, its real budget is
   * `MAX_BASE64_UPLOAD_BYTES` (~18.75 MiB decoded), not the full 25 MiB. Send a
   * Blob through `upload` for anything larger; it chunks.
   */
  uploadBase64: (
    base64Data: string,
    name: string,
    mimeType?: string,
    options?: Pick<UploadOptions, 'key'>,
  ) => Promise<R2UploadResult>
  /**
   * Delete a file. Accepts an R2FileInfo from `list()` or a raw key string.
   *
   * @example
   * ```tsx
   * const files = await list()
   * await deleteFile(files[0])          // pass the object
   * await deleteFile('widgets/abc/f.pdf') // or a raw key
   * ```
   */
  deleteFile: (fileOrKey: R2FileInfo | string) => Promise<{ success: boolean; error?: string }>
  /**
   * List files, optionally filtered by a sub-prefix within the scope.
   * `limit` caps how many entries come back; `cursor` continues from an
   * earlier page (use `listPage` to obtain one).
   *
   * Throws on a failed response — "not authorized" is an error, not an
   * empty account.
   */
  list: (prefix?: string, options?: { limit?: number; cursor?: string }) => Promise<R2FileInfo[]>
  /**
   * Like `list`, but returns the page envelope `list` flattens away:
   * `truncated` says whether more entries exist, and `cursor` (present only
   * while `truncated`) feeds the next call to fetch them.
   *
   * @example
   * ```tsx
   * let cursor: string | undefined
   * do {
   *   const page = await listPage('showcase', { cursor })
   *   render(page.files)
   *   cursor = page.cursor
   * } while (cursor)
   * ```
   */
  listPage: (
    prefix?: string,
    options?: { limit?: number; cursor?: string },
  ) => Promise<R2FileListPage>
  /**
   * Download a file. Accepts an R2FileInfo from `list()` or a raw key string.
   * Uses an authenticated fetch and triggers a browser download via blob URL.
   *
   * When an R2FileInfo is passed, `originalName` is used as the download
   * filename automatically. When a string key is passed, an optional
   * `fileName` override can be provided.
   *
   * @example
   * ```tsx
   * const files = await list()
   * await downloadFile(files[0])                         // uses originalName
   * await downloadFile('widgets/abc/f.pdf', 'report.pdf') // explicit name
   * ```
   */
  downloadFile: (
    fileOrKey: R2FileInfo | string,
    fileName?: string,
  ) => Promise<{ success: boolean; error?: string }>
  /**
   * Read a file's contents with authentication. Returns the raw Response.
   * Unlike `downloadFile`, this does NOT trigger a browser download —
   * it returns the Response so you can call `.text()`, `.blob()`,
   * `.arrayBuffer()`, `.json()`, etc.
   *
   * @example
   * ```tsx
   * const resp = await readFile('data/cleaned.txt')
   * const text = await resp.text()
   * ```
   */
  readFile: (fileOrKey: R2FileInfo | string) => Promise<Response>
  /**
   * Build a plain URL for a file. Accepts an R2FileInfo or a raw key string.
   *
   * No token travels in the URL. An `'app'`-scope URL is readable by anyone.
   * A `'self'`-scope URL renders in `<img>`/`<audio>`/`<video>` for the
   * signed-in user on this origin only (see {@link R2Scope}); showing one
   * user's private file to another user is app-level authorization, not
   * something this URL can grant. Use `readFile` / `downloadFile` for the
   * bytes in code.
   */
  getUrl: (fileOrKey: R2FileInfo | string) => string
  /** Whether an upload is currently in progress. */
  isUploading: boolean
}

/**
 * Scope controls where files live and who can read them:
 *
 *  - `'self'` (default) — `apps/<app>/users/<userId>/…`. Per-user storage.
 *    Reads need the caller's bearer token, or — for a plain `<img>`,
 *    `<audio>`, or `<video>` load from this origin — the signed-in user's
 *    session cookie. Nobody else can read the URL, and it cannot be
 *    embedded from another origin; browsers that send no `Sec-Fetch-Site`
 *    (Safari before 16.4) and cross-site links receive 401 by design.
 *  - `'app'` — `apps/<app>/…`. Shared by everyone in the app. Reads are
 *    public (no auth at all), so the upload URL works as an `<img src>`
 *    anywhere. Use this for logos, attachments, and other assets meant to
 *    be embedded in pages for everyone.
 *
 * Uploads under `'app'` still require a signed-in user.
 */
export type R2Scope = {
  scope?: AppFileScope
  /**
   * The route the files API is mounted at. Defaults to the platform proxy,
   * `/api/files`. Point it at an app's own mount of `createScopedR2Handler`
   * (for example `/api/media` over a custom R2 binding) to use the same
   * upload, list, and chunking behavior against an app-owned bucket.
   */
  basePath?: string
}

// ============================================================================
// Helpers
// ============================================================================

/** Extract key (and optional original name) from an R2FileInfo or raw string. */
function resolveFile(fileOrKey: R2FileInfo | string): { key: string; name: string | undefined } {
  if (typeof fileOrKey === 'string') {
    return { key: fileOrKey, name: undefined }
  }
  return { key: fileOrKey.key, name: fileOrKey.originalName }
}

/** Append the caller-named upsert key, on whichever upload shape carries it. */
function withUploadKey(params: string, key: string | undefined): string {
  if (!key) return params
  const pair = `key=${encodeURIComponent(key)}`
  return params ? `${params}&${pair}` : pair
}

interface MultipartSession {
  uploadId: string
  uploadKey: string
  reservationId: string
  partSize: number
}

/**
 * Upload a file too large for one request, as a sequence of parts.
 *
 * `Blob.slice` is a lazy view rather than a copy, so the range is materialized
 * only while it is being sent: peak memory is one part, not one file, and a
 * 1 GiB video never becomes 1 GiB of tab memory. Its exact size becomes the
 * Content-Length the server requires. Parts go one at a time: they must,
 * because R2 sizes non-final parts uniformly and a half-uploaded object must be
 * abandonable in one call.
 *
 * The server names the key and confirms the fixed part size. A mismatched
 * reply means the client and server speak different protocol versions, so it
 * is refused before any content moves.
 */
async function uploadInParts(
  file: File | Blob,
  name: string,
  key: string | undefined,
  scopeParams: string,
  authHeaders: () => Promise<Record<string, string>>,
  basePath: string,
  onProgress?: UploadProgress,
): Promise<R2UploadResult> {
  const headers = await authHeaders()
  const json = { ...headers, 'Content-Type': 'application/json' }
  const requestId = crypto.randomUUID()
  const initBody = JSON.stringify({
    requestId,
    name,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
  })
  // The caller-named key matters only at init: the server anchors it there
  // and answers with the session's `uploadKey`, which is what parts carry.
  const sendInit = (): Promise<Response> =>
    fetch(`${basePath}/multipart?${withUploadKey(scopeParams, key)}`, {
      method: 'POST',
      headers: json,
      body: initBody,
    })
  let initResponse = await sendInit().catch(() => null)
  if (!initResponse || initResponse.status === 429 || initResponse.status >= 500) {
    initResponse = await sendInit().catch(() => null)
  }
  if (!initResponse) {
    return { success: false, error: 'The files service could not be reached.' }
  }
  if (!initResponse.ok) return await readUploadResult(initResponse)
  const session = (await initResponse.json()) as MultipartSession
  if (
    !session.uploadId ||
    !session.uploadKey ||
    !session.reservationId ||
    session.partSize !== UPLOAD_PART_BYTES
  ) {
    return {
      success: false,
      error: `The files service returned an unusable part size or multipart session (${session.partSize}).`,
    }
  }

  const query =
    `${scopeParams}&uploadKey=${encodeKeyPath(session.uploadKey)}` +
    `&uploadId=${encodeURIComponent(session.uploadId)}` +
    `&reservationId=${encodeURIComponent(session.reservationId)}`
  const plan = planUploadParts(file.size)
  const parts: Array<{ partNumber: number; etag: string }> = []
  let assembled = false
  try {
    for (const part of plan) {
      // The slice is rebuilt per attempt: a body is consumed once, so a retry
      // needs its own.
      const send = (): Promise<Response> =>
        fetch(`${basePath}/multipart/part?${query}&partNumber=${part.partNumber}`, {
          method: 'PUT',
          headers,
          body: file.slice(part.start, part.end),
        })
      let response = await send().catch(() => null)
      // ONE retry, only for the answers the platform marks retryable —
      // otherwise a transient on part 40 of 52 throws away everything already
      // uploaded. Not a loop: a second failure is the answer.
      if (!response || response.status === 429 || response.status >= 500) {
        const retried = await send().catch(() => null)
        if (retried) response = retried
      }
      if (!response) return { success: false, error: 'The files service could not be reached.' }
      if (!response.ok) return await readUploadResult(response)
      parts.push((await response.json()) as { partNumber: number; etag: string })
      onProgress?.(part.end, file.size)
    }
    const completed = await fetch(`${basePath}/multipart/complete?${query}`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ parts }),
    })
    assembled = completed.ok
    return await readUploadResult(completed)
  } finally {
    // Anything short of an assembled object leaves parts holding space in the
    // customer's allocation. R2 would reap the session in 7 days; releasing it
    // now is the difference between a retry loop that costs nothing and one
    // that fills the app up.
    if (!assembled) {
      await fetch(`${basePath}/multipart?${query}`, { method: 'DELETE', headers }).catch(
        () => undefined,
      )
    }
  }
}

// ============================================================================
// Hook
// ============================================================================

export function useR2Files(options?: R2Scope): UseR2FilesReturn {
  const [isUploading, setIsUploading] = useState(false)
  const scope = options?.scope ?? 'self'
  const basePath = useMemo(() => normalizeFilesBasePath(options?.basePath), [options?.basePath])

  /** Query string that tells the worker which scope to use. */
  const scopeParams = useMemo(() => {
    const params = new URLSearchParams()
    params.set('scope', scope)
    return params.toString()
  }, [scope])

  /** Get auth headers using the DeepSpace auth token. */
  const authHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const token = await getAuthToken()
    if (token) {
      return { Authorization: `Bearer ${token}` }
    }
    return {}
  }, [])

  const upload = useCallback(
    async (file: File | Blob, name?: string, options?: UploadOptions): Promise<R2UploadResult> => {
      setIsUploading(true)
      try {
        const tooBig = oversize(file.size)
        if (tooBig) return tooBig
        const fileName = name ?? (file instanceof File ? file.name : 'upload')
        if (file.size > UPLOAD_PART_BYTES) {
          return await uploadInParts(
            file,
            fileName,
            options?.key,
            scopeParams,
            authHeaders,
            basePath,
            options?.onProgress,
          )
        }
        const headers = await authHeaders()
        const formData = new FormData()
        formData.append('file', file)
        if (name) formData.append('name', name)

        const url = `${basePath}/upload?${withUploadKey(scopeParams, options?.key)}`
        const response =
          options?.onProgress && typeof XMLHttpRequest !== 'undefined'
            ? await postWithUploadProgress(url, headers, formData, file.size, options.onProgress)
            : await fetch(url, { method: 'POST', headers, body: formData })
        options?.onProgress?.(file.size, file.size)
        return await readUploadResult(response)
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'Upload failed' }
      } finally {
        setIsUploading(false)
      }
    },
    [scopeParams, authHeaders, basePath],
  )

  const uploadBase64 = useCallback(
    async (
      base64Data: string,
      name: string,
      mimeType?: string,
      options?: Pick<UploadOptions, 'key'>,
    ): Promise<R2UploadResult> => {
      setIsUploading(true)
      try {
        // The REQUEST is the encoded string, and that is what has to fit:
        // base64 spends 4 characters per 3 bytes, so measuring only the
        // decoded payload against the request bound passes files whose bodies
        // are a third larger than the server accepts — a check that green-lights
        // uploads the server then always 413s. Measured decoded, compared
        // against the decoded budget the request bound actually leaves.
        const tooBig = oversize(Math.floor((base64Data.length * 3) / 4), MAX_BASE64_UPLOAD_BYTES)
        if (tooBig) return tooBig
        const headers = await authHeaders()
        const response = await fetch(
          `${basePath}/upload?${withUploadKey(scopeParams, options?.key)}`,
          {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: base64Data, name, mimeType }),
          },
        )
        return await readUploadResult(response)
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'Upload failed' }
      } finally {
        setIsUploading(false)
      }
    },
    [scopeParams, authHeaders, basePath],
  )

  const getUrl = useCallback(
    (fileOrKey: R2FileInfo | string): string => {
      const { key } = resolveFile(fileOrKey)
      return appFilePath(key, scope, basePath)
    },
    [scope, basePath],
  )

  const deleteFile = useCallback(
    async (fileOrKey: R2FileInfo | string): Promise<{ success: boolean; error?: string }> => {
      try {
        const headers = await authHeaders()
        const response = await fetch(getUrl(fileOrKey), {
          method: 'DELETE',
          headers,
        })
        return (await response.json()) as { success: boolean; error?: string }
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'Delete failed' }
      }
    },
    [getUrl, authHeaders],
  )

  const listPage = useCallback(
    async (
      prefix?: string,
      options?: { limit?: number; cursor?: string },
    ): Promise<R2FileListPage> => {
      const headers = await authHeaders()
      const params = new URLSearchParams(scopeParams)
      if (prefix) params.set('prefix', prefix)
      if (options?.limit !== undefined) params.set('limit', String(options.limit))
      if (options?.cursor) params.set('cursor', options.cursor)
      const response = await fetch(`${basePath}?${params.toString()}`, { headers })
      // A failure throws instead of flattening to [] — an expired session or
      // unreachable service used to read as "no files", which callers then
      // rendered as an empty account.
      if (!response.ok) {
        throw new Error(describeFilesFailure(response.status, await response.text()))
      }
      const result = (await response.json()) as {
        files?: R2FileInfo[]
        cursor?: string
        truncated?: boolean
      }
      // Older servers omit cursor/truncated; both read as "nothing more".
      return {
        files: result.files || [],
        cursor: result.cursor,
        truncated: result.truncated ?? false,
      }
    },
    [scopeParams, authHeaders, basePath],
  )

  const list = useCallback(
    async (prefix?: string, options?: { limit?: number; cursor?: string }): Promise<R2FileInfo[]> =>
      (await listPage(prefix, options)).files,
    [listPage],
  )

  const downloadFile = useCallback(
    async (
      fileOrKey: R2FileInfo | string,
      fileName?: string,
    ): Promise<{ success: boolean; error?: string }> => {
      const { key, name: infoName } = resolveFile(fileOrKey)
      try {
        const headers = await authHeaders()
        const response = await fetch(getUrl(key), { headers })

        if (!response.ok) {
          return {
            success: false,
            error: describeFilesFailure(response.status, await response.text()),
          }
        }

        // Derive a display name: explicit arg > R2FileInfo.originalName > Content-Disposition > last key segment
        const disposition = response.headers.get('Content-Disposition')
        const dispositionName = disposition?.match(/filename="(.+?)"/)?.[1]
        const fallbackName = key.split('/').pop() ?? 'download'
        const resolvedName = fileName ?? infoName ?? dispositionName ?? fallbackName

        const blob = await response.blob()
        const blobUrl = URL.createObjectURL(blob)

        const anchor = document.createElement('a')
        anchor.href = blobUrl
        anchor.download = resolvedName
        document.body.appendChild(anchor)
        anchor.click()

        // Clean up
        document.body.removeChild(anchor)
        URL.revokeObjectURL(blobUrl)

        return { success: true }
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'Download failed' }
      }
    },
    [getUrl, authHeaders],
  )

  const readFile = useCallback(
    async (fileOrKey: R2FileInfo | string): Promise<Response> => {
      const headers = await authHeaders()
      const response = await fetch(getUrl(fileOrKey), { headers })
      if (!response.ok) {
        throw new Error(describeFilesFailure(response.status, await response.text()))
      }
      return response
    },
    [getUrl, authHeaders],
  )

  return {
    upload,
    uploadBase64,
    deleteFile,
    downloadFile,
    readFile,
    list,
    listPage,
    getUrl,
    isUploading,
  }
}

/**
 * POST one upload request and report how much of it has been sent. `fetch`
 * has no upload progress in browsers, so a file sent in a single request
 * reported 0% and then 100% (OnlyBuddy rebuilt the whole upload protocol on
 * XHR to show a real bar). The reply is wrapped back into a `Response` so it
 * is read exactly as a `fetch` reply would be. Progress is reported in file
 * bytes: the multipart overhead is counted out of the request total.
 */
function postWithUploadProgress(
  url: string,
  headers: Record<string, string>,
  body: FormData,
  fileSize: number,
  onProgress: UploadProgress,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (event) => {
      // An empty file has nothing to report until the reply arrives.
      if (!event.lengthComputable || event.total === 0 || fileSize === 0) return
      // Hold back the final byte: completion is reported once the reply arrives.
      onProgress(Math.min(fileSize - 1, Math.round((event.loaded / event.total) * fileSize)), fileSize)
    }
    xhr.onload = () => {
      const contentType = xhr.getResponseHeader('Content-Type')
      resolve(
        new Response(xhr.responseText, {
          status: xhr.status,
          headers: contentType ? { 'Content-Type': contentType } : {},
        }),
      )
    }
    xhr.onerror = () => reject(new TypeError('Upload failed: network error'))
    xhr.onabort = () => reject(new TypeError('Upload aborted'))
    xhr.send(body)
  })
}
