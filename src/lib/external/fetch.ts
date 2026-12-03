import { HTTPException } from "hono/http-exception"
import { renderFromJSON } from "../reference"
import type { AppleDocJSON } from "../types"
import { webBotAuthHeaders } from "../webbotauth"
import { buildSwiftOrgPageUrl, isSwiftOrgHost, renderSwiftOrgHtml } from "./html"
import {
  assertExternalDocumentationAccess,
  containsRestrictiveRobotsDirective,
  ExternalAccessError,
  ExternalNotFoundError,
  validateExternalDocumentationUrl,
} from "./policy"
import type { ExternalPolicyEnv, RobotsPolicyResult } from "./types"

/** The most redirects that the swift.org HTML fetch follows. */
export const MAX_SWIFT_ORG_REDIRECTS = 5

/** The most bytes of a swift.org HTML page that Sosumi reads. */
export const MAX_SWIFT_ORG_HTML_BYTES = 2 * 1024 * 1024

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const HTML_MEDIA_TYPES = new Set(["text/html", "application/xhtml+xml"])

export function extractExternalDocumentationBasePath(sourceUrl: URL): string {
  const normalizedPath = sourceUrl.pathname.replace(/\/+$/, "")
  const match = normalizedPath.match(/^(.*?)(\/documentation(?:\/.*)?)$/)
  if (!match) {
    throw new ExternalAccessError(
      "External URL must point to a Swift-DocC documentation path.",
      400,
    )
  }

  return match[1]
}

export function buildExternalDocCJsonUrl(sourceUrl: URL): URL {
  const hostBasePath = extractExternalDocumentationBasePath(sourceUrl)
  const documentationPath = sourceUrl.pathname.replace(/\/+$/, "").slice(hostBasePath.length)
  const jsonPath = documentationPath.endsWith(".json")
    ? documentationPath
    : `${documentationPath}.json`
  return new URL(`${hostBasePath}/data${jsonPath}`, sourceUrl.origin)
}

export async function fetchExternalDocCJSON(
  sourceUrl: URL,
  externalPolicyEnv: ExternalPolicyEnv = {},
): Promise<AppleDocJSON> {
  const validatedUrl = validateExternalDocumentationUrl(sourceUrl.toString())
  await assertExternalDocumentationAccess(validatedUrl, externalPolicyEnv)
  const jsonUrl = buildExternalDocCJsonUrl(validatedUrl)
  const response = await fetch(jsonUrl.toString(), {
    headers: {
      "User-Agent": EXTERNAL_DOC_USER_AGENT,
      Accept: "application/json",
      ...(await webBotAuthHeaders("GET", jsonUrl)),
    },
  })

  const xRobotsTag = response.headers.get("x-robots-tag")
  if (containsRestrictiveRobotsDirective(xRobotsTag)) {
    throw new ExternalAccessError(
      "External host denied AI/doc access via X-Robots-Tag response header.",
      403,
    )
  }

  if (!response.ok) {
    if (response.status === 404) {
      // `fetch` follows redirects, so name the URL that returned 404.
      const notFoundUrl = response.redirected && response.url ? new URL(response.url) : jsonUrl
      throw new ExternalNotFoundError(validatedUrl, notFoundUrl)
    }

    throw new Error(`Failed to fetch external DocC JSON: ${response.status} ${response.statusText}`)
  }

  return (await response.json()) as AppleDocJSON
}

/**
 * Fetch an external documentation page as Markdown.
 *
 * Renders the page's Swift-DocC JSON. swift.org also hosts pages that are not
 * DocC, such as the API Design Guidelines; when a swift.org page has no DocC
 * JSON, this converts the page's HTML instead.
 */
export async function fetchExternalDocumentationMarkdown(
  url: string,
  externalPolicyEnv: ExternalPolicyEnv = {},
): Promise<string> {
  const targetUrl = validateExternalDocumentationUrl(url)

  let jsonData: AppleDocJSON
  try {
    jsonData = await fetchExternalDocCJSON(targetUrl, externalPolicyEnv)
  } catch (error) {
    if (error instanceof ExternalNotFoundError && isSwiftOrgHost(targetUrl.hostname)) {
      return fetchSwiftOrgPageMarkdown(targetUrl, error, externalPolicyEnv)
    }
    throw error
  }

  const externalBasePath = extractExternalDocumentationBasePath(targetUrl)
  return renderFromJSON(jsonData, targetUrl.toString(), {
    externalOrigin: `${targetUrl.origin}${externalBasePath}`,
  })
}

/**
 * Fetch a swift.org page that is not DocC and convert its article to
 * Markdown, under the same access policy as DocC JSON.
 *
 * Follows redirects one at a time, and checks each URL against the policy
 * before requesting it. Takes the error for the missing DocC JSON, and
 * throws a not-found error that names both URLs when the HTML page can't be
 * used either.
 */
