import { HTTPException } from "hono/http-exception"
import { renderFromJSON } from "../reference"
import type { AppleDocJSON } from "../types"
import { webBotAuthHeaders } from "../webbotauth"
import { buildSwiftOrgPageUrl, isSwiftOrgHost, renderSwiftOrgHtml } from "./html"
import {
  assertExternalDocumentationAccess,
  assertHostPolicy,
  containsRestrictiveRobotsDirective,
  ExternalAccessError,
  ExternalNotFoundError,
  validateExternalDocumentationUrl,
} from "./policy"
import type { ExternalPolicyEnv, RobotsPolicyResult } from "./types"

/**
 * The most redirects that Sosumi follows for one external request:
 * DocC JSON, a swift.org HTML page, or robots.txt.
 */
export const MAX_EXTERNAL_REDIRECTS = 5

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
  // Assign the path to a URL with the validated origin. A path that starts
  // with `//` would otherwise be read as an authority, which changes the host.
  const jsonUrl = new URL(sourceUrl.origin)
  jsonUrl.pathname = `${hostBasePath}/data${jsonPath}`
  return jsonUrl
}

interface CheckedFetchOptions {
  accept: string
  externalPolicyEnv: ExternalPolicyEnv
  /**
   * Returns why Sosumi must not follow a redirect to `url`, or `undefined`
   * to follow it. Sosumi checks the URL, the host policy, and robots.txt
   * for every redirect target in any case.
   */
  refuseRedirect?: (url: URL) => string | undefined
  /** Makes the error for a redirect that Sosumi does not follow. */
  redirectError: (reason: string, url: URL) => Error
}

/**
 * Fetch an external URL and follow redirects one at a time.
 *
 * Before each request, checks the URL against the host policy and
 * robots.txt. Before each redirect, checks that the target is an HTTPS URL
 * without credentials, and stops after `MAX_EXTERNAL_REDIRECTS` redirects.
 * Throws an access error for a restrictive `X-Robots-Tag` on any response.
 *
 * Returns the final response, which is not a redirect, and its URL.
 */
