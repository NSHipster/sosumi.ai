import { StreamableHTTPTransport } from "@hono/mcp"
import { type Context, Hono } from "hono"
import { accepts } from "hono/accepts"
import { cache } from "hono/cache"
import { cors } from "hono/cors"
import { etag } from "hono/etag"
import { HTTPException } from "hono/http-exception"
import { trimTrailingSlash } from "hono/trailing-slash"
import {
  A2A_MEDIA_TYPE,
  A2A_MESSAGE_PATH,
  A2AError,
  buildAgentCard,
  capabilityError,
  createA2AErrorResponse,
  handleA2AMessage,
  parseA2AListTasksQuery,
  pushNotificationsNotSupported,
  readA2ACapabilityText,
  readA2AJsonBody,
  taskNotFound,
  unsupportedOperation,
  validateA2ARequestHeaders,
} from "./lib/a2a"
import { AI_CATALOG_MEDIA_TYPE, buildAiCatalog } from "./lib/ard"
import { buildDidDocument, DID_DOCUMENT_MEDIA_TYPE } from "./lib/did"
import { logError } from "./lib/errors"
import {
  decodeExternalTargetPath,
  ExternalAccessError,
  ExternalNotFoundError,
  fetchExternalDocumentationMarkdown,
  validateExternalDocumentationUrl,
} from "./lib/external"
import { NotFoundError } from "./lib/fetch"
import {
  fetchHIGPageData,
  fetchHIGTableOfContents,
  renderHIGFromJSON,
  renderHIGTableOfContents,
} from "./lib/hig"
import { EmptyContentError } from "./lib/markdown"
import { createMcpServer } from "./lib/mcp"
import { handleShareImage, OG_IMAGE_PATH } from "./lib/og"
import { fetchDocumentationPage, renderFromJSON } from "./lib/reference"
import { RESPONSE_CACHE_NAME } from "./lib/response-cache"
import { searchAppleDeveloperDocs } from "./lib/search"
import {
  buildServerCard,
  LEGACY_SERVER_CARD_PATH,
  SERVER_CARD_CORS_HEADERS,
  SERVER_CARD_HEADERS,
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_PATH,
} from "./lib/server-card"
import {
  createSkillIndex,
  loadSkill,
  SKILL_NAME,
  skillExists,
  skillHeaders,
  skillIndexHeaders,
} from "./lib/skill"
import { generateAppleDocUrl, isValidAppleDocUrl, normalizeDocumentationPath } from "./lib/url"
import { fetchVideoTranscriptMarkdown, TranscriptNotFoundError } from "./lib/video"
import {
  configureWebBotAuth,
  DIRECTORY_PATH as WEB_BOT_AUTH_DIRECTORY_PATH,
  webBotAuthDirectory,
} from "./lib/webbotauth"
import { buildWebMcpManifest } from "./lib/webmcp"

interface Env {
  ASSETS: Fetcher
  NODE_ENV: string
  EXTERNAL_DOC_HOST_ALLOWLIST?: string
  EXTERNAL_DOC_HOST_BLOCKLIST?: string
  WEB_BOT_AUTH_KEY?: string
  SIGNATURE_AGENT?: string
  MCP_REGISTRY_PUBLIC_KEY?: string
}

const app = new Hono<{ Bindings: Env }>()

function requestedA2AVersion(request: Request): string | null {
  return request.headers.get("A2A-Version") ?? new URL(request.url).searchParams.get("A2A-Version")
}

function fixedA2AError(request: Request, error: A2AError): Response {
  try {
    validateA2ARequestHeaders(
      request.method === "POST" ? request.headers.get("Content-Type") : null,
      requestedA2AVersion(request),
    )
    return createA2AErrorResponse(error)
  } catch (headerError) {
    return createA2AErrorResponse(headerError)
  }
}

