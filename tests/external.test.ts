import { env } from "cloudflare:test"
import { HTTPException } from "hono/http-exception"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import app from "../src/index"
import {
  buildExternalDocCJsonUrl,
  fetchExternalDocCJSON,
  MAX_EXTERNAL_REDIRECTS,
} from "../src/lib/external"
import { EXTERNAL_DOC_USER_AGENT } from "../src/lib/external/fetch"
import {
  assertExternalDocumentationAccess,
  decodeExternalTargetPath,
  ExternalAccessError,
  ExternalNotFoundError,
  validateExternalDocumentationUrl,
} from "../src/lib/external/policy"
import { renderFromJSON } from "../src/lib/reference"

/**
 * Mock `fetch` with responses for exact URLs. Other robots.txt files allow
 * everything, and other URLs return 404.
 */
function mockSite(pages: Record<string, () => Response>) {
  // `init` is unused, but declaring it types `mock.calls` with both arguments.
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString()
    const page = pages[url]
    if (page) {
      return page()
    }
    if (new URL(url).pathname === "/robots.txt") {
      return new Response("User-agent: *\nAllow: /\n", { status: 200 })
    }
    return new Response("Not Found", { status: 404 })
  })
  global.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function requestedUrls(fetchMock: ReturnType<typeof mockSite>): string[] {
  return fetchMock.mock.calls.map(([input]) =>
    input instanceof Request ? input.url : input.toString(),
  )
}

function redirect(location: string, status = 301): () => Response {
  return () => new Response(null, { status, headers: { Location: location } })
}

function json(body: unknown): () => Response {
  return () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
}

