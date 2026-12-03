/**
 * Human Interface Guidelines (HIG) rendering functionality
 */

import {
  CONTENT_TOO_DEEP,
  EmptyContentError,
  formatCallout,
  formatCodeBlock,
  formatList,
  formatTable,
  INLINE_CONTENT_TOO_DEEP,
  MAX_CONTENT_DEPTH,
  MAX_INLINE_DEPTH,
  mapAsideStyleToCallout,
} from "../markdown"
import type { ContentItem, TextFragment } from "../types"
import { extractTitleFromIdentifier } from "../url"
import type {
  HIGExternalReference,
  HIGImageReference,
  HIGPageJSON,
  HIGReference,
  HIGTableOfContents,
  HIGTocItem,
  HIGTopicSection,
} from "./types"
import { isHIGImageReference } from "./util"

// ============================================================================
// RENDERING FUNCTIONS
// ============================================================================

/**
 * Render HIG page JSON to markdown
 */
export async function renderHIGFromJSON(jsonData: HIGPageJSON, sourceUrl: string): Promise<string> {
  let markdown = ""

  // Generate front matter
  markdown += generateHIGFrontMatter(jsonData, sourceUrl)

  // Add navigation breadcrumbs for HIG
  const breadcrumbs = generateHIGBreadcrumbs(sourceUrl)
  if (breadcrumbs) {
    markdown += breadcrumbs
  }

  // Add role heading if available
  if (jsonData.metadata?.role) {
    const roleDisplay =
      jsonData.metadata.role === "collectionGroup" ? "Guide Collection" : jsonData.metadata.role
    markdown += `**${roleDisplay}**\n\n`
  }

  // Add title
  const title = jsonData.metadata?.title || ""
  if (title) {
    markdown += `# ${title}\n\n`
  }

  const bodyStart = markdown.length

  // Add abstract
  if (jsonData.abstract && Array.isArray(jsonData.abstract)) {
    const abstractText = jsonData.abstract
      .filter((item: TextFragment) => item.type === "text")
      .map((item: TextFragment) => item.text)
      .join("")

    if (abstractText.trim()) {
      markdown += `> ${abstractText}\n\n`
    }
  }

  // Add primary content sections
  if (jsonData.primaryContentSections) {
    for (const section of jsonData.primaryContentSections) {
      if (section.kind === "content" && section.content) {
        markdown += renderHIGContent(section.content, jsonData.references)
      }
    }
  }

  // Add regular content sections
  if (jsonData.sections && jsonData.sections.length > 0) {
    markdown += renderHIGContent(jsonData.sections, jsonData.references)
  }

  // Add topic sections (unless hidden)
  if (jsonData.topicSections && jsonData.topicSectionsStyle !== "hidden") {
    markdown += renderHIGTopicSections(jsonData.topicSections, jsonData.references)
  }

  if (!markdown.slice(bodyStart).trim()) {
    throw new EmptyContentError(
      "The HIG page loaded but contained no content. This may be a temporary issue with the page.",
    )
  }

  // Trim whitespace
  markdown = markdown.trim()

  // Add footer
  markdown += `\n\n---\n\n`
  markdown += `*Extracted by [sosumi.ai](https://sosumi.ai) - Making Apple docs AI-readable.*\n`
  markdown += `*This is unofficial content. All Human Interface Guidelines belong to Apple Inc.*\n`

  return markdown
}

/**
 * Render HIG table of contents to markdown
 */
export async function renderHIGTableOfContents(tocData: HIGTableOfContents): Promise<string> {
  let markdown = ""

  // Generate front matter
  markdown += `---\n`
  markdown += `title: Human Interface Guidelines\n`
  markdown += `description: Apple's Human Interface Guidelines - Complete table of contents\n`
  markdown += `source: https://developer.apple.com/design/human-interface-guidelines/\n`
  markdown += `timestamp: ${new Date().toISOString()}\n`
  markdown += `---\n\n`

  // Add title and introduction
  markdown += `# Human Interface Guidelines\n\n`
  markdown += `> Apple's comprehensive guide to designing interfaces for all Apple platforms.\n\n`

  // Render the table of contents
  const items = tocData.interfaceLanguages?.swift ?? []
  if (!hasHIGTocArticle(items)) {
    throw new EmptyContentError(
      "The HIG table of contents loaded but contained no entries. This may be a temporary issue.",
    )
  }
  markdown += renderHIGTocItems(items, 2)

  // Add footer
  markdown += `\n\n---\n\n`
  markdown += `*Extracted by [sosumi.ai](https://sosumi.ai) - Making Apple docs AI-readable.*\n`
  markdown += `*This is unofficial content. All Human Interface Guidelines belong to Apple Inc.*\n`

  return markdown
}

