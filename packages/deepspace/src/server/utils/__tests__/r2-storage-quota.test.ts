import { describe, expect, it, vi } from 'vitest'
import {
  readMultipartReservation,
  releaseQuotaMarker,
  updateMultipartReservation,
} from '../r2-storage-quota'

const storage = { quotaKey: 'owner', prefix: 'apps/a/', limitBytes: async () => 10_000_000 }
const marker = {
  version: 1,
  reservationId: 'reservation-0001',
  uploadId: 'original',
  objectKey: 'apps/a/movie',
  uploadKey: 'movie',
  declaredBytes: 500,
  admitted: true,
}

function object(etag: string, uploadId = marker.uploadId) {
  return {
    etag,
    json: async () => ({ ...marker, uploadId }),
    customMetadata: { reservedBytes: '5242880' },
  }
}

describe('multipart lease refresh', () => {
  it('uses the ETag from layout validation without a second read in the normal case', async () => {
    const get = vi.fn().mockResolvedValue(object('v1'))
    const put = vi.fn().mockResolvedValue({ etag: 'v2' })
    const bucket = { get, put } as unknown as R2Bucket
    const refresh = await readMultipartReservation(bucket, storage, marker.reservationId)
    if (!refresh || refresh === 'invalid') throw new Error('missing reservation')
    expect(await updateMultipartReservation(bucket, storage, { refresh })).toBe('ok')
    expect(get).toHaveBeenCalledOnce()
    expect(put).toHaveBeenCalledWith(refresh.key, expect.any(String), {
      onlyIf: { etagMatches: 'v1' },
      customMetadata: { quotaKind: 'multipart', reservedBytes: '5242880', active: 'true' },
    })
    expect(JSON.parse(put.mock.calls[0][1])).toEqual(marker)
  })

  it('does not reactivate a released marker after losing a conditional write', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(object('v1'))
      .mockResolvedValueOnce({ ...object('released'), customMetadata: { reservedBytes: '0' } })
    const put = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ etag: 'v3' })
    const bucket = { get, put } as unknown as R2Bucket
    const refresh = await readMultipartReservation(bucket, storage, marker.reservationId)
    if (!refresh || refresh === 'invalid') throw new Error('missing reservation')
    expect(await updateMultipartReservation(bucket, storage, { refresh })).toBe('invalid')
    expect(put).toHaveBeenCalledOnce()
  })

  it.each(['original', 'replacement'])(
    'rechecks ownership after a competing write by %s',
    async (id) => {
      const get = vi
        .fn()
        .mockResolvedValueOnce(object('v1'))
        .mockResolvedValueOnce(object('v2', id))
      const put = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ etag: 'v3' })
      const bucket = { get, put } as unknown as R2Bucket
      const refresh = await readMultipartReservation(bucket, storage, marker.reservationId)
      if (!refresh || refresh === 'invalid') throw new Error('missing reservation')
      const result = await updateMultipartReservation(bucket, storage, { refresh })
      expect(get).toHaveBeenCalledTimes(2)
      if (id === 'replacement') {
        expect(result).toBe('invalid')
        expect(put).toHaveBeenCalledOnce()
      } else {
        expect(result).toBe('ok')
        expect(put.mock.calls[1][2].onlyIf).toEqual({ etagMatches: 'v2' })
      }
    },
  )
})

describe('multipart reservation cleanup', () => {
  it.each(['initial read', 'conditional write', 'delete'])(
    'leaves a replacement upload alone after a competing %s',
    async (phase) => {
      const get = vi.fn()
      if (phase !== 'initial read') get.mockResolvedValueOnce(object('v1'))
      get.mockResolvedValue(object('v2', 'replacement'))
      const put = vi.fn().mockResolvedValue(phase === 'conditional write' ? null : { etag: 'v2' })
      const remove = vi.fn().mockRejectedValueOnce(new Error('interrupted delete'))
      const bucket = { get, put, delete: remove } as unknown as R2Bucket
      const ref = { key: 'reservation', uploadId: marker.uploadId }
      expect(await releaseQuotaMarker(bucket, storage, ref, false)).toBe(true)
      expect(put).toHaveBeenCalledTimes(phase === 'initial read' ? 0 : 1)
      expect(remove).toHaveBeenCalledTimes(phase === 'delete' ? 1 : 0)
    },
  )
})
