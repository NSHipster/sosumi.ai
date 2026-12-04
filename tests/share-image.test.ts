import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test"
import { afterEach, describe, expect, it, vi } from "vitest"
import app from "../src/index"
import { OG_IMAGE_CACHE_NAME, OG_IMAGE_VERSION } from "../src/lib/og"

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const CACHE_KEY = `https://sosumi.ai/og.png?v=${OG_IMAGE_VERSION}`

async function request(url: string, init: RequestInit = {}) {
  const ctx = createExecutionContext()
  const response = await app.request(url, init, { ...env, NODE_ENV: "production" }, ctx)
  const body = new Uint8Array(await response.arrayBuffer())
  // Let the deferred `cache.put` finish before the next request.
  await waitOnExecutionContext(ctx)
  return { response, body }
}

// Reads the width and height from the IHDR chunk,
// which follows the signature, the chunk length, and the chunk type.
function pngDimensions(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunkType = new TextDecoder().decode(bytes.subarray(12, 16))
  return { chunkType, width: view.getUint32(16), height: view.getUint32(20) }
}

afterEach(async () => {
  vi.restoreAllMocks()
  // Each test starts with an empty cache.
  // Workers implement `cache.delete` but not `caches.delete`.
  await (await caches.open(OG_IMAGE_CACHE_NAME)).delete(CACHE_KEY)
})

describe("/og.png", () => {
  it("returns a 1200×630 PNG with cache headers", async () => {
    const { response, body } = await request("https://sosumi.ai/og.png")

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("image/png")
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400")
    expect(Array.from(body.subarray(0, 8))).toEqual(PNG_SIGNATURE)
    expect(pngDimensions(body)).toEqual({
      chunkType: "IHDR",
      width: 1200,
      height: 630,
    })
  })

  it("returns headers and no body for HEAD", async () => {
    const { response, body } = await request("https://sosumi.ai/og.png", { method: "HEAD" })

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe("image/png")
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400")
    expect(body.byteLength).toBe(0)
  })

  it("stores the image under a versioned key and serves it from the cache", async () => {
    const first = await request("https://sosumi.ai/og.png")

    const cache = await caches.open(OG_IMAGE_CACHE_NAME)
    const stored = await cache.match(CACHE_KEY)
    expect(stored?.headers.get("Content-Type")).toBe("image/png")
    expect(new Uint8Array(await (stored as Response).arrayBuffer())).toEqual(first.body)

    // Replace the stored image, so that a match proves the cache served it.
    const marker = new Uint8Array([...PNG_SIGNATURE, 1, 2, 3])
    await cache.put(
      CACHE_KEY,
      new Response(marker, {
        headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
      }),
    )

    const second = await request("https://sosumi.ai/og.png")
    expect(second.response.status).toBe(200)
    expect(second.response.headers.get("Cache-Control")).toBe("public, max-age=86400")
    expect(second.body).toEqual(marker)
  })

  it("renders the image when the cache is unavailable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const open = vi.spyOn(caches, "open").mockRejectedValue(new Error("cache unavailable"))

    const { response, body } = await request("https://sosumi.ai/og.png")

    expect(open).toHaveBeenCalledWith(OG_IMAGE_CACHE_NAME)
    expect(response.status).toBe(200)
    expect(Array.from(body.subarray(0, 8))).toEqual(PNG_SIGNATURE)
  })

  it("renders the image when a cache read or write fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const cache = await caches.open(OG_IMAGE_CACHE_NAME)
    const match = vi.spyOn(cache, "match").mockRejectedValue(new Error("read failed"))
    const put = vi.spyOn(cache, "put").mockRejectedValue(new Error("write failed"))
    vi.spyOn(caches, "open").mockResolvedValue(cache)

    const { response, body } = await request("https://sosumi.ai/og.png")

    expect(match).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(200)
    expect(Array.from(body.subarray(0, 8))).toEqual(PNG_SIGNATURE)
  })

  it("renders the image when a cached body fails to read", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const cache = await caches.open(OG_IMAGE_CACHE_NAME)
    const failingBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("body read failed"))
      },
    })
    const match = vi
      .spyOn(cache, "match")
      .mockResolvedValue(new Response(failingBody, { headers: { "Content-Type": "image/png" } }))
    vi.spyOn(caches, "open").mockResolvedValue(cache)

    const { response, body } = await request("https://sosumi.ai/og.png")

    expect(match).toHaveBeenCalledTimes(1)
    expect(logged).toHaveBeenCalled()
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400")
    expect(pngDimensions(body)).toEqual({ chunkType: "IHDR", width: 1200, height: 630 })
  })

  it("returns an uncached error when rendering fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.doMock("../src/lib/og/render", () => ({
      renderShareImage: async () => {
        throw new Error("render failed")
      },
    }))

    try {
      const { response } = await request("https://sosumi.ai/og.png")

      expect(response.status).toBe(500)
      expect(response.headers.get("Cache-Control")).toBe("no-store")
      const cache = await caches.open(OG_IMAGE_CACHE_NAME)
      expect(await cache.match(CACHE_KEY)).toBeUndefined()
    } finally {
      vi.doUnmock("../src/lib/og/render")
    }
  })
})