// ============================================================================
// PRIVATE HELPER FUNCTIONS
// ============================================================================

/**
 * Generate front matter for HIG pages
 */
function generateHIGFrontMatter(jsonData: HIGPageJSON, sourceUrl: string): string {
  const frontMatter: Record<string, string> = {}

  if (jsonData.metadata?.title) {
    frontMatter.title = jsonData.metadata.title
  }

  if (jsonData.abstract && Array.isArray(jsonData.abstract)) {
    const description = jsonData.abstract
      .filter((item: TextFragment) => item.type === "text")
      .map((item: TextFragment) => item.text)
      .join("")
      .trim()
    if (description) {
      frontMatter.description = description
    }
  }

  frontMatter.source = sourceUrl
  frontMatter.timestamp = new Date().toISOString()

  // Convert to YAML format
  const yamlLines = Object.entries(frontMatter).map(([key, value]) => `${key}: ${value}`)
  return `---\n${yamlLines.join("\n")}\n---\n\n`
}

/**
 * Generate breadcrumb navigation for HIG
 */
function generateHIGBreadcrumbs(sourceUrl: string): string {
  const url = new URL(sourceUrl)
  const pathParts = url.pathname.split("/").filter(Boolean)
  // pathParts will be: ["design", "human-interface-guidelines", "foundations", "color"] for foundations/color

  if (pathParts.length < 3) return "" // Need at least /design/human-interface-guidelines

  let breadcrumbs = `**Navigation:** [Human Interface Guidelines](/design/human-interface-guidelines)`

  // Add breadcrumbs for all parts after /design/human-interface-guidelines
  // This includes both intermediate and final parts
  for (let i = 3; i < pathParts.length; i++) {
    const part = pathParts[i]
    // Build path up to this point
    const path = `/${pathParts.slice(0, i + 1).join("/")}`
    const formattedPart = part.replace(/-/g, " ").replace(/\b\w/g, (l) => l.toUpperCase())
    breadcrumbs += ` › [${formattedPart}](${path})`
  }

  return `${breadcrumbs}\n\n`
}

/**
 * Render HIG content items
 */
function renderHIGContent(
  content: ContentItem[],
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
  depth: number = 0,
): string {
  // Prevent infinite recursion by limiting depth
  if (depth > MAX_CONTENT_DEPTH) {
    console.warn("Maximum recursion depth reached in renderHIGContent")
    return CONTENT_TOO_DEEP
  }

  let markdown = ""

  for (const item of content) {
    if (item.type === "links" && item.items && item.style === "compactGrid") {
      // Handle the special case of link grids (like on the getting started page)
      for (const linkId of item.items) {
        if (typeof linkId === "string") {
          const reference = references[linkId]
          if (reference && !isHIGImageReference(reference)) {
            const title = reference.title || "Untitled"
            const url = reference.url || "#"
            const refAbstract = (reference as HIGReference).abstract
            const abstract = Array.isArray(refAbstract)
              ? refAbstract.map((a: TextFragment) => a.text).join("")
              : ""

            markdown += `- [${title}](${url})`
            if (abstract) {
              markdown += ` - ${abstract}`
            }
            markdown += "\n"
          }
        }
      }
      markdown += "\n"
    } else {
      // Handle other content types using the existing content renderer
      markdown += renderContentItem(item, references, depth)
    }
  }

  return markdown
}

/**
 * Render individual content item
 */