function taskIdFromPath(path: string): string {
  const taskPath = path.slice("/tasks/".length)
  const encodedTaskId = taskPath.split(/[:/]/, 1)[0] ?? ""
  try {
    return decodeURIComponent(encodedTaskId) || "unknown"
  } catch {
    return encodedTaskId || "unknown"
  }
}

function isMarkdownContentRoute(path: string): boolean {
  return (
    path.startsWith("/documentation/") ||
    path.startsWith("/external/") ||
    path === "/design/human-interface-guidelines" ||
    path.startsWith("/design/human-interface-guidelines/") ||
    path.startsWith("/videos/play/")
  )
}

// Routes whose successful responses are stored in the edge cache.
// `/external/*` is not cached, so that an external host's opt-out
// (`robots.txt` or `X-Robots-Tag`) and the operator's host lists apply to every request.
// Returns the request's execution context, or `undefined` when there is none.
// Workers always supply one; a direct `app.request` call, as in tests, may not.
// Hono's `c.executionCtx` getter throws in that case.
function executionContextOf(c: Context): ExecutionContext | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined
  }
}

function isCachedRoute(path: string): boolean {
  return isMarkdownContentRoute(path) && !path.startsWith("/external/")
}

app.use("*", async (c, next) => {
  // Prime Web Bot Auth signing before any route or outbound fetch runs.
  configureWebBotAuth(c.env)

  await next()

  // Security headers
  c.header("X-Content-Type-Options", "nosniff")
  c.header("X-Frame-Options", "DENY")
  c.header("X-XSS-Protection", "1; mode=block")
  c.header("Referrer-Policy", "strict-origin-when-cross-origin")
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
  c.header("Content-Usage", "train-ai=n, search=y")

  // Performance headers
  c.header("Vary", "Accept")

  // Development-specific headers
  if (c.env.NODE_ENV === "development") {
    c.header("Cache-Control", "no-store")
  }

  const links = ['</llms.txt>; rel="describedby"']

  if (c.req.path === "/") {
    links.unshift(
      '</.well-known/api-catalog>; rel="api-catalog"',
      `</.well-known/ard.json>; rel="ard"; type="${AI_CATALOG_MEDIA_TYPE}"`,
      `</.well-known/ai-catalog.json>; rel="ai-catalog"; type="${AI_CATALOG_MEDIA_TYPE}"`,
      '</.well-known/agent-card.json>; rel="service-desc"; type="application/json"',
      `<${SERVER_CARD_PATH}>; rel="service-desc"; type="${SERVER_CARD_MEDIA_TYPE}"`,
      '</SKILL.md>; rel="service-doc"',
      '</llms.txt>; rel="alternate"; type="text/markdown"',
    )
  }

  if (isMarkdownContentRoute(c.req.path)) {
    links.push(`<${c.req.path}>; rel="alternate"; type="text/markdown"`)
  }

  const existingLink = c.res.headers.get("Link")
  if (existingLink) {
    links.unshift(existingLink)
  }

  c.header("Link", links.join(", "))
})

app.use("*", cors())

app.use(trimTrailingSlash())

// Store rendered Apple pages in Cloudflare's edge cache.
// Worker responses reach that cache only through the Cache API,
// so without this the routes' `s-maxage` has no effect at the edge.
// The Cache API takes each entry's lifetime from the route's own `Cache-Control`.
// Hono caches only `GET` responses with status 200
// and skips `private`, `no-store`, and `no-cache` responses,
// so errors are never cached.
// The cache name includes `RESPONSE_CACHE_VERSION`,
// so a version bump replaces entries from earlier deploys.
// The cache key includes the `Accept` header,
// because these routes return Markdown or JSON depending on it.
const responseCache = cache({
  cacheName: RESPONSE_CACHE_NAME,
  vary: ["Accept"],
})

app.use("*", async (c, next) => {
  if (c.env.NODE_ENV === "development" || !isCachedRoute(c.req.path)) {
    return next()
  }
  return responseCache(c, next)
})

