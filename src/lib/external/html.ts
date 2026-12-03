/**
 * Converts swift.org pages that are not Swift-DocC (the site builds them with
 * Jekyll) from HTML to Markdown.
 *
 * Uses cheerio's htmlparser2-only `slim` entry point, which runs in both
 * Cloudflare Workers and the Node.js CLI.
 */

import { type CheerioAPI, load } from "cheerio/slim"
import type { AnyNode, Element } from "domhandler"
import { CONTENT_TOO_DEEP, formatList, formatTable, MAX_CONTENT_DEPTH } from "../markdown"
import { containsRestrictiveRobotsDirective } from "./policy"

const SWIFT_ORG_HOSTS = new Set(["swift.org", "www.swift.org"])
const SWIFT_ORG_CANONICAL_HOST = "www.swift.org"

/**
 * Elements that never carry article content: page chrome, scripts, styles,
 * and form controls (such as the API Design Guidelines' detail checkboxes and
 * "Expand all details now" button).
 */
const REMOVED_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "nav",
  "footer",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  // swift.org marks content for the screen only, such as the instructions
  // for expanding hidden details. Markdown follows the print layout, which
  // shows every detail.
  ".screenonly",
].join(", ")

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "ul",
])

/**
 * Stands in for a `<br>` until inline rendering finishes, so whitespace
 * collapsing keeps it. A Unicode private-use character, which page text
 * does not contain.
 */
const LINE_BREAK = "\uE000"
const LINE_BREAK_PATTERN = / ?\uE000 ?/g

/** Classes on `<div>` elements that swift.org styles as callouts. */
const CALLOUT_CLASSES = ["warning", "note", "important", "info"]

export function isSwiftOrgHost(hostname: string): boolean {
  return SWIFT_ORG_HOSTS.has(hostname.toLowerCase())
}

/**
 * Normalize a swift.org page URL to the form the site serves without a
 * redirect: the `www` host, and a trailing slash on directory-style paths.
 * URLs with and without a trailing slash map to the same page URL.
 */
export function buildSwiftOrgPageUrl(sourceUrl: URL): URL {
  const pageUrl = new URL(sourceUrl.toString())
  pageUrl.hostname = SWIFT_ORG_CANONICAL_HOST
  const lastSegment = pageUrl.pathname.split("/").pop() ?? ""
  if (lastSegment && !lastSegment.includes(".")) {
    pageUrl.pathname = `${pageUrl.pathname}/`
  }
  return pageUrl
}

/**
 * The result of converting a swift.org page: the Markdown, or the reason
 * that the page has no content for Sosumi to return.
 */
export type SwiftOrgHtmlResult =
  | { kind: "page"; title: string; markdown: string }
  /** A robots `<meta>` tag denies access; nothing was rendered. */
  | { kind: "robots-denied" }
  /** The page has no `<main>` or `<article>` element. */
  | { kind: "no-article" }
  /** The page's article has no text or images. */
  | { kind: "empty-article" }
  /** The page nests elements deeper than `MAX_HTML_NESTING`; nothing was parsed. */
  | { kind: "too-deep" }

/**
 * Extract the main article from a swift.org HTML page and convert it to
 * Markdown, with front matter and the standard sosumi.ai footer.
 *
 * Checks robots `<meta>` tags before it renders anything.
 */
