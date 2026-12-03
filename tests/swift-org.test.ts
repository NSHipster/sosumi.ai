import { env } from "cloudflare:test"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import app from "../src/index"
import {
  buildSwiftOrgPageUrl,
  ExternalNotFoundError,
  fetchExternalDocumentationMarkdown,
  renderSwiftOrgHtml,
} from "../src/lib/external"
import apiDesignGuidelinesHtml from "./fixtures/external/swift-org-api-design-guidelines.html?raw"

const PAGE_URL = "https://www.swift.org/documentation/api-design-guidelines/"
const DOCC_JSON_URL = "https://www.swift.org/data/documentation/api-design-guidelines.json"
const ALLOW_ALL_ROBOTS = "User-agent: *\nDisallow: /builds/\n"

interface MockSite {
  robots?: string
  docCJson?: unknown
  html?: string
  htmlHeaders?: Record<string, string>
}

/** Mock `fetch` for swift.org: robots.txt, a missing DocC JSON file, and an HTML page. */
function mockSwiftOrg(site: MockSite = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.pathname === "/robots.txt") {
      return new Response(site.robots ?? ALLOW_ALL_ROBOTS, { status: 200 })
    }
    if (url.pathname.startsWith("/data/documentation/")) {
      if (site.docCJson) {
        return new Response(JSON.stringify(site.docCJson), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/html" } })
    }
    if (url.toString() === PAGE_URL) {
      return new Response(site.html ?? apiDesignGuidelinesHtml, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=UTF-8", ...site.htmlHeaders },
      })
    }
    return new Response("Not Found", { status: 404 })
  })
  global.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function requestedUrls(fetchMock: ReturnType<typeof mockSwiftOrg>): string[] {
  return fetchMock.mock.calls.map(([input]) =>
    input instanceof Request ? input.url : input.toString(),
  )
}

function withoutTimestamp(markdown: string): string {
  return markdown.replace(/^timestamp: .*$/m, "")
}

