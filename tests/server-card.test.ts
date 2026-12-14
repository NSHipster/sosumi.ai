import { SELF } from "cloudflare:test"
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js"
import { describe, expect, it } from "vitest"
import serverJson from "../server.json"
import { buildServerCard } from "../src/lib/server-card"

const CARD_URLS = [
  "https://sosumi.ai/mcp/server-card",
  "https://sosumi.ai/.well-known/mcp/server-card.json",
]

describe.each(CARD_URLS)("MCP Server Card at %s", (url) => {
  it("serves the card with the Server Card media type", async () => {
    const response = await SELF.fetch(url, {
      headers: { Accept: "application/mcp-server-card+json" },
      redirect: "manual",
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toBe(
      "application/mcp-server-card+json; charset=utf-8",
    )
  })

  it("sends the CORS and caching headers from the discovery specification", async () => {
    const response = await SELF.fetch(url)

    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*")
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET")
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type, If-None-Match")
    expect(response.headers.get("Access-Control-Expose-Headers")).toBe("ETag")
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600")
    expect(response.headers.get("ETag")).toBeTruthy()
  })

  it("answers a matching If-None-Match with 304", async () => {
    const first = await SELF.fetch(url)
    const etag = first.headers.get("ETag") ?? ""
    await first.body?.cancel()

    const second = await SELF.fetch(url, { headers: { "If-None-Match": etag } })

    expect(second.status).toBe(304)
    expect(second.headers.get("Access-Control-Allow-Origin")).toBe("*")
    expect(second.headers.get("Access-Control-Expose-Headers")).toBe("ETag")
    expect(second.headers.get("ETag")).toBe(etag)
    expect(await second.text()).toBe("")
  })

  it("describes the server with the fields it shares with server.json", async () => {
    const response = await SELF.fetch(url)
    const card = await response.json()

    expect(card).toEqual({
      $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
      name: serverJson.name,
      title: serverJson.title,
      description: serverJson.description,
      version: serverJson.version,
      websiteUrl: serverJson.websiteUrl,
      repository: serverJson.repository,
      icons: serverJson.icons,
      remotes: [
        {
          type: "streamable-http",
          url: "https://sosumi.ai/mcp",
          supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
        },
      ],
    })
  })
})

describe("buildServerCard", () => {
  it("meets the Server Card schema's constraints", () => {
    const card = buildServerCard("https://sosumi.ai")

    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/)
    expect(card.description.length).toBeGreaterThan(0)
    expect(card.description.length).toBeLessThanOrEqual(100)
    expect(card.title.length).toBeLessThanOrEqual(100)
    expect(card).not.toHaveProperty("packages")
  })

  it("advertises the endpoint of the origin that serves it", () => {
    const card = buildServerCard("http://localhost:8792")

    expect(card.remotes.map((remote) => remote.url)).toEqual(["http://localhost:8792/mcp"])
  })
})