export function renderSwiftOrgHtml(html: string, pageUrl: URL): SwiftOrgHtmlResult {
  if (exceedsHtmlNesting(html, MAX_HTML_NESTING)) {
    return { kind: "too-deep" }
  }
  const $ = load(html)

  const robotsDenied = $('meta[name="robots" i]')
    .toArray()
    .some((meta) => containsRestrictiveRobotsDirective($(meta).attr("content")))
  if (robotsDenied) {
    return { kind: "robots-denied" }
  }

  const article = ["main article", "article", "main"]
    .map((selector) => $(selector).first())
    .find((candidate) => candidate.length > 0)
  if (!article) {
    return { kind: "no-article" }
  }

  // Check before removing the article's scripts.
  const codeTextIsMarkup = rendersCodeTextAsMarkup($)
  article.find(REMOVED_SELECTORS).remove()

  const headerTitle = article.find("header h1").first()
  const firstHeading = article.find("h1").first()
  const titleElement = headerTitle.length ? headerTitle : firstHeading
  const titleText = titleElement.length ? boundedText(titleElement[0]) : ""
  const documentTitle = $("title").length
    ? boundedText($("title")[0]).replace(/\s*\|\s*Swift\.org\s*$/i, "")
    : ""
  const title = collapseWhitespace(titleText || documentTitle)
  // Remove only the title heading; a header can also hold an introduction.
  titleElement.remove()

  if (!article.toArray().some((node) => hasContent(node))) {
    return { kind: "empty-article" }
  }
  const renderer = new MarkdownRenderer(pageUrl, codeTextIsMarkup)
  const body = renderer.renderBlocks(article.contents().toArray(), 0).trim()
  if (!body) {
    return { kind: "empty-article" }
  }

  let markdown = "---\n"
  if (title) {
    markdown += `title: ${title}\n`
  }
  markdown += `source: ${pageUrl.toString()}\n`
  markdown += `timestamp: ${new Date().toISOString()}\n`
  markdown += "---\n\n"
  if (title) {
    markdown += `# ${title}\n\n`
  }
  markdown += body
  markdown += `\n\n---\n\n`
  markdown += `*Extracted by [sosumi.ai](https://sosumi.ai) - Making Apple docs AI-readable.*\n`
  markdown += `*This is unofficial content. All documentation belongs to the owners of ${pageUrl.host}.*\n`

  return { kind: "page", title, markdown }
}

function isElement(node: AnyNode): node is Element {
  return node.type === "tag" || node.type === "script" || node.type === "style"
}

function isBlockNode(node: AnyNode): boolean {
  return isElement(node) && BLOCK_TAGS.has(node.name)
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function classList(element: Element): string[] {
  return (element.attribs.class ?? "").split(/\s+/).filter(Boolean)
}

/**
 * The text of a node, with `<br>` as a newline. Stops descending at
 * `MAX_CONTENT_DEPTH`, like the Markdown renderer.
 */
function boundedText(node: AnyNode, depth = 0): string {
  if (node.type === "text") {
    return node.data
  }
  if (!isElement(node) || depth > MAX_CONTENT_DEPTH) {
    return ""
  }
  if (node.name === "br") {
    return "\n"
  }
  return node.children.map((child) => boundedText(child, depth + 1)).join("")
}

/**
 * The length of the longest match of a global pattern, or of its capture
 * group `group`. Uses a loop, because spreading every match into `Math.max`
 * can pass more arguments than the engine allows.
 */
function longestMatch(text: string, pattern: RegExp, group = 0): number {
  let longest = 0
  for (const match of text.matchAll(pattern)) {
    longest = Math.max(longest, match[group].length)
  }
  return longest
}

/**
 * The deepest element nesting that Sosumi parses. htmlparser2's cost grows
 * with nesting depth, and real swift.org pages stay far below this.
 */
export const MAX_HTML_NESTING = 256

/**
 * Elements without an end tag, or whose end tag parsers imply when a sibling
 * starts, so that they don't add nesting depth.
 */
const NESTING_EXEMPT_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "colgroup",
  "dd",
  "dt",
  "embed",
  "hr",
  "img",
  "input",
  "li",
  "link",
  "meta",
  "option",
  "optgroup",
  "p",
  "rp",
  "rt",
  "source",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "track",
  "wbr",
])

/**
 * Estimate element nesting with one linear scan of the tags, before the
 * parser builds a DOM.
 */
export function exceedsHtmlNesting(html: string, maxDepth: number): boolean {
  // `[^<>]*` stops at the next `<`, so an unclosed tag can't make the scan
  // quadratic.
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)[^<>]*>/g
  let depth = 0
  for (const match of html.matchAll(tagPattern)) {
    const name = match[2].toLowerCase()
    if (NESTING_EXEMPT_TAGS.has(name) || match[0].endsWith("/>")) {
      continue
    }
    if (match[1]) {
      depth = Math.max(0, depth - 1)
    } else if (++depth > maxDepth) {
      return true
    }
  }
  return false
}

/**
 * Whether a node holds text or an image, within `MAX_CONTENT_DEPTH`.
 * Checked before rendering, so Markdown delimiters don't count as content.
 */
function hasContent(node: AnyNode, depth = 0): boolean {
  if (node.type === "text") {
    return node.data.trim().length > 0
  }
  if (!isElement(node) || depth > MAX_CONTENT_DEPTH) {
    return false
  }
  if (node.name === "img") {
    return Boolean(node.attribs.src?.trim())
  }
  return node.children.some((child) => hasContent(child, depth + 1))
}