describe("External Swift-DocC support", () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  it("should reject non-https external URLs", () => {
    expect(() =>
      validateExternalDocumentationUrl(
        "http://apple.github.io/swift-argument-parser/documentation/argumentparser",
      ),
    ).toThrow(/Only https/)
  })

  it("should reject malformed percent-encoded external paths", () => {
    expect(() => decodeExternalTargetPath("/external/%E0%A4%A")).toThrow(/Invalid external URL/)
  })

  it("should reject non-/external/* paths when decoding targets", () => {
    expect(() => decodeExternalTargetPath("/documentation/swift")).toThrow(/Invalid external URL/)
  })

  it("should reject empty /external/ targets", () => {
    expect(() => decodeExternalTargetPath("/external/")).toThrow(/Invalid external URL/)
  })

  it("should reject control characters and whitespace in external URLs", () => {
    expect(() =>
      validateExternalDocumentationUrl(" https://apple.github.io/documentation/argumentparser"),
    ).toThrow(/Invalid external URL/)
    expect(() =>
      validateExternalDocumentationUrl("https://apple.github.io/documentation/argumentparser\n"),
    ).toThrow(/Invalid external URL/)
  })

  it("should reject fragment identifiers in external URLs", () => {
    expect(() =>
      validateExternalDocumentationUrl(
        "https://apple.github.io/swift-argument-parser/documentation/argumentparser#section",
      ),
    ).toThrow(/fragments are not supported/i)
  })

  it("should decode valid percent-encoded external targets", () => {
    const decoded = decodeExternalTargetPath(
      "/external/https%3A%2F%2Fapple.github.io%2Fswift-argument-parser%2Fdocumentation%2Fargumentparser%3Fid%3D1",
    )
    expect(decoded).toBe(
      "https://apple.github.io/swift-argument-parser/documentation/argumentparser?id=1",
    )
  })

  it("should reject encoded control characters in /external/* targets", () => {
    expect(() =>
      decodeExternalTargetPath(
        "/external/https%3A%2F%2Fapple.github.io%2Fswift-argument-parser%2Fdocumentation%2Fargumentparser%0A",
      ),
    ).toThrow(/Invalid external URL/)
  })

  it("should enforce host blocklist", async () => {
    await expect(
      assertExternalDocumentationAccess(
        new URL("https://apple.github.io/swift-argument-parser/documentation/argumentparser"),
        {
          EXTERNAL_DOC_HOST_BLOCKLIST: "example.com\napple.github.io",
        },
      ),
    ).rejects.toThrow(/blocked by configuration/)
  })

  it("should prefer blocklist over allowlist when both match", async () => {
    await expect(
      assertExternalDocumentationAccess(new URL("https://docs.example.com/documentation/example"), {
        EXTERNAL_DOC_HOST_ALLOWLIST: "example.com",
        EXTERNAL_DOC_HOST_BLOCKLIST: "docs.example.com",
      }),
    ).rejects.toThrow(/blocked by configuration/)
  })

  it("should match allowlist domain suffixes", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response("User-agent: *\nAllow: /", { status: 200 }))

    await expect(
      assertExternalDocumentationAccess(new URL("https://a.b.example.com/documentation/example"), {
        EXTERNAL_DOC_HOST_ALLOWLIST: ".example.com",
      }),
    ).resolves.toBeUndefined()
  })

  it("should enforce host allowlist when configured", async () => {
    await expect(
      assertExternalDocumentationAccess(
        new URL("https://apple.github.io/swift-argument-parser/documentation/argumentparser"),
        {
          EXTERNAL_DOC_HOST_ALLOWLIST: "developer.apple.com\nswift.org",
        },
      ),
    ).rejects.toThrow(/not allowlisted/)
  })

  it("should block local and private hosts unless explicitly allowlisted", async () => {
    const blockedHosts = [
      "localhost",
      "example.local",
      "127.0.0.1",
      "10.0.0.1",
      "192.168.1.1",
      "172.16.0.1",
      "169.254.1.1",
      "[::1]",
      "[fc00::1]",
      "[fd12::1]",
      "[fe80::1]",
    ]

    global.fetch = vi.fn()
    for (const host of blockedHosts) {
      await expect(
        assertExternalDocumentationAccess(new URL(`https://${host}/documentation/example`), {}),
      ).rejects.toThrow(/local or private host/)
    }

    // Host policy should reject before any robots.txt request is made.
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it("should allow an explicitly allowlisted private host", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response("User-agent: *\nAllow: /", { status: 200 }))

    await expect(
      assertExternalDocumentationAccess(new URL("https://127.0.0.1/documentation/example"), {
        EXTERNAL_DOC_HOST_ALLOWLIST: "127.0.0.1",
      }),
    ).resolves.toBeUndefined()
  })

  it("should deny when robots.txt disallows", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("User-agent: *\nDisallow: /swift-argument-parser/documentation/", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }),
    )

    await expect(
      assertExternalDocumentationAccess(
        new URL("https://apple.github.io/swift-argument-parser/documentation/argumentparser"),
        {},
      ),
    ).rejects.toThrow(/robots\.txt/)

    expect(global.fetch).toHaveBeenCalledWith(
      "https://apple.github.io/robots.txt",
      expect.objectContaining({
        headers: expect.objectContaining({
          "User-Agent": EXTERNAL_DOC_USER_AGENT,
        }),
      }),
    )
  })

  it("should treat empty robots disallow as allow-all", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("User-agent: *\nDisallow:", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }),
    )

    await expect(
      assertExternalDocumentationAccess(
        new URL("https://allow-empty.example.com/documentation/example"),
        {},
      ),
    ).resolves.toBeUndefined()
  })

  it("should deny when robots has Disallow: / even with empty Allow:", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("User-agent: *\nAllow:\nDisallow: /", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }),
    )

    await expect(
      assertExternalDocumentationAccess(
        new URL("https://deny-all.example.com/documentation/example"),
        {},
      ),
    ).rejects.toThrow(/robots\.txt/)
  })

  it("should prefer specific user-agent robots group over wildcard", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        "User-agent: *\nDisallow: /\n\nUser-agent: sosumi-ai\nAllow: /documentation/\nDisallow: /",
        {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        },
      ),
    )

    await expect(
      assertExternalDocumentationAccess(
        new URL("https://specific-ua.example.com/documentation/example"),
        {},
      ),
    ).resolves.toBeUndefined()
  })

  it("should cache robots.txt policy per origin to reduce repeated fetches", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("User-agent: *\nAllow: /", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }),
    )

    await assertExternalDocumentationAccess(
      new URL("https://docs.example.com/documentation/one"),
      {},
    )
    await assertExternalDocumentationAccess(
      new URL("https://docs.example.com/documentation/two"),
      {},
    )

    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it("should fall back to root domain robots.txt when subdomain robots.txt is 403 or 404", async () => {
    // Real robots.txt from https://daily.co/robots.txt (subdomain reference-ios.daily.co returns 403, e.g. S3/CloudFront)
    const dailyCoRobotsTxt = `# *
User-agent: *
Allow: /

# Host
Host: https://www.daily.co

# Sitemaps
Sitemap: https://www.daily.co/sitemap.xml
Sitemap: https://www.daily.co/resources/sitemap.xml
Sitemap: https://www.daily.co/partners/sitemap.xml
Sitemap: https://www.daily.co/videosaurus/sitemap.xml
Sitemap: https://www.daily.co/blog/sitemap.xml
Sitemap: https://docs.daily.co/sitemap.xml
`

    global.fetch = vi.fn().mockImplementation((url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString()
      if (u === "https://reference-ios.daily.co/robots.txt") {
        return Promise.resolve(
          new Response(null, {
            status: 403,
            headers: { "content-type": "application/xml" },
          }),
        )
      }
      if (u === "https://daily.co/robots.txt") {
        return Promise.resolve(
          new Response(dailyCoRobotsTxt, {
            status: 200,
            headers: { "Content-Type": "text/plain" },
          }),
        )
      }
      return Promise.reject(new Error(`Unexpected fetch: ${u}`))
    })

    await expect(
      assertExternalDocumentationAccess(
        new URL("https://reference-ios.daily.co/documentation/some/module"),
        {},
      ),
    ).resolves.toBeUndefined()

    expect(global.fetch).toHaveBeenNthCalledWith(
      1,
      "https://reference-ios.daily.co/robots.txt",
      expect.objectContaining({
        headers: expect.objectContaining({ "User-Agent": EXTERNAL_DOC_USER_AGENT }),
      }),
    )
    expect(global.fetch).toHaveBeenNthCalledWith(
      2,
      "https://daily.co/robots.txt",
      expect.objectContaining({
        headers: expect.objectContaining({ "User-Agent": EXTERNAL_DOC_USER_AGENT }),
      }),
    )
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it("should allow fetch when both subdomain and root domain robots.txt are 404", async () => {
    global.fetch = vi.fn().mockImplementation((url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString()
      if (u === "https://docs.example.org/robots.txt" || u === "https://example.org/robots.txt") {
        return Promise.resolve(new Response(null, { status: 404 }))
      }
      return Promise.reject(new Error(`Unexpected fetch: ${u}`))
    })

    await expect(
      assertExternalDocumentationAccess(
        new URL("https://docs.example.org/documentation/some/module"),
        {},
      ),
    ).resolves.toBeUndefined()

    expect(global.fetch).toHaveBeenCalledWith(
      "https://docs.example.org/robots.txt",
      expect.any(Object),
    )
    expect(global.fetch).toHaveBeenCalledWith("https://example.org/robots.txt", expect.any(Object))
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it("should build and fetch external DocC JSON", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("User-agent: *\nAllow: /", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ metadata: { title: "Daily" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )

    const data = await fetchExternalDocCJSON(
      new URL("https://json-basic.example.com/documentation/example"),
    )

    expect(data.metadata?.title).toBe("Daily")
    expect(global.fetch).toHaveBeenCalledWith(
      "https://json-basic.example.com/data/documentation/example.json",
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: "application/json",
        }),
      }),
    )
  })

  it("should build and fetch external DocC JSON for hosted base paths", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("User-agent: *\nAllow: /", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ metadata: { title: "ArgumentParser" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )

    const data = await fetchExternalDocCJSON(
      new URL("https://docs-hosted.example.com/swift-argument-parser/documentation/argumentparser"),
    )

    expect(data.metadata?.title).toBe("ArgumentParser")
    expect(global.fetch).toHaveBeenCalledWith(
      "https://docs-hosted.example.com/swift-argument-parser/data/documentation/argumentparser.json",
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: "application/json",
        }),
      }),
    )
  })

  it("should honor restrictive X-Robots-Tag on external JSON responses", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("User-agent: *\nAllow: /", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ metadata: { title: "Daily" } }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Robots-Tag": "noai",
          },
        }),
      )

    await expect(
      fetchExternalDocCJSON(new URL("https://xrobots.example.com/documentation/argumentparser")),
    ).rejects.toThrow(ExternalAccessError)
  })

  it("should report a missing external page as ExternalNotFoundError, not an access denial", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("User-agent: *\nAllow: /", { status: 200 }))
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))

    const result = fetchExternalDocCJSON(
      new URL("https://notfound.example.com/documentation/argumentparser"),
    )
    await expect(result).rejects.toBeInstanceOf(ExternalNotFoundError)
    await expect(result).rejects.not.toBeInstanceOf(ExternalAccessError)
  })

  it("builds the DocC JSON URL on the requested host, even for a path that starts with //", () => {
    const jsonUrl = buildExternalDocCJsonUrl(
      new URL("https://docs.example.com//evil.example/documentation/argumentparser?ref=x"),
    )

    expect(jsonUrl.host).toBe("docs.example.com")
    expect(jsonUrl.toString()).toBe(
      "https://docs.example.com//evil.example/data/documentation/argumentparser.json",
    )
  })

  it("does not request another host for a DocC path that starts with //", async () => {
    const fetchMock = mockSite({})

    await expect(
      fetchExternalDocCJSON(
        new URL("https://slashes.example.com//evil.example/documentation/argumentparser"),
      ),
    ).rejects.toBeInstanceOf(ExternalNotFoundError)
    expect(
      requestedUrls(fetchMock).every((url) => url.startsWith("https://slashes.example.com/")),
    ).toBe(true)
  })

  describe("DocC JSON redirects", () => {
    const JSON_PATH = "/data/documentation/argumentparser.json"

    it("follows a redirect within the host one request at a time", async () => {
      const fetchMock = mockSite({
        [`https://within.example.com${JSON_PATH}`]: redirect(
          "/v2/data/documentation/argumentparser.json",
        ),
        "https://within.example.com/v2/data/documentation/argumentparser.json": json({
          metadata: { title: "Moved" },
        }),
      })

      const data = await fetchExternalDocCJSON(
        new URL("https://within.example.com/documentation/argumentparser"),
      )

      expect(data.metadata?.title).toBe("Moved")
      expect(requestedUrls(fetchMock)).toEqual([
        "https://within.example.com/robots.txt",
        `https://within.example.com${JSON_PATH}`,
        "https://within.example.com/v2/data/documentation/argumentparser.json",
      ])
      for (const [, init] of fetchMock.mock.calls) {
        expect(init).toMatchObject({ redirect: "manual" })
      }
    })

    it("checks robots.txt on another host before it requests the redirect target", async () => {
      const fetchMock = mockSite({
        [`https://from.example.com${JSON_PATH}`]: redirect(
          `https://to.example.com${JSON_PATH}?ref=moved`,
          302,
        ),
      })

      const result = fetchExternalDocCJSON(
        new URL("https://from.example.com/documentation/argumentparser"),
      )

      await expect(result).rejects.toThrow(
        `No Swift-DocC documentation page exists at https://from.example.com/documentation/argumentparser (https://to.example.com${JSON_PATH} returned 404).`,
      )
      expect(requestedUrls(fetchMock)).toEqual([
        "https://from.example.com/robots.txt",
        `https://from.example.com${JSON_PATH}`,
        "https://to.example.com/robots.txt",
        `https://to.example.com${JSON_PATH}?ref=moved`,
      ])
    })

    it("does not request a redirect target on a host that the host policy blocks", async () => {
      const fetchMock = mockSite({
        [`https://allowed.example.com${JSON_PATH}`]: redirect(
          `https://blocked.example.net${JSON_PATH}`,
        ),
      })

      await expect(
        fetchExternalDocCJSON(new URL("https://allowed.example.com/documentation/argumentparser"), {
          EXTERNAL_DOC_HOST_BLOCKLIST: "blocked.example.net",
        }),
      ).rejects.toThrow(/blocked by configuration/)
      expect(requestedUrls(fetchMock).some((url) => url.includes("blocked.example.net"))).toBe(
        false,
      )
    })

    it("does not request a redirect target on a private host", async () => {
      const fetchMock = mockSite({
        [`https://ssrf.example.com${JSON_PATH}`]: redirect("https://127.0.0.1/secret"),
      })

      await expect(
        fetchExternalDocCJSON(new URL("https://ssrf.example.com/documentation/argumentparser")),
      ).rejects.toThrow(/local or private host/)
      expect(requestedUrls(fetchMock).some((url) => url.includes("127.0.0.1"))).toBe(false)
    })

    it("does not request an HTTP redirect target", async () => {
      const fetchMock = mockSite({
        [`https://plain.example.com${JSON_PATH}`]: redirect(
          `http://plain.example.com${JSON_PATH}?token=secret`,
        ),
      })

      const result = fetchExternalDocCJSON(
        new URL("https://plain.example.com/documentation/argumentparser?ref=link"),
      )

      await expect(result).rejects.toMatchObject({
        status: 502,
        message: `https://plain.example.com${JSON_PATH} redirected to an unsupported URL.`,
      })
      expect(requestedUrls(fetchMock).some((url) => url.startsWith("http:"))).toBe(false)
    })

    it("does not request a redirect target that robots.txt disallows", async () => {
      const fetchMock = mockSite({
        "https://robots-redirect.example.com/robots.txt": () =>
          new Response("User-agent: *\nDisallow: /private/\n", { status: 200 }),
        [`https://robots-redirect.example.com${JSON_PATH}`]: redirect(`/private${JSON_PATH}`),
      })

      await expect(
        fetchExternalDocCJSON(
          new URL("https://robots-redirect.example.com/documentation/argumentparser"),
        ),
      ).rejects.toMatchObject({ name: "ExternalAccessError", status: 403 })
      expect(requestedUrls(fetchMock)).not.toContain(
        `https://robots-redirect.example.com/private${JSON_PATH}`,
      )
    })

    it("stops with a 502 error, without the query string, after too many redirects", async () => {
      const loopUrl = (index: number) => `https://loop.example.com/loop-${index}.json?ref=x`
      const pages: Record<string, () => Response> = {
        [`https://loop.example.com${JSON_PATH}`]: redirect(loopUrl(0)),
      }
      for (let index = 0; index <= MAX_EXTERNAL_REDIRECTS + 1; index++) {
        pages[loopUrl(index)] = redirect(loopUrl(index + 1))
      }
      const fetchMock = mockSite(pages)

      const result = fetchExternalDocCJSON(
        new URL("https://loop.example.com/documentation/argumentparser"),
      )

      await expect(result).rejects.toBeInstanceOf(HTTPException)
      await expect(result).rejects.toMatchObject({
        status: 502,
        message: `https://loop.example.com/loop-${MAX_EXTERNAL_REDIRECTS - 1}.json redirected more than ${MAX_EXTERNAL_REDIRECTS} times.`,
      })
      const jsonRequests = requestedUrls(fetchMock).filter((url) => !url.endsWith("/robots.txt"))
      expect(jsonRequests).toHaveLength(MAX_EXTERNAL_REDIRECTS + 1)
    })
  })

  describe("robots.txt redirects", () => {
    it("follows a redirect to robots.txt on the same host and applies its rules", async () => {
      const fetchMock = mockSite({
        "https://robots-moved.example.com/robots.txt": redirect("/site/robots.txt"),
        "https://robots-moved.example.com/site/robots.txt": () =>
          new Response("User-agent: *\nDisallow: /documentation/\n", { status: 200 }),
      })

      await expect(
        assertExternalDocumentationAccess(
          new URL("https://robots-moved.example.com/documentation/example"),
          {},
        ),
      ).rejects.toMatchObject({ name: "ExternalAccessError", status: 403 })
      expect(requestedUrls(fetchMock)).toEqual([
        "https://robots-moved.example.com/robots.txt",
        "https://robots-moved.example.com/site/robots.txt",
      ])
      for (const [, init] of fetchMock.mock.calls) {
        expect(init).toMatchObject({ redirect: "manual" })
      }
    })

    it("applies robots.txt from another host to the original host before any JSON request", async () => {
      const fetchMock = mockSite({
        "https://apex-redirect.example/robots.txt": redirect(
          "https://www.apex-redirect.example/robots.txt",
        ),
        "https://www.apex-redirect.example/robots.txt": () =>
          new Response("User-agent: *\nDisallow: /\n", { status: 200 }),
      })

      await expect(
        fetchExternalDocCJSON(new URL("https://apex-redirect.example/documentation/example")),
      ).rejects.toMatchObject({ name: "ExternalAccessError", status: 403 })
      expect(requestedUrls(fetchMock)).toEqual([
        "https://apex-redirect.example/robots.txt",
        "https://www.apex-redirect.example/robots.txt",
      ])
    })

    it.each([
      ["HTTP", "http://www.refused-http.example/robots.txt", {}],
      [
        "a blocked host",
        "https://robots.blocked.example/robots.txt",
        { EXTERNAL_DOC_HOST_BLOCKLIST: "blocked.example" },
      ],
      ["a private host", "https://10.0.0.1/robots.txt", {}],
      ["a URL with credentials", "https://user:pw@www.refused-creds.example/robots.txt", {}],
    ])("denies access when robots.txt redirects to %s", async (name, target, policyEnv) => {
      const host = `refused-${name.toLowerCase().replace(/\W+/g, "-")}.example`
      const fetchMock = mockSite({ [`https://${host}/robots.txt`]: redirect(target) })

      await expect(
        fetchExternalDocCJSON(new URL(`https://${host}/documentation/example`), policyEnv),
      ).rejects.toMatchObject({ name: "ExternalAccessError", status: 403 })
      expect(requestedUrls(fetchMock)).toEqual([`https://${host}/robots.txt`])
    })

    it("denies access when robots.txt redirects too many times", async () => {
      const fetchMock = mockSite({
        "https://robots-loop.com/robots.txt": redirect("/robots.txt"),
      })

      await expect(
        assertExternalDocumentationAccess(new URL("https://robots-loop.com/documentation/x"), {}),
      ).rejects.toMatchObject({ name: "ExternalAccessError", status: 403 })
      expect(requestedUrls(fetchMock)).toHaveLength(MAX_EXTERNAL_REDIRECTS + 1)
    })
  })

  it("should rewrite relative /documentation links for external origins", async () => {
    const result = await renderFromJSON(
      {
        metadata: { title: "Daily" },
        topicSections: [
          {
            title: "Classes",
            identifiers: [
              "doc://org.swift.ArgumentParser/documentation/ArgumentParser/ArgumentParser",
            ],
          },
        ],
        references: {
          "doc://org.swift.ArgumentParser/documentation/ArgumentParser/ArgumentParser": {
            title: "ArgumentParser",
            url: "/documentation/argumentparser/argumentparser",
          },
        },
      },
      "https://apple.github.io/documentation/argumentparser",
      { externalOrigin: "https://apple.github.io" },
    )

    expect(result).toContain(
      "[ArgumentParser](/external/https://apple.github.io/documentation/argumentparser/argumentparser)",
    )
  })

  it("should build navigation for nested hosted base-path documentation URLs", async () => {
    const result = await renderFromJSON(
      {
        metadata: { title: "ArgumentParser" },
        abstract: [{ type: "text", text: "Configuration for a command." }],
      },
      "https://apple.github.io/swift-argument-parser/documentation/argumentparser/commandconfiguration",
      { externalOrigin: "https://apple.github.io/swift-argument-parser" },
    )

    expect(result).toContain(
      "**Navigation:** [Argumentparser](/external/https://apple.github.io/swift-argument-parser/documentation/argumentparser)",
    )
  })

  it("credits an external page to its own site, not to Apple", async () => {
    const result = await renderFromJSON(
      {
        metadata: { title: "SwiftDocCPlugin" },
        abstract: [{ type: "text", text: "Produce Swift-DocC documentation." }],
      },
      "https://swiftlang.github.io/swift-docc-plugin/documentation/swiftdoccplugin",
      { externalOrigin: "https://swiftlang.github.io/swift-docc-plugin" },
    )

    expect(result).toContain("All documentation belongs to the owners of swiftlang.github.io.")
    expect(result).not.toContain("Apple Inc.")
  })
})