async function fetchWithCheckedRedirects(
  startUrl: URL,
  options: CheckedFetchOptions,
): Promise<{ response: Response; url: URL }> {
  let url = startUrl
  for (let redirects = 0; ; redirects++) {
    await assertExternalDocumentationAccess(url, options.externalPolicyEnv)
    const response = await fetch(url.toString(), {
      redirect: "manual",
      headers: {
        "User-Agent": EXTERNAL_DOC_USER_AGENT,
        Accept: options.accept,
        ...(await webBotAuthHeaders("GET", url)),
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
      return { response, url }
    }
    await response.body?.cancel()

    const location = response.headers.get("location")
    if (!location) {
      throw options.redirectError(`returned ${response.status} without a Location header`, url)
    }
    if (redirects >= MAX_EXTERNAL_REDIRECTS) {
      throw new HTTPException(502, {
        message: `${withoutQuery(url)} redirected more than ${MAX_EXTERNAL_REDIRECTS} times.`,
      })
    }

    let nextUrl: URL
    try {
      nextUrl = new URL(location, url)
      nextUrl.hash = ""
      // The same checks as the requested URL, such as no credentials, so
      // that no request or error carries them.
      nextUrl = validateExternalDocumentationUrl(nextUrl.toString())
    } catch {
      throw options.redirectError("redirected to an unsupported URL", url)
    }
    const refusal = options.refuseRedirect?.(nextUrl)
    if (refusal) {
      throw options.redirectError(refusal, url)
    }
    url = nextUrl
  }
}

export async function fetchExternalDocCJSON(
  sourceUrl: URL,
  externalPolicyEnv: ExternalPolicyEnv = {},
): Promise<AppleDocJSON> {
  const validatedUrl = validateExternalDocumentationUrl(sourceUrl.toString())
  const jsonUrl = buildExternalDocCJsonUrl(validatedUrl)
  // robots.txt rules name page paths, such as `/documentation/`, so check the
  // requested page as well as the JSON URL and each redirect target, which
  // the loop checks before requesting each one.
  await assertExternalDocumentationAccess(validatedUrl, externalPolicyEnv)
  const { response, url: responseUrl } = await fetchWithCheckedRedirects(jsonUrl, {
    accept: "application/json",
    externalPolicyEnv,
    redirectError: (reason, url) =>
      new HTTPException(502, { message: `${withoutQuery(url)} ${reason}.` }),
  })

  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404) {
      throw new ExternalNotFoundError(validatedUrl, responseUrl)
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
  const notFound = (pageUrl: URL, result: string, pageExists = false) =>
    new ExternalNotFoundError(targetUrl, new URL(docCNotFound.notFoundLocation), {
      url: pageUrl,
      result,
      pageExists,
    })

  const { response, url: pageUrl } = await fetchWithCheckedRedirects(
    buildSwiftOrgPageUrl(targetUrl),
    {
      accept: "text/html,application/xhtml+xml",
      externalPolicyEnv,
      // Only follow redirects to swift.org, so that the HTML fallback
      // converts only swift.org pages.
      refuseRedirect: (url) =>
        isSwiftOrgHost(url.hostname)
          ? undefined
          : `redirected to ${withoutQuery(url)}, which is not a swift.org page`,
      redirectError: (reason, url) => notFound(url, reason),
    },
  )

  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404 || response.status === 410) {
      throw notFound(pageUrl, `returned ${response.status}`)
    }
    throw new Error(`Failed to fetch external page: ${response.status} ${response.statusText}`)
  }

  const mediaType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
  if (!HTML_MEDIA_TYPES.has(mediaType)) {
    await response.body?.cancel()
    throw notFound(pageUrl, "is not an HTML page")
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
      throw notFound(pageUrl, "has no main or article element", true)
    case "empty-article":
      throw notFound(pageUrl, "has an empty article", true)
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

/**
 * Fetch and classify an origin's robots.txt.
 *
 * Follows up to `MAX_EXTERNAL_REDIRECTS` redirects one at a time, to any host
 * over HTTPS that the host policy allows, as RFC 9309 section 2.3.1.2
 * describes. The caller applies the rules to the original origin.
 * A redirect that Sosumi refuses to follow, such as one to HTTP, to a blocked
 * or private host, or past the hop limit, denies access.
 */
export async function fetchRobotsPolicy(
  origin: string,
  userAgent: string,
  externalPolicyEnv: ExternalPolicyEnv = {},
): Promise<RobotsPolicyResult> {
  let robotsUrl = new URL("/robots.txt", origin)
  let response: Response
  for (let redirects = 0; ; redirects++) {
    response = await fetch(robotsUrl.toString(), {
      redirect: "manual",
      headers: {
        "User-Agent": userAgent,
        Accept: "text/plain, text/*;q=0.9, */*;q=0.1",
        ...(await webBotAuthHeaders("GET", robotsUrl)),
      },
    })
    if (!REDIRECT_STATUSES.has(response.status)) {
      break
    }
    await response.body?.cancel()

    if (redirects >= MAX_EXTERNAL_REDIRECTS) {
      return { kind: "deny-all" }
    }
    const nextUrl = robotsRedirectTarget(
      response.headers.get("location"),
      robotsUrl,
      externalPolicyEnv,
    )
    if (!nextUrl) {
      return { kind: "deny-all" }
    }
    robotsUrl = nextUrl
  }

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

/**
 * The target of a robots.txt redirect, or `null` unless it is an HTTPS URL
 * without credentials on a host that the host policy allows.
 */
function robotsRedirectTarget(
  location: string | null,
  from: URL,
  externalPolicyEnv: ExternalPolicyEnv,
): URL | null {
  if (!location) {
    return null
  }
  try {
    const url = new URL(location, from)
    url.hash = ""
    const validatedUrl = validateExternalDocumentationUrl(url.toString())
    assertHostPolicy(validatedUrl, externalPolicyEnv)
    return validatedUrl
  } catch {
    return null
  }
}
export const EXTERNAL_DOC_USER_AGENT = "sosumi-ai/1.0 (+https://sosumi.ai/#bot)"