app.get("/", async (c) => {
  const accepted = accepts(c, {
    header: "Accept",
    supports: ["text/markdown", "text/html"],
    default: "text/html",
  })

  if (accepted === "text/markdown") {
    const llmsUrl = new URL("/llms.txt", c.req.url)
    const llmsResponse = await c.env.ASSETS.fetch(new Request(llmsUrl.toString()))

    if (!llmsResponse.ok) {
      throw new HTTPException(500, {
        message: "Failed to load llms.txt",
      })
    }

    const markdown = await llmsResponse.text()
    return c.text(markdown, 200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=300, s-maxage=600",
    })
  }

  return c.env.ASSETS.fetch(c.req.raw)
})

app.all("/.well-known/agent-skills/index.json", async (c) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    return c.text("Method Not Allowed", 405, { Allow: "GET, HEAD" })
  }

  if (c.req.method === "HEAD") {
    if (!(await skillExists(c.env.ASSETS, c.req.url))) {
      throw new HTTPException(500, { message: "Failed to load SKILL.md" })
    }
    return new Response(null, {
      status: 200,
      headers: skillIndexHeaders,
    })
  }

  const skill = await loadSkill(c.env.ASSETS, c.req.url)
  const index = await createSkillIndex(skill)

  return c.json(index, 200, skillIndexHeaders)
})

app.all(`/.well-known/agent-skills/${SKILL_NAME}/SKILL.md`, async (c) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    return c.text("Method Not Allowed", 405, { Allow: "GET, HEAD" })
  }

  if (c.req.method === "HEAD") {
    if (!(await skillExists(c.env.ASSETS, c.req.url))) {
      throw new HTTPException(500, { message: "Failed to load SKILL.md" })
    }
    return new Response(null, {
      status: 200,
      headers: skillHeaders,
    })
  }

  const skill = await loadSkill(c.env.ASSETS, c.req.url)

  return new Response(skill.bytes, {
    status: 200,
    headers: skillHeaders,
  })
})

app.get(WEB_BOT_AUTH_DIRECTORY_PATH, async (c) => {
  const directory = await webBotAuthDirectory(c.req.url)
  if (!directory) {
    throw new HTTPException(404, { message: "Web Bot Auth key directory is not configured." })
  }

  return c.json(directory.body, 200, {
    "Access-Control-Allow-Origin": "*",
    ...directory.headers,
  })
})

const discoveryHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "public, max-age=300, s-maxage=600",
} as const

const SECURITY_TXT_EXPIRY_MS = 364 * 24 * 60 * 60 * 1000 // 364 days

app.get("/.well-known/security.txt", (c) => {
  const expires = new Date(Date.now() + SECURITY_TXT_EXPIRY_MS).toISOString()
  const origin = new URL(c.req.url).origin

  return c.text(
    [
      "Contact: mailto:info@sosumi.ai",
      `Expires: ${expires}`,
      `Canonical: ${origin}/.well-known/security.txt`,
      "Preferred-Languages: en",
      "",
    ].join("\n"),
    200,
    {
      ...discoveryHeaders,
      "Content-Type": "text/plain; charset=utf-8",
    },
  )
})

// Proves control of the sosumi.ai namespace to the MCP Registry
// (`mcp-publisher login http`). The registry doesn't follow redirects.
app.get("/.well-known/mcp-registry-auth", (c) => {
  const publicKey = c.env.MCP_REGISTRY_PUBLIC_KEY?.trim()
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  }

  if (!publicKey) {
    return c.text("Not Found", 404, headers)
  }

  return c.text(`v=MCPv1; k=ed25519; p=${publicKey}`, 200, headers)
})

app.on("GET", ["/.well-known/ard.json", "/.well-known/ai-catalog.json"], (c) => {
  const origin = new URL(c.req.url).origin

  return c.json(buildAiCatalog(origin), 200, {
    ...discoveryHeaders,
    "Content-Type": `${AI_CATALOG_MEDIA_TYPE}; charset=utf-8`,
  })
})