describe("swift.org pages that are not DocC", () => {
  const originalFetch = global.fetch
  let clock = Date.UTC(2030, 0, 1)

  beforeEach(() => {
    // The robots.txt policy is cached per origin for five minutes. Move the
    // clock forward an hour for each test so that every test reads its own
    // mocked robots.txt.
    clock += 60 * 60 * 1000
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(clock)
  })

  afterEach(() => {
    vi.useRealTimers()
    global.fetch = originalFetch
  })

  describe("renderSwiftOrgHtml", () => {
    const { markdown, title } = renderSwiftOrgHtml(apiDesignGuidelinesHtml, new URL(PAGE_URL))

    it("renders the page title as front matter and a heading", () => {
      expect(title).toBe("API Design Guidelines")
      expect(markdown).toMatch(/^---\ntitle: API Design Guidelines\nsource: /)
      expect(markdown).toContain(`source: ${PAGE_URL}\n`)
      expect(markdown).toContain("\n# API Design Guidelines\n")
      expect(markdown.match(/^# /gm)).toHaveLength(1)
    })

    it("leaves out site navigation, footer, scripts, styles, and form controls", () => {
      expect(markdown).not.toContain("Expand all details now")
      expect(markdown).not.toContain("Details are never hidden")
      expect(markdown).not.toContain("show_or_hide_all")
      expect(markdown).not.toContain("overflow: visible")
      expect(markdown).not.toContain("<input")
      expect(markdown).not.toContain("<svg")
      expect(markdown).not.toContain("Permalink for")
      expect(markdown).not.toMatch(/^#+ (Tools|Community|Governance)$/m)
      expect(markdown).not.toContain("Getting Started")
    })

    it("shows details that the page hides behind checkboxes", () => {
      expect(markdown).toContain(
        "- **Use Swift’s [dialect of Markdown](https://developer.apple.com/library/prerelease/mac/documentation/Xcode/Reference/xcode_markup_formatting_ref/).**",
      )
      expect(markdown).toContain(
        "If we were to omit the word `at` from the method signature, it could imply to the reader that the method searches for and removes an element equal to `x`",
      )
    })

    it("keeps headings, lists, and links as absolute URLs", () => {
      expect(markdown).toContain("\n## Naming\n")
      expect(markdown).toContain("\n### Promote Clear Usage\n")
      expect(markdown).toContain(
        "- [Introduction](https://www.swift.org/documentation/api-design-guidelines/#introduction)",
      )
      expect(markdown).toContain(
        "  - [Promote Clear Usage](https://www.swift.org/documentation/api-design-guidelines/#promote-clear-usage)",
      )
      expect(markdown).not.toMatch(/\]\((?!https?:|mailto:)/)
    })

    it("keeps code blocks with their language", () => {
      expect(markdown).toContain(
        [
          "    ```swift",
          '    /// **Returns a "view" of `self` containing the same elements in**',
          "    /// **reverse order.**",
          "    func reversed() -> ReverseCollection<Self>",
          "    ```",
        ].join("\n"),
      )
      const openingFences = markdown.match(/^ *```\S+$/gm) ?? []
      const closingFences = markdown.match(/^ *```$/gm) ?? []
      expect(openingFences.length).toBeGreaterThan(40)
      expect(closingFences).toHaveLength(openingFences.length)
    })

    it("keeps tables", () => {
      expect(markdown).toContain("|  |  |  |  |\n      | --- | --- | --- | --- |")
      expect(markdown).toContain(
        "| [Attention](https://developer.apple.com/library/prerelease/mac/documentation/Xcode/Reference/xcode_markup_formatting_ref/Attention.html) |",
      )
    })

    it("ends with the sosumi.ai footer crediting swift.org", () => {
      expect(markdown).toContain(
        "*This is unofficial content. All documentation belongs to the owners of www.swift.org.*",
      )
    })
  })

  it("normalizes page URLs to the www host with a trailing slash", () => {
    for (const url of [
      "https://www.swift.org/documentation/api-design-guidelines",
      "https://www.swift.org/documentation/api-design-guidelines/",
      "https://swift.org/documentation/api-design-guidelines",
    ]) {
      expect(buildSwiftOrgPageUrl(new URL(url)).toString()).toBe(PAGE_URL)
    }
    expect(buildSwiftOrgPageUrl(new URL("https://www.swift.org/blog/post.html")).toString()).toBe(
      "https://www.swift.org/blog/post.html",
    )
  })

  it("falls back to the HTML page when the DocC JSON is missing", async () => {
    const fetchMock = mockSwiftOrg()

    const markdown = await fetchExternalDocumentationMarkdown(
      "https://www.swift.org/documentation/api-design-guidelines",
    )

    expect(markdown).toContain("# API Design Guidelines")
    expect(requestedUrls(fetchMock)).toEqual([
      "https://www.swift.org/robots.txt",
      DOCC_JSON_URL,
      PAGE_URL,
    ])
    expect(fetchMock).toHaveBeenLastCalledWith(
      PAGE_URL,
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "text/html,application/xhtml+xml" }),
      }),
    )
  })

  it("gives the same result for URLs with and without a trailing slash", async () => {
    mockSwiftOrg()
    const results = []
    for (const url of [
      "https://www.swift.org/documentation/api-design-guidelines",
      "https://www.swift.org/documentation/api-design-guidelines/",
      "https://swift.org/documentation/api-design-guidelines/",
    ]) {
      results.push(withoutTimestamp(await fetchExternalDocumentationMarkdown(url)))
    }
    expect(results[1]).toBe(results[0])
    expect(results[2]).toBe(results[0])
  })

  it("serves the converted page from the /external/ route", async () => {
    mockSwiftOrg()
    const response = await app.request(
      `https://sosumi.ai/external/${PAGE_URL}`,
      { headers: { Accept: "text/markdown" } },
      { ASSETS: env.ASSETS, NODE_ENV: "development" },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toContain("text/markdown")
    expect(await response.text()).toContain("# API Design Guidelines")
  })

  it("renders swift.org DocC JSON without fetching HTML", async () => {
    const fetchMock = mockSwiftOrg({
      docCJson: { metadata: { title: "Swift-DocC" }, primaryContentSections: [] },
    })

    const markdown = await fetchExternalDocumentationMarkdown(
      "https://www.swift.org/documentation/docc",
    )

    expect(markdown).toContain("# Swift-DocC")
    expect(requestedUrls(fetchMock)).toEqual([
      "https://www.swift.org/robots.txt",
      "https://www.swift.org/data/documentation/docc.json",
    ])
  })

  it("applies robots.txt to the HTML page", async () => {
    mockSwiftOrg({
      robots: "User-agent: sosumi-ai\nDisallow: /documentation/api-design-guidelines/\n",
    })

    await expect(
      fetchExternalDocumentationMarkdown(
        "https://www.swift.org/documentation/api-design-guidelines",
      ),
    ).rejects.toMatchObject({ name: "ExternalAccessError", status: 403 })
  })

  it("applies the host blocklist to the HTML page", async () => {
    const fetchMock = mockSwiftOrg()

    await expect(
      fetchExternalDocumentationMarkdown("https://swift.org/documentation/api-design-guidelines", {
        EXTERNAL_DOC_HOST_BLOCKLIST: "www.swift.org",
      }),
    ).rejects.toThrow(/blocked by configuration/)
    expect(requestedUrls(fetchMock)).not.toContain(PAGE_URL)
  })

  it("honors a restrictive X-Robots-Tag on the HTML page", async () => {
    mockSwiftOrg({ htmlHeaders: { "X-Robots-Tag": "noai" } })

    await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toMatchObject({
      name: "ExternalAccessError",
      status: 403,
    })
  })

  it("honors a restrictive robots meta tag on the HTML page", async () => {
    mockSwiftOrg({
      html: apiDesignGuidelinesHtml.replace(
        "<head>",
        '<head><meta name="robots" content="noindex, nofollow">',
      ),
    })

    await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toMatchObject({
      name: "ExternalAccessError",
      status: 403,
    })
  })

  it("reports not found, naming both URLs, when neither DocC JSON nor an HTML page exists", async () => {
    mockSwiftOrg()

    const result = fetchExternalDocumentationMarkdown(
      "https://www.swift.org/documentation/missing-page",
    )

    await expect(result).rejects.toBeInstanceOf(ExternalNotFoundError)
    await expect(result).rejects.toThrow(
      "No Swift-DocC documentation page or swift.org HTML page exists at https://www.swift.org/documentation/missing-page (https://www.swift.org/data/documentation/missing-page.json returned 404; https://www.swift.org/documentation/missing-page/ returned 404).",
    )
  })

  it("keeps query strings out of the swift.org not-found message", async () => {
    mockSwiftOrg()

    const result = fetchExternalDocumentationMarkdown(
      "https://www.swift.org/documentation/missing-page?token=secret",
    )

    await expect(result).rejects.toThrow(
      "No Swift-DocC documentation page or swift.org HTML page exists at https://www.swift.org/documentation/missing-page (https://www.swift.org/data/documentation/missing-page.json returned 404; https://www.swift.org/documentation/missing-page/ returned 404).",
    )
    await expect(result).rejects.not.toThrow(/\?|token|secret/)
  })

  it("names the redirect destination when the swift.org page redirects to a 404", async () => {
    const swiftOrg = mockSwiftOrg()
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url !== "https://www.swift.org/documentation/old-page/?ref=link") {
        return swiftOrg(input)
      }
      const notFound = new Response("Not Found", { status: 404 })
      // A constructed Response cannot set these, but a redirected `fetch` sets both.
      Object.defineProperty(notFound, "redirected", { value: true })
      Object.defineProperty(notFound, "url", {
        value: "https://www.swift.org/documentation/new-page/?ref=moved",
      })
      return notFound
    }) as unknown as typeof fetch

    await expect(
      fetchExternalDocumentationMarkdown("https://www.swift.org/documentation/old-page?ref=link"),
    ).rejects.toThrow(
      "No Swift-DocC documentation page or swift.org HTML page exists at https://www.swift.org/documentation/old-page (https://www.swift.org/data/documentation/old-page.json returned 404; https://www.swift.org/documentation/new-page/ returned 404).",
    )
  })

  it("reports not found when the swift.org page redirects off swift.org", async () => {
    const swiftOrg = mockSwiftOrg()
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url !== PAGE_URL) {
        return swiftOrg(input)
      }
      const page = new Response(apiDesignGuidelinesHtml, {
        headers: { "Content-Type": "text/html" },
      })
      Object.defineProperty(page, "redirected", { value: true })
      Object.defineProperty(page, "url", { value: "https://example.com/elsewhere?id=1" })
      return page
    }) as unknown as typeof fetch

    await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toThrow(
      "; https://example.com/elsewhere is not on swift.org).",
    )
  })

  it("reports not found when the swift.org page is not HTML", async () => {
    mockSwiftOrg({ htmlHeaders: { "Content-Type": "application/pdf" } })

    await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toThrow(
      `${PAGE_URL} is not an HTML page`,
    )
  })

  it("answers a missing swift.org page with the not-found page on the /external/ route", async () => {
    mockSwiftOrg()

    const response = await app.request(
      "https://sosumi.ai/external/https://www.swift.org/documentation/missing-page",
      { headers: { Accept: "text/markdown" } },
      { ASSETS: env.ASSETS, NODE_ENV: "development" },
    )
    const body = await response.text()

    expect(response.status).toBe(404)
    expect(body).toContain("# External Documentation Not Found")
    expect(body).toContain("No Swift-DocC documentation page or swift.org HTML page exists at")
    expect(body).not.toContain("Access Denied")
  })

  it("answers an invalid swift.org URL with the bad-request page", async () => {
    const fetchMock = mockSwiftOrg()

    const response = await app.request(
      "https://sosumi.ai/external/http://www.swift.org/documentation/api-design-guidelines/",
      { headers: { Accept: "text/markdown" } },
      { ASSETS: env.ASSETS, NODE_ENV: "development" },
    )

    expect(response.status).toBe(400)
    expect(await response.text()).toContain("# Invalid External Documentation URL")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("still returns 404 for other hosts when the DocC JSON is missing", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      if (url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nAllow: /", { status: 200 })
      }
      return new Response("<html><body><main><article>Page</article></main></body></html>", {
        status: url.pathname.startsWith("/data/") ? 404 : 200,
        headers: { "Content-Type": "text/html" },
      })
    })
    global.fetch = fetchMock as unknown as typeof fetch

    const response = await app.request(
      "https://sosumi.ai/external/https://docs.example.org/documentation/guide",
      { headers: { Accept: "text/markdown" } },
      { ASSETS: env.ASSETS, NODE_ENV: "development" },
    )

    expect(response.status).toBe(404)
    const body = await response.text()
    expect(body).toContain(
      "No Swift-DocC documentation page exists at https://docs.example.org/documentation/guide",
    )
    expect(body).not.toContain("swift.org HTML page")
    expect(requestedUrls(fetchMock)).toEqual([
      "https://docs.example.org/robots.txt",
      "https://docs.example.org/data/documentation/guide.json",
    ])
  })
})