export async function fetchSwiftOrgPageMarkdown(
  targetUrl: URL,
  docCNotFound: ExternalNotFoundError,
  externalPolicyEnv: ExternalPolicyEnv = {},
): Promise<string> {
  let pageUrl = buildSwiftOrgPageUrl(targetUrl)
  const notFound = (result: string, pageExists = false) =>
    new ExternalNotFoundError(targetUrl, new URL(docCNotFound.notFoundLocation), {
      url: pageUrl,
      result,
      pageExists,
    })

  let response: Response
  for (let redirects = 0; ; redirects++) {
    await assertExternalDocumentationAccess(pageUrl, externalPolicyEnv)
    response = await fetch(pageUrl.toString(), {
      redirect: "manual",
      headers: {
        "User-Agent": EXTERNAL_DOC_USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        ...(await webBotAuthHeaders("GET", pageUrl)),
      },
    })

    if (containsRestrictiveRobotsDirective(response.headers.get("x-robots-tag"))) {
      await response.body?.cancel()
      throw new ExternalAccessError(
        "External host denied AI/doc access via X-Robots-Tag response header.",
        403,
      )
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      break
    }
    await response.body?.cancel()

    const location = response.headers.get("location")
    if (!location) {
      throw notFound(`returned ${response.status} without a Location header`)
    }
    if (redirects >= MAX_SWIFT_ORG_REDIRECTS) {
      throw new HTTPException(502, {
        message: `${withoutQuery(pageUrl)} redirected more than ${MAX_SWIFT_ORG_REDIRECTS} times.`,
      })
    }

    let nextUrl: URL
    try {
      nextUrl = new URL(location, pageUrl)
      nextUrl.hash = ""
      // The same checks as the requested URL, such as no credentials, so
      // that no request or error carries them.
      nextUrl = validateExternalDocumentationUrl(nextUrl.toString())
    } catch {
      throw notFound("redirected to an unsupported URL")
    }
    // Only follow redirects to swift.org, so that the policy checks cover
    // every request.
    if (!isSwiftOrgHost(nextUrl.hostname)) {
      throw notFound(`redirected to ${withoutQuery(nextUrl)}, which is not a swift.org page`)
    }
    pageUrl = nextUrl
  }

  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404 || response.status === 410) {
      throw notFound(`returned ${response.status}`)
    }
    throw new Error(`Failed to fetch external page: ${response.status} ${response.statusText}`)
  }

  const mediaType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
  if (!HTML_MEDIA_TYPES.has(mediaType)) {
    await response.body?.cancel()
    throw notFound("is not an HTML page")
  }

  const html = await readTextWithLimit(response, MAX_SWIFT_ORG_HTML_BYTES, pageUrl)
  const result = renderSwiftOrgHtml(html, pageUrl)
  switch (result.kind) {
    case "robots-denied":
      throw new ExternalAccessError(
        "External host denied AI/doc access via a robots meta tag.",
        403,
      )
    case "too-deep":
      throw new HTTPException(502, {
        message: `${withoutQuery(pageUrl)} nests HTML elements too deeply to convert.`,
      })
    case "no-article":
      throw notFound("has no main or article element", true)
    case "empty-article":
      throw notFound("has an empty article", true)
    case "page":
      return result.markdown
  }
}

/**
 * Read a response body as UTF-8 text, and stop with a 502 error once it is
 * larger than `maxBytes`.
 */
async function readTextWithLimit(response: Response, maxBytes: number, url: URL): Promise<string> {
  const tooLarge = () =>
    new HTTPException(502, {
      message: `${withoutQuery(url)} is larger than the ${maxBytes / (1024 * 1024)} MB limit for swift.org pages.`,
    })

  const declaredLength = Number(response.headers.get("content-length"))
  if (declaredLength > maxBytes) {
    await response.body?.cancel()
    throw tooLarge()
  }
  if (!response.body) {
    return ""
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let bytesRead = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    bytesRead += value.byteLength
    if (bytesRead > maxBytes) {
      await reader.cancel()
      throw tooLarge()
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

function withoutQuery(url: URL): string {
  return `${url.origin}${url.pathname}`
}

export async function fetchRobotsPolicy(
  origin: string,
  userAgent: string,
): Promise<RobotsPolicyResult> {
  const robotsUrl = new URL("/robots.txt", origin)
  const response = await fetch(robotsUrl.toString(), {
    headers: {
      "User-Agent": userAgent,
      Accept: "text/plain, text/*;q=0.9, */*;q=0.1",
      ...(await webBotAuthHeaders("GET", robotsUrl)),
    },
  })

  // Missing or inaccessible robots.txt — caller may try root domain or allow.
  if (response.status === 404 || response.status === 410 || response.status === 403) {
    return { kind: "not-found" }
  }

  // Explicit access denial when robots cannot be read due to auth.
  if (response.status === 401) {
    return { kind: "deny-all" }
  }

  // Fail open for transient server/network issues.
  if (!response.ok) {
    return { kind: "allow-all" }
  }

  const robotsText = await response.text()
  return { kind: "rules", robotsText }
}
export const EXTERNAL_DOC_USER_AGENT = "sosumi-ai/1.0 (+https://sosumi.ai/#bot)"