app.get("/.well-known/did.json", async (c) => {
  const document = await buildDidDocument()
  if (!document) {
    return c.json({ error: "DID signing key is unavailable." }, 404, {
      "Cache-Control": "no-store",
    })
  }

  return c.json(document, 200, {
    ...discoveryHeaders,
    "Content-Type": `${DID_DOCUMENT_MEDIA_TYPE}; charset=utf-8`,
  })
})

app.get("/.well-known/api-catalog", (c) => {
  const origin = new URL(c.req.url).origin

  return c.json(
    {
      linkset: [
        {
          anchor: `${origin}/mcp`,
          "service-desc": [
            {
              href: `${origin}${SERVER_CARD_PATH}`,
              type: SERVER_CARD_MEDIA_TYPE,
            },
          ],
          "service-doc": [{ href: `${origin}/SKILL.md`, type: "text/markdown" }],
          status: [{ href: `${origin}/` }],
        },
        {
          anchor: `${origin}/documentation`,
          "service-doc": [{ href: `${origin}/SKILL.md`, type: "text/markdown" }],
        },
      ],
    },
    200,
    {
      ...discoveryHeaders,
      "Content-Type": "application/linkset+json; charset=utf-8",
    },
  )
})

// MCP Server Card (SEP-2127) at the location that the extension reserves,
// `<streamable-http-url>/server-card`.
// The pre-SEP path serves the same card for clients that already use it.
// `etag()` adds an `ETag` and answers a matching `If-None-Match` with 304.
// Its 304 response keeps only caching headers,
// so the first middleware adds the CORS headers after it runs.
app.on(
  "GET",
  [SERVER_CARD_PATH, LEGACY_SERVER_CARD_PATH],
  async (c, next) => {
    await next()
    for (const [name, value] of Object.entries(SERVER_CARD_CORS_HEADERS)) {
      c.res.headers.set(name, value)
    }
  },
  etag(),
  (c) => c.json(buildServerCard(new URL(c.req.url).origin), 200, SERVER_CARD_HEADERS),
)

app.get("/.well-known/agent-card.json", (c) => {
  const origin = new URL(c.req.url).origin

  return c.json(buildAgentCard(origin), 200, {
    ...discoveryHeaders,
    "Content-Type": "application/json; charset=utf-8",
  })
})

app.post(A2A_MESSAGE_PATH, async (c) => {
  try {
    validateA2ARequestHeaders(c.req.header("Content-Type") ?? null, requestedA2AVersion(c.req.raw))

    const input = await readA2AJsonBody(c.req.raw)

    const response = await handleA2AMessage(input, async (endpoint, outputMode) => {
      const capabilityResponse = await app.request(
        new URL(endpoint, c.req.url).toString(),
        { headers: { Accept: outputMode } },
        c.env,
        // The response cache stores a page with `waitUntil`, which needs the execution context.
        executionContextOf(c),
      )
      const text = await readA2ACapabilityText(capabilityResponse)
      if (!capabilityResponse.ok) {
        throw capabilityError(
          capabilityResponse.status,
          text || `Sosumi capability request failed with status ${capabilityResponse.status}.`,
        )
      }
      return text
    })

    return c.json(response, 200, {
      "Content-Type": A2A_MEDIA_TYPE,
      "Cache-Control": "no-store",
    })
  } catch (error) {
    if (!(error instanceof A2AError)) {
      console.error("A2A message execution failed", error)
    }
    return createA2AErrorResponse(error)
  }
})

app.post("/message:stream", (c) =>
  fixedA2AError(c.req.raw, unsupportedOperation("Streaming messages")),
)

app.get("/tasks", (c) => {
  try {
    validateA2ARequestHeaders(null, requestedA2AVersion(c.req.raw))
    const pageSize = parseA2AListTasksQuery(new URL(c.req.url).searchParams)
    return c.json({ tasks: [], nextPageToken: "", pageSize, totalSize: 0 }, 200, {
      "Content-Type": A2A_MEDIA_TYPE,
      "Cache-Control": "no-store",
    })
  } catch (error) {
    return createA2AErrorResponse(error)
  }
})