function renderContentItem(
  item: ContentItem,
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
  depth: number = 0,
): string {
  let markdown = ""

  if (item.type === "heading") {
    const level = Math.min(item.level || 2, 6)
    const hashes = "#".repeat(level)
    markdown += `${hashes} ${item.text}\n\n`
  } else if (item.type === "paragraph") {
    if (item.inlineContent) {
      // Inline nesting is counted separately from block nesting, so a
      // paragraph's inline content starts a fresh depth budget.
      const text = renderHIGInlineContent(item.inlineContent, references)
      markdown += `${text}\n\n`
    }
  } else if (item.type === "codeListing") {
    markdown += formatCodeBlock(item.code, item.syntax)
  } else if ((item.type === "unorderedList" || item.type === "orderedList") && item.items) {
    markdown += formatList(
      item.items.map((listItem) => renderHIGContent(listItem.content || [], references, depth + 1)),
      item.type === "orderedList",
    )
  } else if (item.type === "table") {
    markdown += renderHIGTable(item, references, depth)
  } else if (item.type === "aside") {
    markdown += renderHIGAside(item, references, depth)
  } else if (item.type === "tabNavigator") {
    markdown += renderHIGTabNavigator(item, references, depth)
  } else if (item.type === "row") {
    markdown += renderHIGRow(item, references, depth)
  } else if (item.type === "video") {
    markdown += renderHIGVideo(item, references)
  }

  return markdown
}

/**
 * Render a HIG table to markdown.
 * HIG tables use header: "row" and rows[rowIndex][cellIndex] = ContentItem[].
 */
function renderHIGTable(
  item: ContentItem,
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
  depth: number = 0,
): string {
  const table = item as ContentItem & {
    header?: string
    rows?: ContentItem[][][]
  }
  const rows = (table.rows ?? []).map((row) =>
    row.map((cell) => renderHIGContent(Array.isArray(cell) ? cell : [cell], references, depth + 1)),
  )
  return formatTable(rows, table.header === "row")
}

/**
 * Render a HIG aside/callout block to markdown.
 */
function renderHIGAside(
  item: ContentItem,
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
  depth: number = 0,
): string {
  const aside = item as ContentItem & { style?: string; name?: string }
  const rawType = (aside.style || aside.name || "note").toLowerCase()
  const asideContent = item.content ? renderHIGContent(item.content, references, depth + 1) : ""
  return formatCallout(mapAsideStyleToCallout(rawType), asideContent)
}

/**
 * Render a HIG tabNavigator by flattening its tabs into a sequence.
 * Only one tab is visible at a time on the web,
 * so rendering them all keeps the content of every tab
 * (such as the per-Dynamic Type size tables on the Typography page).
 */
function renderHIGTabNavigator(
  item: ContentItem,
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
  depth: number = 0,
): string {
  const tabs = item.tabs ?? []
  if (tabs.length === 0) return ""

  let markdown = ""
  for (const tab of tabs) {
    // Tabs usually repeat their title as a heading in their own content,
    // so only add a label when the title would otherwise be lost.
    // A leading heading only stands in for the label when it repeats the title,
    // possibly with a qualifier, as in "Small" and "Small (default 38mm)".
    const label = tab.title?.trim()
    const first = tab.content?.[0]
    const leadingHeading = first?.type === "heading" ? (first.text ?? "").trim() : undefined
    const headingRepeatsTitle =
      label !== undefined &&
      leadingHeading !== undefined &&
      leadingHeading.toLowerCase().startsWith(label.toLowerCase())
    if (label && !headingRepeatsTitle) {
      markdown += `**${label}**\n\n`
    }
    if (tab.content?.length) {
      markdown += renderHIGContent(tab.content, references, depth + 1)
    }
  }
  return markdown
}

/**
 * Render a HIG row block by rendering each column content in order.
 */
function renderHIGRow(
  item: ContentItem,
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
  depth: number = 0,
): string {
  const row = item as ContentItem & {
    columns?: Array<{
      content?: ContentItem[]
    }>
  }
  if (!row.columns || row.columns.length === 0) return ""

  let markdown = ""
  for (const column of row.columns) {
    if (column.content && column.content.length > 0) {
      markdown += renderHIGContent(column.content, references, depth + 1)
    }
  }
  return markdown
}

/**
 * Render a HIG video block as a markdown link.
 */
function renderHIGVideo(
  item: ContentItem,
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
): string {
  const video = item as ContentItem & {
    identifier?: string
    metadata?: {
      abstract?: TextFragment[]
    }
  }
  if (!video.identifier) return ""

  const reference = references[video.identifier] as
    | {
        type?: string
        alt?: string
        variants?: Array<{ url?: string }>
      }
    | undefined

  const videoUrl = reference?.variants?.[0]?.url
  if (!videoUrl) return ""

  const abstractText = (video.metadata?.abstract ?? [])
    .filter((fragment) => fragment.type === "text")
    .map((fragment) => fragment.text)
    .join("")
    .trim()
  const label = abstractText || reference?.alt || "Video"

  return `[${label}](${videoUrl})\n\n`
}