/**
 * Whether an inline script on the page replaces the HTML of each `pre code`
 * element with its own text, so that the browser parses the code text as
 * HTML. The API Design Guidelines use such a script to show annotations and
 * emphasis that the page escapes inside its code blocks.
 */
function rendersCodeTextAsMarkup($: CheerioAPI): boolean {
  return $("script:not([src])")
    .toArray()
    .some((script) => {
      const source = $(script).text()
      return (
        /querySelectorAll\(\s*["']pre code["']\s*\)/.test(source) &&
        /\.innerHTML\s*=\s*\w+\.textContent/.test(source)
      )
    })
}

/** An annotation span in code text, such as `<span class="graphic">←</span>`. */
const CODE_ANNOTATION_PATTERN =
  /<span class="(?:graphic|commentary)">([^<]*(?:<a\s[^<>]*>[^<]*<\/a>[^<]*)*)<\/span>/g
const CODE_ANNOTATION_LINK_PATTERN = /<a\s[^<>]*>([^<]*)<\/a>/g
/** The page script's `**strong**` marker. */
const CODE_STRONG_PATTERN = /\*\*([^*]+)\*\*/g
/**
 * The page script's `*emphasis*` marker, which must not start or end with a
 * space or cross a line, so that multiplication such as `a * b * c` stays.
 */
const CODE_EMPHASIS_PATTERN = /\*([^*\s](?:[^*\n]*[^*\s])?)\*/g
const CODE_ENTITY_PATTERN = /&(?:(lt|gt|amp|quot|apos)|#(\d+)|#x([0-9a-f]+));/gi
const NAMED_ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
}

/**
 * Show code text as the page script's reading of it, without its markup.
 * Annotations become their text, a link in an annotation becomes its label,
 * emphasis markers go away, and escaped characters are decoded.
 *
 * The script parses all code text as HTML, which also hides generic
 * parameters such as `<Element>` as unknown tags. This function changes only
 * the markup that the page means, and keeps other angle brackets as text.
 */
function unmarkCodeText(text: string): string {
  return text
    .replace(CODE_ANNOTATION_PATTERN, (_, content: string) =>
      content.replace(CODE_ANNOTATION_LINK_PATTERN, "$1"),
    )
    .replace(CODE_STRONG_PATTERN, "$1")
    .replace(CODE_EMPHASIS_PATTERN, "$1")
    .replace(CODE_ENTITY_PATTERN, (entity, name?: string, decimal?: string, hex?: string) => {
      if (name) {
        return NAMED_ENTITIES[name.toLowerCase()]
      }
      const codePoint = decimal ? Number(decimal) : Number.parseInt(hex ?? "", 16)
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity
    })
}

function codeSpan(text: string): string {
  const fence = "`".repeat(longestMatch(text, /`+/g) + 1)
  const padding = text.startsWith("`") || text.endsWith("`") ? " " : ""
  return `${fence}${padding}${text}${padding}${fence}`
}

class MarkdownRenderer {
  /**
   * How many `<strong>` or `<em>` elements (or `<dt>`, which renders as
   * strong) enclose the node being rendered. Nested elements of the same
   * kind add no markers, so `<dt><strong>` gives `**term**`.
   */
  private strongDepth = 0
  private emphasisDepth = 0

  constructor(
    private readonly pageUrl: URL,
    /** Whether a page script renders the text of `pre code` elements as HTML. */
    private readonly codeTextIsMarkup = false,
  ) {}

  /**
   * Render a sequence of sibling nodes as Markdown blocks. Runs of inline
   * nodes between block elements become paragraphs.
   */
  renderBlocks(nodes: AnyNode[], depth: number): string {
    if (depth > MAX_CONTENT_DEPTH) {
      return `${CONTENT_TOO_DEEP}\n\n`
    }

    let output = ""
    let inlineRun: AnyNode[] = []
    const flushInline = () => {
      const paragraph = this.renderInline(inlineRun, depth).trim()
      if (paragraph) {
        output += `${paragraph}\n\n`
      }
      inlineRun = []
    }

    for (const node of nodes) {
      if (isBlockNode(node)) {
        flushInline()
        output += this.renderBlock(node as Element, depth + 1)
      } else {
        inlineRun.push(node)
      }
    }
    flushInline()
    return output
  }

  private renderBlock(element: Element, depth: number): string {
    switch (element.name) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const text = this.renderInline(element.children, depth).trim()
        if (!text) {
          return ""
        }
        const level = Number(element.name.slice(1))
        return `${"#".repeat(level)} ${text.replace(/\n+/g, " ")}\n\n`
      }
      case "p":
      case "dd":
      case "figcaption":
      case "summary": {
        const text = this.renderInline(element.children, depth).trim()
        return text ? `${text}\n\n` : ""
      }
      case "dt": {
        const text = this.withStrong(() => this.renderInline(element.children, depth)).trim()
        return text ? `**${text}**\n\n` : ""
      }
      case "hr":
        return "---\n\n"
      case "pre":
        return this.renderCodeBlock(element)
      case "ul":
      case "ol":
        return this.renderList(element, depth)
      case "table":
        return this.renderTable(element, depth)
      case "blockquote":
        return quote(this.renderBlocks(element.children, depth))
      case "div": {
        const content = this.renderBlocks(element.children, depth)
        const isCallout = classList(element).some((name) => CALLOUT_CLASSES.includes(name))
        return isCallout ? quote(content) : content
      }
      default:
        return this.renderBlocks(element.children, depth)
    }
  }

  private withStrong(render: () => string): string {
    this.strongDepth++
    try {
      return render()
    } finally {
      this.strongDepth--
    }
  }

  private renderList(list: Element, depth: number): string {
    const items = list.children
      .filter((child): child is Element => isElement(child) && child.name === "li")
      .filter((item) => hasContent(item))
      .map((item) => this.renderBlocks(item.children, depth + 1).trim())
      .filter(Boolean)
    if (items.length === 0) {
      return ""
    }
    return formatList(items, list.name === "ol")
  }

  private renderCodeBlock(pre: Element): string {
    let code = boundedText(pre).replace(/\r\n?/g, "\n")
    const hasCodeElement = pre.children.some((child) => isElement(child) && child.name === "code")
    if (this.codeTextIsMarkup && hasCodeElement) {
      code = unmarkCodeText(code)
    }
    code = code.replace(/^\n/, "").replace(/\s+$/, "")
    if (!code.trim()) {
      return ""
    }
    const language = codeLanguage(pre)
    // A line that starts with up to three spaces and three or more backticks
    // could close the fence, so the fence must be longer than any such run.
    const longestRun = longestMatch(code, /^ {0,3}(`{3,})/gm, 1)
    const fence = "`".repeat(Math.max(3, longestRun + 1))
    return `${fence}${language}\n${code}\n${fence}\n\n`
  }

  private renderTable(table: Element, depth: number): string {
    const rows: Element[] = []
    const collectRows = (parent: Element, sectionDepth: number) => {
      for (const child of parent.children) {
        if (!isElement(child)) continue
        if (child.name === "tr") {
          rows.push(child)
        } else if (
          ["thead", "tbody", "tfoot"].includes(child.name) &&
          sectionDepth < MAX_CONTENT_DEPTH
        ) {
          collectRows(child, sectionDepth + 1)
        }
      }
    }
    collectRows(table, depth)

    const cellRows = rows
      .map((row) =>
        row.children.filter(
          (cell): cell is Element => isElement(cell) && ["td", "th"].includes(cell.name),
        ),
      )
      .filter((cells) => cells.length > 0)
    if (cellRows.length === 0) {
      return ""
    }

    const renderCells = (cells: Element[]) =>
      cells.map((cell) =>
        this.renderBlocks(cell.children, depth + 1)
          .trim()
          .replace(/\s*\n+\s*/g, " "),
      )

    // GFM sizes a table by its header row and drops cells beyond it, so
    // the header (empty without `<th>` cells in the first row) is as wide as
    // the widest row. Renderers fill short body rows, so they are not padded.
    let columnCount = 0
    for (const cells of cellRows) {
      columnCount = Math.max(columnCount, cells.length)
    }
    const hasHeaderRow = cellRows[0].every((cell) => cell.name === "th")
    const headerRow = hasHeaderRow ? renderCells(cellRows[0]) : []
    while (headerRow.length < columnCount) {
      headerRow.push("")
    }
    const bodyRows = (hasHeaderRow ? cellRows.slice(1) : cellRows).map(renderCells)
    return formatTable([headerRow, ...bodyRows], true)
  }

  /**
   * Render inline content as one Markdown line, with hard line breaks for
   * `<br>` elements.
   */
  private renderInline(nodes: AnyNode[], depth: number): string {
    return this.collapseInline(nodes, depth).replace(LINE_BREAK_PATTERN, "\\\n").trim()
  }

  /**
   * Render inline content with whitespace collapsed, keeping `<br>`
   * placeholders so that nested calls don't collapse them.
   */
  private collapseInline(nodes: AnyNode[], depth: number): string {
    return nodes
      .map((node) => this.renderInlineNode(node, depth))
      .join("")
      .replace(/\s+/g, " ")
  }

  private renderInlineNode(node: AnyNode, depth: number): string {
    if (node.type === "text") {
      return node.data
    }
    if (!isElement(node)) {
      return ""
    }
    if (depth > MAX_CONTENT_DEPTH) {
      return ""
    }

    const inner = () => this.collapseInline(node.children, depth + 1)
    switch (node.name) {
      case "br":
        // `renderInline` turns this placeholder into a hard line break.
        return LINE_BREAK
      case "strong":
      case "b":
        if (this.strongDepth > 0) {
          return inner()
        }
        return wrapInline(this.withStrong(inner), "**")
      case "em":
      case "i":
        if (this.emphasisDepth > 0) {
          return inner()
        }
        this.emphasisDepth++
        try {
          return wrapInline(inner(), "*")
        } finally {
          this.emphasisDepth--
        }
      case "code":
      case "kbd":
      case "samp": {
        const text = collapseWhitespace(boundedText(node))
        return text ? codeSpan(text) : ""
      }
      case "a":
        return this.renderLink(node, inner())
      case "img":
        return this.renderImage(node)
      default:
        if (BLOCK_TAGS.has(node.name)) {
          // Block content inside inline context, such as a paragraph in a
          // table cell, is flattened to a single line.
          return ` ${this.renderBlocks(node.children, depth + 1).trim()} `
        }
        return inner()
    }
  }

  private renderLink(anchor: Element, label: string): string {
    const text = label.trim()
    if (!text) {
      // Drop links without text, such as heading permalinks whose only
      // content was an SVG icon.
      return ""
    }
    const href = this.resolveUrl(anchor.attribs.href)
    if (!href) {
      return label
    }
    return `[${text}](${href})`
  }

  private renderImage(image: Element): string {
    const src = this.resolveUrl(image.attribs.src)
    if (!src) {
      return ""
    }
    const alt = collapseWhitespace(image.attribs.alt ?? "")
    return `![${alt}](${src})`
  }

  private resolveUrl(rawUrl: string | undefined): string | null {
    if (!rawUrl) {
      return null
    }
    try {
      const resolved = new URL(rawUrl.trim(), this.pageUrl)
      if (!["http:", "https:", "mailto:"].includes(resolved.protocol)) {
        return null
      }
      // `encodeURIComponent` leaves parentheses, which would end a Markdown
      // link destination early.
      return resolved
        .toString()
        .replace(/\(/g, "%28")
        .replace(/\)/g, "%29")
        .replace(/\s/g, encodeURIComponent)
    } catch {
      return null
    }
  }
}

function wrapInline(text: string, marker: string): string {
  const trimmed = text.trim()
  if (!trimmed) {
    return text
  }
  const leading = text.startsWith(" ") ? " " : ""
  const trailing = text.endsWith(" ") ? " " : ""
  return `${leading}${marker}${trimmed}${marker}${trailing}`
}

function quote(content: string): string {
  const trimmed = content.trim()
  if (!trimmed) {
    return ""
  }
  const quoted = trimmed
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n")
  return `${quoted}\n\n`
}

/**
 * Find a code block's language from a `language-*` class on the `<pre>`,
 * its `<code>` child, or a wrapping element (Jekyll's Rouge highlighter puts
 * it on the outer `<div>`).
 */
function codeLanguage(pre: Element): string {
  const candidates: Element[] = []
  const code = pre.children.find(
    (child): child is Element => isElement(child) && child.name === "code",
  )
  if (code) {
    candidates.push(code)
  }
  let current: Element | null = pre
  for (let level = 0; current && level < 3; level++) {
    candidates.push(current)
    current = current.parent && isElement(current.parent) ? current.parent : null
  }

  for (const candidate of candidates) {
    for (const name of classList(candidate)) {
      const match = name.match(/^(?:language|lang)-(.+)$/)
      if (match) {
        return match[1]
      }
    }
  }
  return ""
}
