import { renderFromJSON } from "../reference"
import type { AppleDocJSON } from "../types"
import { webBotAuthHeaders } from "../webbotauth"
import { buildSwiftOrgPageUrl, isSwiftOrgHost, renderSwiftOrgHtml } from "./html"
import {
  assertExternalDocumentationAccess,
  ExternalAccessError,
  ExternalNotFoundError,
  validateExternalDocumentationUrl,
} from "./policy"
import type { ExternalPolicyEnv, RobotsPolicyResult } from "./types"

const RESTRICTIVE_X_ROBOTS_TAGS = ["none", "noindex", "noai", "noimageai"] as const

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
  if (containsRestrictiveXRobotsTag(xRobotsTag)) {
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
      return fetchSwiftOrgPageMarkdown(error, externalPolicyEnv)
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
 * Takes the error for the missing DocC JSON, and throws a not-found error
 * that names both URLs when the HTML page can't be used either.
 */
export async function fetchSwiftOrgPageMarkdown(
  docCNotFound: ExternalNotFoundError,
  externalPolicyEnv: ExternalPolicyEnv = {},
): Promise<string> {
  const pageUrl = buildSwiftOrgPageUrl(docCNotFound.sourceUrl)
  await assertExternalDocumentationAccess(pageUrl, externalPolicyEnv)

  const response = await fetch(pageUrl.toString(), {
    headers: {
      "User-Agent": EXTERNAL_DOC_USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
      ...(await webBotAuthHeaders("GET", pageUrl)),
    },
  })

  if (containsRestrictiveXRobotsTag(response.headers.get("x-robots-tag"))) {
    throw new ExternalAccessError(
      "External host denied AI/doc access via X-Robots-Tag response header.",
      403,
    )
  }

  // `fetch` follows redirects, so name the URL that gave the response.
  const responseUrl = response.redirected && response.url ? new URL(response.url) : pageUrl
  const notFound = (result: string) =>
    new ExternalNotFoundError(docCNotFound.sourceUrl, docCNotFound.notFoundUrl, {
      url: responseUrl,
      result,
    })

  // A redirect must stay on swift.org, so that the policy checks above
  // cover the page that is read.
  if (!isSwiftOrgHost(responseUrl.hostname)) {
    throw notFound("is not on swift.org")
  }

  if (!response.ok) {
    if (response.status === 404 || response.status === 410) {
      throw notFound(`returned ${response.status}`)
    }
    throw new Error(`Failed to fetch external page: ${response.status} ${response.statusText}`)
  }

  const contentType = response.headers.get("content-type") ?? ""
  if (!/^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType)) {
    throw notFound("is not an HTML page")
  }

  const page = renderSwiftOrgHtml(await response.text(), pageUrl)
  if (page.robotsDenied) {
    throw new ExternalAccessError("External host denied AI/doc access via a robots meta tag.", 403)
  }
  return page.markdown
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

function containsRestrictiveXRobotsTag(headerValue: string | null): boolean {
  if (!headerValue) {
    return false
  }

  const tokenSet = new Set(
    headerValue
      .toLowerCase()
      .split(",")
      .map((token) => token.trim())
      .filter(Boolean),
  )

  for (const token of RESTRICTIVE_X_ROBOTS_TAGS) {
    if (tokenSet.has(token)) {
      return true
    }
  }
  return false
}
export const EXTERNAL_DOC_USER_AGENT = "sosumi-ai/1.0 (+https://sosumi.ai/#bot)"