/**
 * Render HIG inline content
 */
function renderHIGInlineContent(
  inlineContent: ContentItem[],
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
  depth: number = 0,
): string {
  // Prevent infinite recursion by limiting depth
  if (depth > MAX_INLINE_DEPTH) {
    console.warn("Maximum recursion depth reached in renderHIGInlineContent")
    return INLINE_CONTENT_TOO_DEEP
  }

  return inlineContent
    .map((item) => {
      if (item.type === "text") {
        return item.text
      } else if (item.type === "codeVoice") {
        return `\`${item.code}\``
      } else if (item.type === "reference") {
        const reference = item.identifier ? references[item.identifier] : undefined
        const refTitle =
          reference && !isHIGImageReference(reference)
            ? (reference as HIGReference | HIGExternalReference).title
            : undefined
        const title =
          item.title ||
          item.text ||
          refTitle ||
          (item.identifier ? extractTitleFromIdentifier(item.identifier) : "")
        const url = reference ? (isHIGImageReference(reference) ? "#" : reference.url) : "#"
        return `[${title}](${url})`
      } else if (item.type === "emphasis") {
        return `*${
          item.inlineContent
            ? renderHIGInlineContent(item.inlineContent, references, depth + 1)
            : ""
        }*`
      } else if (item.type === "strong") {
        return `**${
          item.inlineContent
            ? renderHIGInlineContent(item.inlineContent, references, depth + 1)
            : ""
        }**`
      } else if (item.type === "image" && item.identifier) {
        const reference = references[item.identifier]
        if (reference && isHIGImageReference(reference)) {
          const imageUrl = reference.variants?.[0]?.url
          if (imageUrl) {
            return `![${reference.alt ?? ""}](${imageUrl})`
          }
        }
        return ""
      }
      return item.text || ""
    })
    .join("")
}

/**
 * Render HIG topic sections
 */
function renderHIGTopicSections(
  topicSections: HIGTopicSection[],
  references: Record<string, HIGReference | HIGImageReference | HIGExternalReference>,
): string {
  let markdown = ""

  for (const section of topicSections) {
    if (section.title) {
      markdown += `## ${section.title}\n\n`
    }

    if (section.identifiers) {
      for (const id of section.identifiers) {
        const reference = references[id]
        if (reference && !isHIGImageReference(reference)) {
          const title = reference.title || "Untitled"
          const url = reference.url || "#"
          const refAbstract = (reference as HIGReference).abstract
          const abstract = Array.isArray(refAbstract)
            ? refAbstract.map((a: TextFragment) => a.text).join("")
            : ""

          markdown += `- [${title}](${url})`
          if (abstract) {
            markdown += ` - ${abstract}`
          }
          markdown += "\n"
        }
      }
      markdown += "\n"
    }
  }

  return markdown
}

/**
 * Render HIG table of contents items
 */
/**
 * Whether a table of contents links to at least one article.
 * Headings for modules and collections are not entries by themselves.
 */
function hasHIGTocArticle(items: HIGTocItem[]): boolean {
  return items.some(
    (item) => item.type === "article" || (item.children ? hasHIGTocArticle(item.children) : false),
  )
}

function renderHIGTocItems(items: HIGTocItem[], headingLevel: number): string {
  let markdown = ""

  for (const item of items) {
    if (item.type === "module" || item.type === "symbol" || item.type === "collection") {
      // Ensure blank line before heading when preceding content was a list
      if (markdown && !markdown.endsWith("\n\n")) {
        markdown += "\n"
      }
      const hashes = "#".repeat(Math.min(headingLevel, 6))
      markdown += `${hashes} ${item.title}\n\n`

      if (item.children) {
        markdown += renderHIGTocItems(item.children, headingLevel + 1)
      }
    } else if (item.type === "article") {
      // Articles get listed as links
      const url = item.path
      markdown += `- [${item.title}](${url})\n`
    }
  }

  return markdown
}