app.all("/tasks", (c) => fixedA2AError(c.req.raw, unsupportedOperation("This task operation")))

app.all("/tasks/*", (c) => {
  if (c.req.path.includes("/pushNotificationConfigs")) {
    return fixedA2AError(c.req.raw, pushNotificationsNotSupported())
  }
  if (c.req.path.endsWith(":subscribe")) {
    return fixedA2AError(c.req.raw, unsupportedOperation("Task subscriptions"))
  }
  return fixedA2AError(c.req.raw, taskNotFound(taskIdFromPath(c.req.path)))
})

app.get("/extendedAgentCard", (c) =>
  fixedA2AError(c.req.raw, unsupportedOperation("Extended Agent Cards")),
)

app.get("/webmcp/manifest.json", (c) =>
  c.json(buildWebMcpManifest(), 200, {
    ...discoveryHeaders,
    "Content-Type": "application/json; charset=utf-8",
  }),
)

app.get("/bot", (c) => c.redirect("/#bot", 302))

// The homepage share image, which `og:image` in `public/index.html` points to.
app.get(OG_IMAGE_PATH, handleShareImage)

app.all("/mcp", async (c) => {
  // Each request gets a new stateless server and transport,
  // so there is no standalone SSE stream for `GET` and no session for `DELETE`.
  // The Streamable HTTP specification lets such a server answer both with 405.
  if (c.req.method !== "POST") {
    return c.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      },
      405,
      { Allow: "POST" },
    )
  }

  const mcpServer = createMcpServer({
    EXTERNAL_DOC_HOST_ALLOWLIST: c.env.EXTERNAL_DOC_HOST_ALLOWLIST,
    EXTERNAL_DOC_HOST_BLOCKLIST: c.env.EXTERNAL_DOC_HOST_BLOCKLIST,
  })
  const transport = new StreamableHTTPTransport()
  await mcpServer.connect(transport)
  return transport.handleRequest(c)
})

app.get("/search", async (c) => {
  const query = c.req.query("q")?.trim() ?? ""
  if (!query) {
    throw new HTTPException(400, {
      message: "Missing search query. Provide ?q=...",
    })
  }

  const searchResponse = await searchAppleDeveloperDocs(query)
  if (c.req.header("Accept")?.includes("application/json")) {
    return c.json(searchResponse, 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=300, s-maxage=600",
    })
  }

  if (searchResponse.results.length === 0) {
    return c.text(`No results found for "${query}"`, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300, s-maxage=600",
    })
  }

  const summary =
    `Found ${searchResponse.results.length} result(s) for "${query}":\n\n` +
    searchResponse.results
      .map(
        (result, index) =>
          `${index + 1}. ${result.title}\n   ${result.url}\n   ${result.description || "No description"}`,
      )
      .join("\n\n")

  return c.text(summary, 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=600",
  })
})

