import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js"
import serverJson from "../../server.json"

/**
 * MCP Server Cards (SEP-2127) describe a remote MCP server before a client connects.
 * The format is defined by `schema.ts` and `docs/discovery.md` in
 * https://github.com/modelcontextprotocol/ext-server-card.
 */
export const SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json"
export const SERVER_CARD_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"

/** The location that discovery.md reserves: `<streamable-http-url>/server-card`. */
export const SERVER_CARD_PATH = "/mcp/server-card"

/** The path that Sosumi served before SEP-2127; it now serves the same card. */
export const LEGACY_SERVER_CARD_PATH = "/.well-known/mcp/server-card.json"

/**
 * CORS headers from discovery.md, which requires them on hosted cards.
 * The route sets them on every response, including a 304,
 * so that a browser script can revalidate the card with `If-None-Match`.
 */
export const SERVER_CARD_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
  "Access-Control-Expose-Headers": "ETag",
} as const

/**
 * Content and caching headers from discovery.md.
 * The route also adds an `ETag` and answers a matching `If-None-Match` with 304.
 */
export const SERVER_CARD_HEADERS = {
  "Content-Type": `${SERVER_CARD_MEDIA_TYPE}; charset=utf-8`,
  "Cache-Control": "public, max-age=3600",
} as const

/**
 * Build the Server Card from `server.json`,
 * so that a release changes the server's identity and version in one place.
 * A card describes remote connectivity only,
 * so it takes the fields that the two formats share and leaves out `packages`.
 * Each remote keeps its path but uses the origin that serves the card,
 * so a preview or local Worker advertises its own endpoint.
 */
export function buildServerCard(origin: string) {
  const { name, title, description, version, websiteUrl, repository, icons, remotes } = serverJson

  return {
    $schema: SERVER_CARD_SCHEMA,
    name,
    title,
    description,
    version,
    websiteUrl,
    repository,
    icons,
    remotes: remotes.map((remote) => ({
      type: remote.type,
      url: new URL(new URL(remote.url).pathname, origin).href,
      supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    })),
  }
}