describe("External documentation error responses", () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
  })

  // Serve robots.txt from `robots` and answer every DocC JSON request with `json`.
  function mockExternalHost(robots: string, json: () => Response) {
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      if (url.pathname === "/robots.txt") {
        return Promise.resolve(new Response(robots, { status: 200 }))
      }
      return Promise.resolve(json())
    }) as typeof fetch
  }

  function requestExternal(target: string, accept?: string) {
    return app.request(
      `https://sosumi.ai/external/${target}`,
      accept ? { headers: { Accept: accept } } : {},
      env,
    )
  }

  it("answers 403 without a JSON request when robots.txt disallows the page but not its JSON", async () => {
    mockExternalHost(
      "User-agent: *\nDisallow: /documentation/\n",
      () => new Response(JSON.stringify({ metadata: { title: "Served" } }), { status: 200 }),
    )

    const response = await requestExternal("https://page-robots.example.com/documentation/example")

    expect(response.status).toBe(403)
    const urls = vi.mocked(global.fetch).mock.calls.map(([input]) => String(input))
    expect(urls).toEqual(["https://page-robots.example.com/robots.txt"])
  })

  it("answers a missing page with 404 and a not-found page without the opt-out list", async () => {
    mockExternalHost("User-agent: *\nAllow: /", () => new Response("Not Found", { status: 404 }))

    const response = await requestExternal(
      "https://missing-page.example.com/documentation/api-design-guidelines",
    )
    const body = await response.text()

    expect(response.status).toBe(404)
    expect(body).toContain("# External Documentation Not Found")
    expect(body).toContain(
      "No Swift-DocC documentation page exists at https://missing-page.example.com/documentation/api-design-guidelines",
    )
    expect(body).not.toContain("Access Denied")
    expect(body).not.toContain("Opt-out controls")
  })

  it("keeps the query string of a missing page out of the logged error", async () => {
    mockExternalHost("User-agent: *\nAllow: /", () => new Response("Not Found", { status: 404 }))
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})

    try {
      // An encoded `?` reaches the route as part of the external URL.
      const response = await requestExternal(
        "https://query-page.example.com/documentation/argumentparser%3Ftoken%3Dsecret",
      )

      expect(response.status).toBe(404)
      expect(await response.text()).not.toContain("secret")
      expect(consoleWarn).toHaveBeenCalledTimes(1)
      const [, loggedError] = consoleWarn.mock.calls[0]
      expect(loggedError).toBeInstanceOf(ExternalNotFoundError)
      expect(String(loggedError)).toContain(
        "https://query-page.example.com/documentation/argumentparser",
      )
      expect(String(loggedError)).not.toContain("?")
      expect(String(loggedError)).not.toContain("secret")
    } finally {
      consoleWarn.mockRestore()
    }
  })

  it("answers a missing page as JSON with a not-found error", async () => {
    mockExternalHost("User-agent: *\nAllow: /", () => new Response("Not Found", { status: 404 }))

    const response = await requestExternal(
      "https://missing-json.example.com/documentation/missing",
      "application/json",
    )

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: "External documentation not found" })
  })

  it("answers a robots.txt denial with 403 and the opt-out list", async () => {
    mockExternalHost("User-agent: *\nDisallow: /", () => new Response("{}", { status: 200 }))

    const response = await requestExternal(
      "https://denied.example.com/documentation/argumentparser",
    )
    const body = await response.text()

    expect(response.status).toBe(403)
    expect(body).toContain("# External Documentation Access Denied")
    expect(body).toContain("External host denied access for this path via robots.txt.")
    expect(body).toContain("## Opt-out controls supported")
  })

  it("answers an X-Robots-Tag denial as JSON with an access-denied error", async () => {
    mockExternalHost(
      "User-agent: *\nAllow: /",
      () => new Response("{}", { status: 200, headers: { "X-Robots-Tag": "noai" } }),
    )

    const response = await requestExternal(
      "https://xrobots-denied.example.com/documentation/argumentparser",
      "application/json",
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: "External documentation access denied" })
  })

  it("answers an invalid URL with 400 and no access-denial page", async () => {
    const response = await requestExternal(
      "http://insecure.example.com/documentation/argumentparser",
    )
    const body = await response.text()

    expect(response.status).toBe(400)
    expect(body).toContain("# Invalid External Documentation URL")
    expect(body).not.toContain("Opt-out controls")
  })
})