app.get("/documentation/*", async (c) => {
  const path = c.req.path

  // Normalize path and generate Apple Developer URL
  const normalizedPath = normalizeDocumentationPath(path.replace("/documentation/", ""))
  const appleUrl = generateAppleDocUrl(normalizedPath)

  // Validate the URL is a proper Apple documentation URL
  if (!isValidAppleDocUrl(appleUrl)) {
    const errorResponse = new Response(
      `# Invalid Apple Documentation URL

The URL \`${appleUrl}\` is not a valid Apple Developer documentation page.

## Supported URL Patterns

This service only works with Apple Developer documentation URLs:

- \`https://developer.apple.com/documentation/*\`

## Examples

- [Swift Documentation](https://sosumi.ai/documentation/swift)
- [SwiftUI Documentation](https://sosumi.ai/documentation/swiftui)
- [UIKit Documentation](https://sosumi.ai/documentation/uikit)

---
*[sosumi.ai](https://sosumi.ai) - Making Apple docs AI-readable*`,
      {
        status: 400,
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      },
    )
    throw new HTTPException(400, { res: errorResponse })
  }

  const page = await fetchDocumentationPage(normalizedPath)
  const pageUrl = generateAppleDocUrl(page.path)
  const markdown = await renderFromJSON(page.data, pageUrl)

  // Validate that we got meaningful content
  if (!markdown || markdown.trim().length < 100) {
    throw new HTTPException(502, {
      message:
        "The Apple documentation page loaded but contained insufficient content. This may be a temporary issue with the page.",
    })
  }

  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Location": pageUrl,
    "Cache-Control": "public, max-age=3600, s-maxage=86400",
    ETag: `"${Buffer.from(markdown).toString("base64").slice(0, 16)}"`,
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  }

  if (c.req.header("Accept")?.includes("application/json")) {
    return c.json(
      {
        url: pageUrl,
        content: markdown,
      },
      200,
      { ...headers, "Content-Type": "application/json; charset=utf-8" },
    )
  }

  return c.text(markdown, 200, {
    ...headers,
    "Content-Type": "text/markdown; charset=utf-8",
  })
})

app.get("/external/*", async (c) => {
  const path = c.req.path
  const rawTarget = decodeExternalTargetPath(path)
  const targetUrl = validateExternalDocumentationUrl(rawTarget)

  const markdown = await fetchExternalDocumentationMarkdown(targetUrl.toString(), c.env)

  if (!markdown || markdown.trim().length < 100) {
    throw new HTTPException(502, {
      message:
        "The external documentation page loaded but contained insufficient content. This may be a temporary issue with the page.",
    })
  }

  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Location": targetUrl.toString(),
    "Cache-Control": "public, max-age=3600, s-maxage=86400",
    ETag: `"${Buffer.from(markdown).toString("base64").slice(0, 16)}"`,
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  }

  if (c.req.header("Accept")?.includes("application/json")) {
    return c.json(
      {
        url: targetUrl.toString(),
        content: markdown,
      },
      200,
      { ...headers, "Content-Type": "application/json; charset=utf-8" },
    )
  }

  return c.text(markdown, 200, {
    ...headers,
    "Content-Type": "text/markdown; charset=utf-8",
  })
})

app.get("/design/human-interface-guidelines", async (c) => {
  // Handle the table of contents for HIG
  const tocData = await fetchHIGTableOfContents()
  const markdown = await renderHIGTableOfContents(tocData)

  // Validate that we got meaningful content
  if (!markdown || markdown.trim().length < 100) {
    throw new HTTPException(502, {
      message:
        "The HIG table of contents loaded but contained insufficient content. This may be a temporary issue.",
    })
  }

  const sourceUrl = "https://developer.apple.com/design/human-interface-guidelines/"
  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Location": sourceUrl,
    "Cache-Control": "public, max-age=3600, s-maxage=86400",
    ETag: `"${Buffer.from(markdown).toString("base64").slice(0, 16)}"`,
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  }

  if (c.req.header("Accept")?.includes("application/json")) {
    return c.json(
      {
        url: sourceUrl,
        content: markdown,
      },
      200,
      { ...headers, "Content-Type": "application/json; charset=utf-8" },
    )
  }

  return c.text(markdown, 200, headers)
})

app.get("/design/human-interface-guidelines/:path{.+}", async (c) => {
  const higPath = c.req.param("path")
  if (!higPath) {
    // This should be caught by the route above, but just in case
    throw new HTTPException(400, {
      message: "Invalid HIG path",
    })
  }

  const jsonData = await fetchHIGPageData(higPath)
  const sourceUrl = `https://developer.apple.com/design/human-interface-guidelines/${higPath}`
  const markdown = await renderHIGFromJSON(jsonData, sourceUrl)

  // Validate that we got meaningful content
  if (!markdown || markdown.trim().length < 100) {
    throw new HTTPException(502, {
      message:
        "The HIG page loaded but contained insufficient content. This may be a temporary issue with the page.",
    })
  }

  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Location": sourceUrl,
    "Cache-Control": "public, max-age=3600, s-maxage=86400",
    ETag: `"${Buffer.from(markdown).toString("base64").slice(0, 16)}"`,
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  }

  if (c.req.header("Accept")?.includes("application/json")) {
    return c.json(
      {
        url: sourceUrl,
        content: markdown,
      },
      200,
      { ...headers, "Content-Type": "application/json; charset=utf-8" },
    )
  }

  return c.text(markdown, 200, headers)
})

