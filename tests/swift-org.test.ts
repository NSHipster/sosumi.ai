import { env } from "cloudflare:test"
import { HTTPException } from "hono/http-exception"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import publicSkill from "../public/SKILL.md?raw"
import app from "../src/index"
import {
  buildSwiftOrgPageUrl,
  ExternalNotFoundError,
  exceedsHtmlNesting,
  fetchExternalDocumentationMarkdown,
  MAX_EXTERNAL_REDIRECTS,
  MAX_HTML_NESTING,
  MAX_SWIFT_ORG_HTML_BYTES,
  renderSwiftOrgHtml,
} from "../src/lib/external"
import { CONTENT_TOO_DEEP } from "../src/lib/markdown"
import apiDesignGuidelinesHtml from "./fixtures/external/swift-org-api-design-guidelines.html?raw"

const PAGE_URL = "https://www.swift.org/documentation/api-design-guidelines/"
const DOCC_JSON_URL = "https://www.swift.org/data/documentation/api-design-guidelines.json"
const ALLOW_ALL_ROBOTS = "User-agent: *\nDisallow: /builds/\n"

interface MockSite {
  robots?: string
  docCJson?: unknown
  html?: string
  htmlHeaders?: Record<string, string>
  /** Responses for exact URLs, checked before the defaults. */
  pages?: Record<string, () => Response>
}

