import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test"
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm"
import yogaWasm from "satori/yoga.wasm"
import { afterEach, describe, expect, it, vi } from "vitest"
import app from "../src/index"

// This file has its own module instance, so the renderer starts uninitialized.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

async function request(url: string) {
  const ctx = createExecutionContext()
  const response = await app.request(url, {}, { ...env, NODE_ENV: "production" }, ctx)
  const body = new Uint8Array(await response.arrayBuffer())
  await waitOnExecutionContext(ctx)
  return { response, body }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("/og.png initialization", () => {
  it("recovers after a failed Yoga initialization", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    // Fail the first instantiation of the Yoga module only.
    // Before the fix, that failure reached Satori's private promise,
    // and every later render failed.
    const instantiate = WebAssembly.instantiate.bind(WebAssembly)
    let yogaFailures = 0
    const spy = vi.spyOn(WebAssembly, "instantiate").mockImplementation(((
      source: WebAssembly.Module,
      imports?: WebAssembly.Imports,
    ) => {
      if (source === yogaWasm && yogaFailures === 0) {
        yogaFailures += 1
        return Promise.reject(new Error("Yoga instantiation failed"))
      }
      return instantiate(source, imports)
    }) as typeof WebAssembly.instantiate)

    // Each request uses its own origin, so no response comes from the cache.
    const failed = await request("https://sosumi.ai/og.png")
    expect(yogaFailures).toBe(1)
    expect(failed.response.status).toBe(500)
    expect(failed.response.headers.get("Cache-Control")).toBe("no-store")

    const [first, second] = await Promise.all([
      request("https://a.sosumi.ai/og.png"),
      request("https://b.sosumi.ai/og.png"),
    ])

    for (const { response, body } of [first, second]) {
      expect(response.status).toBe(200)
      expect(response.headers.get("Content-Type")).toBe("image/png")
      expect(Array.from(body.subarray(0, 8))).toEqual(PNG_SIGNATURE)
    }

    // resvg loaded on the first request, and the retry kept it.
    const resvgLoads = spy.mock.calls.filter(([source]) => source === resvgWasm)
    expect(resvgLoads).toHaveLength(1)
  })
})