app.get("/videos/play/:collection/:id", async (c) => {
  const collection = c.req.param("collection")
  const id = c.req.param("id")

  if (!/^[a-z0-9-]+$/i.test(collection) || !/^\d+$/.test(id)) {
    throw new HTTPException(400, {
      message:
        "Invalid video path. Supported format: /videos/play/COLLECTION/VIDEO_ID (for example, /videos/play/wwdc2021/10133).",
    })
  }

  const sourceUrl = `https://developer.apple.com/videos/play/${collection}/${id}/`

  let markdown: string
  try {
    markdown = await fetchVideoTranscriptMarkdown(sourceUrl, collection, id)
  } catch (error) {
    if (error instanceof TranscriptNotFoundError) {
      throw new HTTPException(404, {
        message: "Transcript not found. Some Apple Developer videos may not include a transcript.",
      })
    }
    throw error
  }

  if (!markdown || markdown.trim().length < 100) {
    throw new HTTPException(502, {
      message:
        "The video transcript loaded but contained insufficient content. This may be a temporary issue with the page.",
    })
  }

  const headers = {
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Location": sourceUrl,
    "Cache-Control": "public, max-age=3600, s-maxage=86400",
    ETag: `"${Buffer.from(markdown).toString("base64").slice(0, 16)}"`,
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  }

  if (c.req.header("Accept")?.includes("application/json")) {
    return c.json(
      {
        url: sourceUrl,
        content: markdown,
      },
      200,
      { ...headers, "Content-Type": "application/json; charset=utf-8" },
    )
  }

  return c.text(markdown, 200, headers)
})

// Catch-all route for any other requests - returns 404
app.all("*", (c) => {
  return c.text(
    `# Not Found

The requested resource was not found on this server.

This service only works with Apple Developer documentation URLs:
- \`https://sosumi.ai/documentation/*\`

---
*[sosumi.ai](https://sosumi.ai) - Making Apple docs AI-readable*`,
    404,
    { "Content-Type": "text/markdown; charset=utf-8" },
  )
})

function renderCandidates(candidates: NotFoundError["candidates"]): string {
  if (candidates.length === 0) {
    return ""
  }

  const list = candidates
    .map((candidate) => `- [${candidate.title}](/documentation/${candidate.path})`)
    .join("\n")
  return `\n## Did you mean:\n\n${list}\n`
}