/** Mock `fetch` for swift.org: robots.txt, a missing DocC JSON file, and an HTML page. */
function mockSwiftOrg(site: MockSite = {}) {
  // `init` is unused, but declaring it types `mock.calls` with both arguments.
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const page = site.pages?.[url.toString()]
    if (page) {
      return page()
    }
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

function redirect(location: string, status = 301): () => Response {
  return () => new Response(null, { status, headers: { Location: location } })
}

/** Render an HTML snippet as the article of a swift.org page. */
function renderArticle(articleHtml: string): string {
  const result = renderSwiftOrgHtml(
    `<html><head><title>Test | Swift.org</title></head><body><main><article>${articleHtml}</article></main></body></html>`,
    new URL(PAGE_URL),
  )
  if (result.kind !== "page") {
    throw new Error(`Expected a page, got ${result.kind}`)
  }
  return result.markdown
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
    const result = renderSwiftOrgHtml(apiDesignGuidelinesHtml, new URL(PAGE_URL))
    if (result.kind !== "page") {
      throw new Error(`Expected a page, got ${result.kind}`)
    }
    const { markdown, title } = result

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
          '    /// Returns a "view" of `self` containing the same elements in',
          "    /// reverse order.",
          "    func reversed() -> ReverseCollection<Self>",
          "    ```",
        ].join("\n"),
      )
      const openingFences = markdown.match(/^ *```\S+$/gm) ?? []
      const closingFences = markdown.match(/^ *```$/gm) ?? []
      expect(openingFences.length).toBeGreaterThan(40)
      expect(closingFences).toHaveLength(openingFences.length)
    })

    it("shows code annotations as aligned text, with links as their labels", () => {
      expect(markdown).toContain(
        [
          "    /// Writes the textual representation of each    ← Summary",
          "    /// element of `items` to the standard output.",
          "    ///                                              ← Blank line",
          "    /// The textual representation for each item `x` ← Additional discussion",
        ].join("\n"),
      )
      expect(markdown).toContain(
        [
          "    /// - Parameter separator: text to be printed    ⎫",
          "    ///   between items.                             ⎟",
          "    /// - Parameter terminator: text to be printed   ⎬ Parameters section",
          "    ///   at the end.                                ⎟",
          "    ///                                              ⎭",
        ].join("\n"),
      )
      expect(markdown).toContain("  x.insert(y, at: z)          “x, insert y at z”\n")
      expect(markdown).not.toContain("<span")
      expect(markdown).toContain("⎬ Symbol commands\n")
    })

    it("removes the page's emphasis markers from code", () => {
      expect(markdown).toContain("  associatedtype Iterator : IteratorProtocol\n")
      expect(markdown).toContain(
        "  func addObserver(_ observer: NSObject, forKeyPath path: String)\n",
      )
      expect(markdown).toContain("    /// ...description 1...\n")
      const codeBlocks = markdown.match(/^( *)```swift\n[\s\S]*?^\1```$/gm) ?? []
      expect(codeBlocks.length).toBeGreaterThan(40)
      for (const block of codeBlocks) {
        expect(block).not.toMatch(/\*\*|\*\S/)
      }
    })

    it("decodes escaped characters in code and keeps generic parameters", () => {
      expect(markdown).toContain("    allocate: (_ byteCount: Int) -> UnsafePointer<Void>\n")
      expect(markdown).not.toContain("&lt;")
      expect(markdown).toContain("    public func print<Target: OutputStreamType>(\n")
      expect(markdown).toContain(" mutating func replaceRange(_ r: Range<Index>, with: [E])\n")
    })

    it("uses one level of strong text for a definition term", () => {
      expect(markdown).toContain("\n**Term of Art**\n")
      expect(markdown).not.toContain("****")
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

  it("lists swift.org pages for the external tool in the published skill", () => {
    expect(publicSkill).toContain(
      "| `fetchExternalDocumentation` | `url: string` | Fetch external Swift-DocC page, or swift.org documentation page that is not DocC, by absolute HTTPS URL |",
    )
    expect(publicSkill).toContain(
      "`https://sosumi.ai/external/https://www.swift.org/documentation/api-design-guidelines/`",
    )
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
      docCJson: {
        metadata: { title: "Swift-DocC" },
        abstract: [{ type: "text", text: "Produce rich API reference documentation." }],
      },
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

  describe("robots.txt on swift.org, which redirects to www.swift.org", () => {
    const wwwRobots = (robots: string) => ({
      "https://swift.org/robots.txt": redirect("https://www.swift.org/robots.txt", 302),
      "https://www.swift.org/robots.txt": () => new Response(robots, { status: 200 }),
    })

    it("follows the redirect and renders the page", async () => {
      const fetchMock = mockSwiftOrg({ pages: wwwRobots(ALLOW_ALL_ROBOTS) })

      const markdown = await fetchExternalDocumentationMarkdown(
        "https://swift.org/documentation/api-design-guidelines",
      )

      expect(markdown).toContain(`source: ${PAGE_URL}\n`)
      expect(requestedUrls(fetchMock).slice(0, 2)).toEqual([
        "https://swift.org/robots.txt",
        "https://www.swift.org/robots.txt",
      ])
    })

    it("applies the www.swift.org rules to swift.org", async () => {
      const fetchMock = mockSwiftOrg({
        pages: wwwRobots("User-agent: *\nDisallow: /documentation/\n"),
      })

      await expect(
        fetchExternalDocumentationMarkdown("https://swift.org/documentation/api-design-guidelines"),
      ).rejects.toMatchObject({ name: "ExternalAccessError", status: 403 })
      expect(requestedUrls(fetchMock)).toEqual([
        "https://swift.org/robots.txt",
        "https://www.swift.org/robots.txt",
      ])
    })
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

  it("accepts HTML media types exactly, with parameters and any case", async () => {
    for (const contentType of [
      "text/html-sandboxed",
      "text/htmlx",
      "application/xhtml+xml-foo",
      "text/plain; charset=text/html",
    ]) {
      mockSwiftOrg({ htmlHeaders: { "Content-Type": contentType } })
      await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toThrow(
        `${PAGE_URL} is not an HTML page`,
      )
    }
    for (const contentType of [" TEXT/HTML ; charset=UTF-8", "application/xhtml+xml"]) {
      mockSwiftOrg({ htmlHeaders: { "Content-Type": contentType } })
      await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).resolves.toContain(
        "# API Design Guidelines",
      )
    }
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
  describe("redirects", () => {
    const OLD_PAGE_URL = "https://www.swift.org/documentation/old-page/"

    it("follows a redirect within swift.org one request at a time and renders the final URL", async () => {
      const fetchMock = mockSwiftOrg({
        pages: { [OLD_PAGE_URL]: redirect("/documentation/api-design-guidelines/") },
      })

      const markdown = await fetchExternalDocumentationMarkdown(
        "https://www.swift.org/documentation/old-page",
      )

      expect(requestedUrls(fetchMock)).toEqual([
        "https://www.swift.org/robots.txt",
        "https://www.swift.org/data/documentation/old-page.json",
        OLD_PAGE_URL,
        PAGE_URL,
      ])
      for (const [input, init] of fetchMock.mock.calls.slice(2)) {
        expect(input).toBeTypeOf("string")
        expect(init).toMatchObject({ redirect: "manual" })
      }
      expect(markdown).toContain(`source: ${PAGE_URL}\n`)
      expect(markdown).toContain(`- [Introduction](${PAGE_URL}#introduction)`)
    })

    it("names the redirect destination, without its query, when it returns 404", async () => {
      mockSwiftOrg({
        pages: {
          "https://www.swift.org/documentation/old-page/?ref=link": redirect(
            "https://www.swift.org/documentation/new-page/?ref=moved",
          ),
        },
      })

      await expect(
        fetchExternalDocumentationMarkdown("https://www.swift.org/documentation/old-page?ref=link"),
      ).rejects.toThrow(
        "No Swift-DocC documentation page or swift.org HTML page exists at https://www.swift.org/documentation/old-page (https://www.swift.org/data/documentation/old-page.json returned 404; https://www.swift.org/documentation/new-page/ returned 404).",
      )
    })

    it("does not request a redirect target off swift.org", async () => {
      const fetchMock = mockSwiftOrg({
        pages: { [PAGE_URL]: redirect("https://example.com/elsewhere?id=1", 302) },
      })

      const result = fetchExternalDocumentationMarkdown(PAGE_URL)

      await expect(result).rejects.toBeInstanceOf(ExternalNotFoundError)
      await expect(result).rejects.toThrow(
        `; ${PAGE_URL} redirected to https://example.com/elsewhere, which is not a swift.org page).`,
      )
      expect(requestedUrls(fetchMock).some((url) => url.includes("example.com"))).toBe(false)
    })

    it("does not request an HTTP redirect target", async () => {
      const fetchMock = mockSwiftOrg({
        pages: {
          [OLD_PAGE_URL]: redirect("http://www.swift.org/documentation/api-design-guidelines/"),
        },
      })

      await expect(fetchExternalDocumentationMarkdown(OLD_PAGE_URL)).rejects.toBeInstanceOf(
        ExternalNotFoundError,
      )
      expect(requestedUrls(fetchMock)).not.toContain(
        "http://www.swift.org/documentation/api-design-guidelines/",
      )
      expect(requestedUrls(fetchMock)).not.toContain(PAGE_URL)
    })

    it("does not request a redirect target with credentials, and keeps them out of the error", async () => {
      const fetchMock = mockSwiftOrg({
        pages: {
          [OLD_PAGE_URL]: redirect(
            "https://user:hunter2@www.swift.org/documentation/api-design-guidelines/?token=secret#top",
          ),
        },
      })

      const result = fetchExternalDocumentationMarkdown(OLD_PAGE_URL)

      await expect(result).rejects.toBeInstanceOf(ExternalNotFoundError)
      const error = await result.catch((caught: unknown) => caught)
      for (const value of [String(error), JSON.stringify(error), (error as Error).stack ?? ""]) {
        expect(value).not.toMatch(/user:|hunter2|\?|token|secret/)
      }
      expect(String(error)).toContain(`${OLD_PAGE_URL} redirected to an unsupported URL`)
      expect(requestedUrls(fetchMock).some((url) => url.includes("hunter2"))).toBe(false)
      expect(requestedUrls(fetchMock)).toHaveLength(3)
    })

    it("does not request a redirect target that robots.txt disallows", async () => {
      const fetchMock = mockSwiftOrg({
        robots: "User-agent: *\nDisallow: /documentation/api-design-guidelines/\n",
        pages: { [OLD_PAGE_URL]: redirect("/documentation/api-design-guidelines/") },
      })

      await expect(fetchExternalDocumentationMarkdown(OLD_PAGE_URL)).rejects.toMatchObject({
        name: "ExternalAccessError",
        status: 403,
      })
      expect(requestedUrls(fetchMock)).toContain(OLD_PAGE_URL)
      expect(requestedUrls(fetchMock)).not.toContain(PAGE_URL)
    })

    it("does not request a redirect target that the host policy blocks", async () => {
      const fetchMock = mockSwiftOrg({
        pages: {
          [OLD_PAGE_URL]: redirect("https://swift.org/documentation/api-design-guidelines/"),
        },
      })

      await expect(
        fetchExternalDocumentationMarkdown(OLD_PAGE_URL, {
          EXTERNAL_DOC_HOST_ALLOWLIST: "www.swift.org",
        }),
      ).rejects.toThrow(/not allowlisted/)
      expect(requestedUrls(fetchMock)).not.toContain(
        "https://swift.org/documentation/api-design-guidelines/",
      )
    })

    it("stops with a 502 error after too many redirects", async () => {
      const loopUrl = (index: number) => `https://www.swift.org/documentation/loop-${index}/`
      const pages: Record<string, () => Response> = {}
      for (let index = 0; index <= MAX_EXTERNAL_REDIRECTS + 1; index++) {
        pages[loopUrl(index)] = redirect(loopUrl(index + 1))
      }
      const fetchMock = mockSwiftOrg({ pages })

      const result = fetchExternalDocumentationMarkdown(loopUrl(0))

      await expect(result).rejects.toBeInstanceOf(HTTPException)
      await expect(result).rejects.toMatchObject({ status: 502 })
      const pageRequests = requestedUrls(fetchMock).filter((url) =>
        url.startsWith("https://www.swift.org/documentation/loop-"),
      )
      expect(pageRequests).toHaveLength(MAX_EXTERNAL_REDIRECTS + 1)
    })
  })

  it("logs a not-found error whose fields hold no query string", async () => {
    mockSwiftOrg()
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})

    try {
      const response = await app.request(
        "https://sosumi.ai/external/https://www.swift.org/documentation/missing-page%3Ftoken%3Dsecret",
        { headers: { Accept: "text/markdown" } },
        { ASSETS: env.ASSETS, NODE_ENV: "development" },
      )

      expect(response.status).toBe(404)
      expect(consoleWarn).toHaveBeenCalledTimes(1)
      const [, loggedError] = consoleWarn.mock.calls[0]
      expect(loggedError).toBeInstanceOf(ExternalNotFoundError)
      expect({ ...loggedError }).toEqual({
        status: 404,
        name: "ExternalNotFoundError",
        notFoundLocation: "https://www.swift.org/data/documentation/missing-page.json",
        triedHtmlPage: true,
      })
      for (const value of [
        String(loggedError),
        JSON.stringify(loggedError),
        (loggedError as Error).stack ?? "",
      ]) {
        expect(value).not.toMatch(/\?|token|secret/)
      }
    } finally {
      consoleWarn.mockRestore()
    }
  })

  describe("limits", () => {
    it("rejects a page whose Content-Length is over the limit, with a 502 on the route", async () => {
      mockSwiftOrg({
        htmlHeaders: { "Content-Length": String(MAX_SWIFT_ORG_HTML_BYTES + 1) },
      })

      const result = fetchExternalDocumentationMarkdown(PAGE_URL)
      await expect(result).rejects.toBeInstanceOf(HTTPException)
      await expect(result).rejects.toMatchObject({
        status: 502,
        message: `${PAGE_URL} is larger than the 2 MB limit for swift.org pages.`,
      })

      const response = await app.request(
        `https://sosumi.ai/external/${PAGE_URL}`,
        { headers: { Accept: "application/json" } },
        { ASSETS: env.ASSETS, NODE_ENV: "development" },
      )
      expect(response.status).toBe(502)
    })

    it("stops reading a streamed page once it passes the limit", async () => {
      const chunk = new TextEncoder().encode("<p>".padEnd(64 * 1024, "x"))
      let chunksPulled = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled++
          controller.enqueue(chunk)
        },
      })
      mockSwiftOrg({
        pages: {
          [PAGE_URL]: () =>
            new Response(body, { headers: { "Content-Type": "text/html; charset=UTF-8" } }),
        },
      })

      await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toMatchObject({
        status: 502,
      })
      expect(chunksPulled * chunk.byteLength).toBeLessThan(MAX_SWIFT_ORG_HTML_BYTES * 2)
    })

    it("bounds deeply nested content, code text, and titles", () => {
      // Deeper than the renderer's depth guard, but within the parser's limit.
      const depth = 200
      const nested = (tag: string, inner: string) =>
        `${`<${tag}>`.repeat(depth)}${inner}${`</${tag}>`.repeat(depth)}`

      const result = renderSwiftOrgHtml(
        `<html><body><main><article><header><h1>${nested("span", "Deep title")}</h1></header>${nested("div", "<p>Deep text</p>")}<pre><code>${nested("span", "deep code")}</code></pre><table><tr><td>${nested("div", "deep cell")}</td></tr></table><p>Visible</p></article></main></body></html>`,
        new URL(PAGE_URL),
      )

      expect(result.kind).toBe("page")
      const markdown = result.kind === "page" ? result.markdown : ""
      expect(markdown).toContain(CONTENT_TOO_DEEP)
      expect(markdown).not.toContain("Deep text")
      expect(markdown).not.toContain("deep code")
      expect(markdown).toContain("Visible")
    })

    it("rejects deep nesting before parsing, with a 502 for callers", async () => {
      const depth = MAX_HTML_NESTING * 100
      const html = `<html><body><main><article>${"<span>".repeat(depth)}text</article></main></body></html>`
      expect(exceedsHtmlNesting(html, MAX_HTML_NESTING)).toBe(true)
      expect(renderSwiftOrgHtml(html, new URL(PAGE_URL))).toEqual({ kind: "too-deep" })

      mockSwiftOrg({ html })
      const result = fetchExternalDocumentationMarkdown(PAGE_URL)
      await expect(result).rejects.toBeInstanceOf(HTTPException)
      await expect(result).rejects.toMatchObject({
        status: 502,
        message: `${PAGE_URL} nests HTML elements too deeply to convert.`,
      })
    })

    it("does not count elements with implied end tags as nesting", () => {
      const html = `<main>${"<p>text".repeat(10_000)}${"<li>item".repeat(10_000)}<br><img src="a.png"><hr/></main>`
      expect(exceedsHtmlNesting(html, MAX_HTML_NESTING)).toBe(false)
      expect(exceedsHtmlNesting(apiDesignGuidelinesHtml, 32)).toBe(false)
    })

    it("sizes fences for many backtick runs without spreading them into Math.max", () => {
      const runs = 200_000
      const markdown = renderArticle(
        `<p><code>${"` ".repeat(runs)}</code></p><pre><code>${"```\n".repeat(runs)}</code></pre>`,
      )
      // Each value would overflow the stack if spread into `Math.max`.
      expect(markdown).toContain("`` ` ` ` ")
      expect(markdown).toContain("````\n```\n```\n")
    })

    it("sizes the header to the widest row without padding body rows", () => {
      const wideRow = `<tr>${"<td>w</td>".repeat(499)}<td>last</td></tr>`
      const markdown = renderArticle(
        `<table><tr><th>A</th><th>B</th></tr>${wideRow}<tr><td>a | b</td></tr></table>`,
      )
      const lines = markdown.split("\n").filter((line) => line.startsWith("|"))

      expect(lines[0]).toBe(`| A | B | ${Array(498).fill("").join(" | ")} |`)
      expect(lines[1]).toBe(`| ${Array(500).fill("---").join(" | ")} |`)
      expect(lines[2].endsWith("| w | last |")).toBe(true)
      expect(lines[3]).toBe("| a \\| b |")
    })

    it("sizes an empty header to the widest row of a table without <th> cells", () => {
      const markdown = renderArticle(
        "<table><tr><td>1</td></tr><tr><td>1</td><td>2</td><td>3</td></tr></table>",
      )

      expect(markdown).toContain("|  |  |  |\n| --- | --- | --- |\n| 1 |\n| 1 | 2 | 3 |\n")
    })
  })

  describe("empty articles", () => {
    it("reports not found for an empty main element with a title", async () => {
      mockSwiftOrg({
        html: "<html><head><title>Empty | Swift.org</title></head><body><main><article><header><h1>Empty</h1></header></article></main></body></html>",
      })

      const result = fetchExternalDocumentationMarkdown(PAGE_URL)
      await expect(result).rejects.toBeInstanceOf(ExternalNotFoundError)
      await expect(result).rejects.toThrow(
        `The swift.org page at ${PAGE_URL} has no content to convert (https://www.swift.org/data/documentation/api-design-guidelines.json returned 404; ${PAGE_URL} has an empty article).`,
      )
    })

    it("reports an article with only an empty code block and empty list items as empty", async () => {
      mockSwiftOrg({
        html: "<html><body><main><article><pre><code> \n </code></pre><ul><li> </li><li></li></ul></article></main></body></html>",
      })

      await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toThrow(
        `; ${PAGE_URL} has an empty article).`,
      )
    })

    it("keeps an article whose only content is an image", () => {
      const markdown = renderArticle('<p><img src="/assets/diagram.png" alt="Diagram"></p>')

      expect(markdown).toContain("![Diagram](https://www.swift.org/assets/diagram.png)")
    })

    it("removes only the title heading from the header", () => {
      const markdown = renderArticle(
        "<header><h1>Title</h1><p>An introduction in the header.</p></header>",
      )

      expect(markdown).toContain("\n# Title\n\nAn introduction in the header.\n")
      expect(markdown.match(/Title/g)).toHaveLength(2)
    })

    it("reports not found for a page without a main or article element", async () => {
      mockSwiftOrg({
        html: "<html><body><p>Only body text, outside any article.</p></body></html>",
      })

      await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toThrow(
        `has no content to convert (https://www.swift.org/data/documentation/api-design-guidelines.json returned 404; ${PAGE_URL} has no main or article element).`,
      )
    })

    it("gives swift.org advice on the not-found page", async () => {
      mockSwiftOrg({ html: "<html><body><main></main></body></html>" })

      const response = await app.request(
        "https://sosumi.ai/external/https://www.swift.org/documentation/api-design-guidelines",
        { headers: { Accept: "text/markdown" } },
        { ASSETS: env.ASSETS, NODE_ENV: "development" },
      )
      const body = await response.text()

      expect(response.status).toBe(404)
      expect(body).toContain("**Check the page on swift.org**")
      expect(body).not.toContain("Check that the site uses Swift-DocC")
    })
  })

  describe("robots directives", () => {
    it("denies noimageai in a robots meta tag without rendering the page", () => {
      const result = renderSwiftOrgHtml(
        '<html><head><meta name="robots" content="noimageai"></head><body><main><p>Text</p></main></body></html>',
        new URL(PAGE_URL),
      )

      expect(result).toEqual({ kind: "robots-denied" })
    })

    it("denies noimageai in an X-Robots-Tag header on the HTML page", async () => {
      mockSwiftOrg({ htmlHeaders: { "X-Robots-Tag": "noimageai" } })

      await expect(fetchExternalDocumentationMarkdown(PAGE_URL)).rejects.toMatchObject({
        name: "ExternalAccessError",
        status: 403,
      })
    })
  })

  describe("code that a page script renders as HTML", () => {
    const script = `<script>
var elements = document.querySelectorAll("pre code");
for (i in elements) {
    var element = elements[i];
    if (element.textContent) {
        element.innerHTML = element.textContent
            .replace(/\\*\\*([^\\*]+)\\*\\*/g, "<strong>$1</strong>")
            .replace(/\\*([^\\*]+)\\*/g, "<em>$1</em>");
    }
}
</script>`
    const code = [
      "let area = width * height * depth",
      "let **name** = *value*",
      "&amp;lt;tag&amp;gt; &amp;#x41; &amp;amp;",
    ].join("\n")
    const render = (html: string) => {
      const result = renderSwiftOrgHtml(html, new URL(PAGE_URL))
      if (result.kind !== "page") {
        throw new Error(`Expected a page, got ${result.kind}`)
      }
      return result.markdown
    }

    it("removes markers and decodes characters only when the page has the script", () => {
      const markdown = render(
        `<main><article><pre><code>${code}</code></pre>${script}</article></main>`,
      )
      expect(markdown).toContain(
        "```\nlet area = width * height * depth\nlet name = value\n<tag> A &\n```",
      )
    })

    it("keeps code text literal on pages without the script", () => {
      const markdown = render(`<main><article><pre><code>${code}</code></pre></article></main>`)
      expect(markdown).toContain(
        "```\nlet area = width * height * depth\nlet **name** = *value*\n&lt;tag&gt; &#x41; &amp;\n```",
      )
    })

    it("leaves preformatted text without a code element unchanged", () => {
      const markdown = render(
        `<main><article><pre>let **name** = 1</pre>${script}</article></main>`,
      )
      expect(markdown).toContain("```\nlet **name** = 1\n```")
    })
  })

  it("collapses nested strong and emphasis to one level", () => {
    const result = renderSwiftOrgHtml(
      "<main><article><p><strong>a <b>b</b></strong> <em>c <i>d</i></em> <strong><em>e</em></strong></p><dl><dt><b>f</b></dt></dl></article></main>",
      new URL(PAGE_URL),
    )
    expect(result.kind === "page" && result.markdown).toContain("**a b** *c d* ***e***\n\n**f**\n")
  })

  it("encodes parentheses in link and image URLs", () => {
    const markdown = renderArticle(
      '<p><a href="/documentation/release-notes)">Notes</a> <img src="/assets/figure (1).png" alt="Figure"></p>',
    )

    expect(markdown).toContain("[Notes](https://www.swift.org/documentation/release-notes%29)")
    expect(markdown).toContain("![Figure](https://www.swift.org/assets/figure%20%281%29.png)")
  })

  it("keeps a Markdown example with indented fences inside one code block", () => {
    const markdown = renderArticle(
      '<pre><code class="language-markdown">Some text\n   ```swift\n   let x = 1\n   ```\nMore text\n</code></pre><p>After</p>',
    )

    expect(markdown).toContain(
      "````markdown\nSome text\n   ```swift\n   let x = 1\n   ```\nMore text\n````\n\nAfter",
    )
  })
})
