import type { Context } from "hono"
import { logError } from "../errors"

export const OG_IMAGE_PATH = "/og.png"
export const OG_IMAGE_WIDTH = 1200
export const OG_IMAGE_HEIGHT = 630

// Version of the rendered share image in the edge cache.
// Cache API entries persist across deploys,
// so bump this number when a change alters the image,
// such as its layout, text, colors, or fonts;
// each data center then misses the cache and renders the image again.
// Platforms that unfurl links keep their own copies,
// which expire after `Cache-Control` allows.
export const OG_IMAGE_VERSION = 1

// The version is in both the cache name, as in `response-cache.ts`,
// and the cache key, so an entry is never read across versions.
export const OG_IMAGE_CACHE_NAME = `sosumi-og-v${OG_IMAGE_VERSION}`

const OG_IMAGE_HEADERS = {
  "Content-Type": "image/png",
  // One day for browsers, platforms, and Cloudflare's edge cache.
  "Cache-Control": "public, max-age=86400",
}

function cacheKey(requestUrl: string): Request {
  return new Request(new URL(`${OG_IMAGE_PATH}?v=${OG_IMAGE_VERSION}`, requestUrl))
}

async function openCache(): Promise<Cache | undefined> {
  try {
    return await caches.open(OG_IMAGE_CACHE_NAME)
  } catch (error) {
    logError(error)
    return undefined
  }
}

// Serves the homepage share image.
// Hono routes `HEAD` to this `GET` handler and drops the body.
export async function handleShareImage(c: Context): Promise<Response> {
  const key = cacheKey(c.req.url)
  const cache = await openCache()

  // A cache read failure counts as a miss.
  const cached = await cache?.match(key).catch((error) => {
    logError(error)
    return undefined
  })
  if (cached) {
    return c.body(await cached.arrayBuffer(), 200, OG_IMAGE_HEADERS)
  }

  let png: Uint8Array
  try {
    const { renderShareImage } = await import("./render")
    png = await renderShareImage()
  } catch (error) {
    logError(error)
    return c.text("Failed to render the share image.", 500, { "Cache-Control": "no-store" })
  }

  if (cache) {
    // A cache write failure leaves the response unchanged.
    c.executionCtx.waitUntil(
      cache.put(key, new Response(png, { headers: OG_IMAGE_HEADERS })).catch(logError),
    )
  }

  return c.body(png, 200, OG_IMAGE_HEADERS)
}