app.onError((err, c) => {
  logError(err)

  if (err instanceof HTTPException) {
    // Get the custom response
    return err.getResponse()
  }

  if (err instanceof EmptyContentError) {
    return new HTTPException(err.status, { message: err.message }).getResponse()
  }

  if (err instanceof NotFoundError) {
    const accept = c.req.header("Accept")
    if (accept?.includes("application/json")) {
      return c.json(
        {
          error: "Documentation not found",
          message: "The requested Apple Developer documentation page does not exist.",
          ...(err.candidates.length > 0 && {
            candidates: err.candidates.map((candidate) => ({
              title: candidate.title,
              path: `/documentation/${candidate.path}`,
            })),
          }),
        },
        404,
      )
    }

    return c.text(
      `# Not Found

The requested Apple Developer documentation page does not exist.
${renderCandidates(err.candidates)}
## What you can try:

1. **Check the URL** - Make sure the path is correct
2. **Browse from a parent page** - Try starting from a higher-level documentation page
3. **Search Apple Developer Documentation** - Use Apple's official search

## Examples of valid URLs:

- [Swift Documentation](https://sosumi.ai/documentation/swift)
- [SwiftUI Documentation](https://sosumi.ai/documentation/swiftui)
- [UIKit Documentation](https://sosumi.ai/documentation/uikit)

---
*[sosumi.ai](https://sosumi.ai) - Making Apple docs AI-readable*`,
      404,
      { "Content-Type": "text/markdown; charset=utf-8" },
    )
  }

  if (err instanceof ExternalNotFoundError) {
    const accept = c.req.header("Accept")
    if (accept?.includes("application/json")) {
      return c.json({ error: "External documentation not found", message: err.message }, 404)
    }

    const sourceAdvice = err.triedHtmlPage
      ? "2. **Check the page on swift.org** - Sosumi reads the DocC data under `/data/documentation/`, then the article in the page's HTML, which must exist and have content"
      : "2. **Check that the site uses Swift-DocC** - Sosumi reads the DocC data that the site publishes under `/data/documentation/`"

    return c.text(
      `# External Documentation Not Found

${err.message}

## What you can try:

1. **Check the URL** - Make sure the path is correct
${sourceAdvice}

---
*[sosumi.ai](https://sosumi.ai) - Making docs AI-readable*`,
      404,
      { "Content-Type": "text/markdown; charset=utf-8" },
    )
  }

  if (err instanceof ExternalAccessError && err.status === 400) {
    const accept = c.req.header("Accept")
    if (accept?.includes("application/json")) {
      return c.json({ error: "Invalid external documentation URL", message: err.message }, 400)
    }

    return c.text(
      `# Invalid External Documentation URL

${err.message}

---
*[sosumi.ai](https://sosumi.ai) - Making docs AI-readable*`,
      400,
      { "Content-Type": "text/markdown; charset=utf-8" },
    )
  }

  if (err instanceof ExternalAccessError) {
    const accept = c.req.header("Accept")
    if (accept?.includes("application/json")) {
      return c.json(
        {
          error: "External documentation access denied",
          message: err.message,
        },
        { status: err.status as 403 },
      )
    }

    return c.text(
      `# External Documentation Access Denied

${err.message}

## Opt-out controls supported

- \`robots.txt\` disallow for \`sosumi-ai\` (or \`*\`)
- \`X-Robots-Tag\` response directives such as \`noai\`, \`noimageai\`, \`noindex\`
- Local operator host controls: \`EXTERNAL_DOC_HOST_ALLOWLIST\`, \`EXTERNAL_DOC_HOST_BLOCKLIST\`

---
*[sosumi.ai](https://sosumi.ai) - Making docs AI-readable*`,
      err.status as 403,
      { "Content-Type": "text/markdown; charset=utf-8" },
    )
  }

  // Handle unexpected errors
  const accept = c.req.header("Accept")
  if (accept?.includes("application/json")) {
    return c.json(
      {
        error: "Service temporarily unavailable",
        message:
          "We encountered an unexpected issue while processing your request. Please try again in a few moments.",
      },
      500,
    )
  }

  return c.text(
    `# Service Temporarily Unavailable

We encountered an unexpected issue while processing your request.

## What you can try:

1. **Wait a moment and try again** - This is often a temporary issue
2. **Check the URL** - Make sure you're using a valid Apple Developer documentation URL
3. **Try a different page** - Some pages may have temporary issues

## Examples of valid URLs:

- [Swift Documentation](https://sosumi.ai/documentation/swift)
- [SwiftUI Documentation](https://sosumi.ai/documentation/swiftui)
- [UIKit Documentation](https://sosumi.ai/documentation/uikit)

If this issue persists, please report it to <info@sosumi.ai>.

---
*[sosumi.ai](https://sosumi.ai) - Making Apple docs AI-readable*`,
    500,
    { "Content-Type": "text/markdown; charset=utf-8" },
  )
})

export default app
