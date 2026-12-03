import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import app from "../src/index"
import { A2A_MEDIA_TYPE, A2A_PROTOCOL_VERSION, type A2AMessageResponse } from "../src/lib/a2a"
import { RESPONSE_CACHE_NAME, RESPONSE_CACHE_VERSION } from "../src/lib/response-cache"
import arrayData from "./fixtures/reference/array.json"

const originalFetch = globalThis.fetch

// Each test uses its own URLs, so entries from one test cannot satisfy another.
let fetchMock: ReturnType<typeof vi.fn>

function respondWith(status: number, body: string) {
  fetchMock = vi.fn(
    async () =>
      new Response(body, {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch
}

async function request(url: string, init: RequestInit = {}, nodeEnv = "production") {
  const ctx = createExecutionContext()
  const response = await app.request(url, init, { ...env, NODE_ENV: nodeEnv }, ctx)
  const body = await response.text()
  // Let the deferred `cache.put` finish before the next request.
  await waitOnExecutionContext(ctx)
  return { response, body }
}

describe("response cache", () => {
  beforeEach(() => {
    respondWith(200, JSON.stringify(arrayData))
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("includes the cache version in the cache name", () => {
    expect(RESPONSE_CACHE_NAME).toBe(`sosumi-cache-v${RESPONSE_CACHE_VERSION}`)
  })

  it("serves a repeated documentation request from the cache", async () => {
    const url = "https://sosumi.ai/documentation/swift/cache-hit"

    const first = await request(url)
    expect(first.response.status).toBe(200)
    const upstreamCalls = fetchMock.mock.calls.length
    expect(upstreamCalls).toBeGreaterThan(0)

    const second = await request(url)
    expect(second.response.status).toBe(200)
    expect(second.body).toBe(first.body)
    expect(fetchMock.mock.calls.length).toBe(upstreamCalls)
  })

  it("keeps the route's Cache-Control and adds the response headers on a hit", async () => {
    const url = "https://sosumi.ai/documentation/swift/cache-headers"

    await request(url)
    const upstreamCalls = fetchMock.mock.calls.length
    const { response } = await request(url)

    expect(fetchMock.mock.calls.length).toBe(upstreamCalls)
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600, s-maxage=86400")
    expect(response.headers.get("Vary")).toBe("Accept")
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*")
    expect(response.headers.get("Link")).toBe(
      '</llms.txt>; rel="describedby", </documentation/swift/cache-headers>; rel="alternate"; type="text/markdown"',
    )
  })

  it("does not serve a cached Markdown response for a JSON request", async () => {
    const url = "https://sosumi.ai/documentation/swift/cache-accept"

    const markdown = await request(url, { headers: { Accept: "text/markdown" } })
    const callsAfterMarkdown = fetchMock.mock.calls.length
    const json = await request(url, { headers: { Accept: "application/json" } })
    // A JSON request is a cache miss, so it renders the page again.
    const callsAfterJSON = fetchMock.mock.calls.length
    expect(callsAfterJSON).toBe(callsAfterMarkdown * 2)

    const markdownAgain = await request(url, { headers: { Accept: "text/markdown" } })
    const jsonAgain = await request(url, { headers: { Accept: "application/json" } })
    // Both repeated requests are cache hits.
    expect(fetchMock.mock.calls.length).toBe(callsAfterJSON)

    expect(markdown.response.headers.get("Content-Type")).toContain("text/markdown")
    expect(json.response.headers.get("Content-Type")).toContain("application/json")
    expect(JSON.parse(json.body)).toHaveProperty("content")
    expect(markdownAgain.response.headers.get("Content-Type")).toContain("text/markdown")
    expect(markdownAgain.body).toBe(markdown.body)
    expect(jsonAgain.response.headers.get("Content-Type")).toContain("application/json")
    expect(jsonAgain.body).toBe(json.body)
  })

  it("does not cache a 404 response", async () => {
    respondWith(404, "Not Found")
    const url = "https://sosumi.ai/documentation/swift/cache-not-found"

    const first = await request(url)
    expect(first.response.status).toBe(404)
    const upstreamCalls = fetchMock.mock.calls.length

    // A page that appears later must be served, not the earlier 404.
    respondWith(200, JSON.stringify(arrayData))
    const second = await request(url)
    expect(second.response.status).toBe(200)
    expect(upstreamCalls).toBeGreaterThan(0)
  })

  it.each([
    ["an empty HIG table of contents", "https://sosumi.ai/design/human-interface-guidelines", {}],
    [
      "an empty HIG page",
      "https://sosumi.ai/design/human-interface-guidelines/cache-empty",
      { metadata: { title: "Empty" } },
    ],
    [
      "an empty documentation page",
      "https://sosumi.ai/documentation/swift/cache-empty",
      { metadata: { title: "Empty" } },
    ],
  ])("answers %s with an uncached 502 error", async (_, url, upstream) => {
    respondWith(200, JSON.stringify(upstream))

    const first = await request(url)
    expect(first.response.status).toBe(502)
    expect(first.body).toContain("loaded but contained no")
    const upstreamCalls = fetchMock.mock.calls.length
    expect(upstreamCalls).toBeGreaterThan(0)

    // The next request must reach Apple again, not be served the error from the cache.
    await request(url)
    expect(fetchMock.mock.calls.length).toBe(upstreamCalls * 2)
  })

  it("does not cache a 400 response", async () => {
    const url = "https://sosumi.ai/videos/play/wwdc2021/not-a-number"

    const first = await request(url)
    const second = await request(url)

    expect(first.response.status).toBe(400)
    expect(second.response.status).toBe(400)
    expect(second.response.headers.get("Cache-Control")).toBeNull()
  })

  it("does not cache search results", async () => {
    respondWith(200, "")
    const url = "https://sosumi.ai/search?q=cache-search"

    const first = await request(url)
    expect(first.response.status).toBe(200)
    const upstreamCalls = fetchMock.mock.calls.length
    expect(upstreamCalls).toBeGreaterThan(0)

    await request(url)
    expect(fetchMock.mock.calls.length).toBe(upstreamCalls * 2)
  })

  it("does not cache external documentation", async () => {
    const url =
      "https://sosumi.ai/external/https://apple.github.io/swift-argument-parser/documentation/cache-external"

    const first = await request(url)
    expect(first.response.status).toBe(200)
    const upstreamCalls = fetchMock.mock.calls.length
    expect(upstreamCalls).toBeGreaterThan(0)

    await request(url)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(upstreamCalls)
  })

  it("serves an A2A documentation request when the cache is empty", async () => {
    const { response, body } = await request("https://sosumi.ai/message:send", {
      method: "POST",
      headers: {
        "A2A-Version": A2A_PROTOCOL_VERSION,
        "Content-Type": A2A_MEDIA_TYPE,
      },
      body: JSON.stringify({
        message: {
          messageId: "cache-a2a",
          role: "ROLE_USER",
          parts: [{ text: "Fetch /documentation/swift/cache-a2a", mediaType: "text/plain" }],
        },
      }),
    })

    expect(response.status).toBe(200)
    const message = (JSON.parse(body) as A2AMessageResponse).message
    expect(message.parts[0]).toMatchObject({
      mediaType: "text/markdown",
      text: expect.stringContaining("# Array"),
    })
  })

  it("does not cache in development", async () => {
    const url = "https://sosumi.ai/documentation/swift/cache-development"

    const first = await request(url, {}, "development")
    expect(first.response.headers.get("Cache-Control")).toBe("no-store")
    const upstreamCalls = fetchMock.mock.calls.length

    await request(url, {}, "development")
    expect(fetchMock.mock.calls.length).toBe(upstreamCalls * 2)
  })
})
