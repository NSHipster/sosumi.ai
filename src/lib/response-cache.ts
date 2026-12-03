// Version of the rendered responses in the edge cache.
// Cache API entries persist across deploys,
// so bump this number when a change alters rendered output;
// each data center then misses the cache and renders pages again.
// Routine deploys keep the same version and so keep the warm cache.
export const RESPONSE_CACHE_VERSION = 2

export const RESPONSE_CACHE_NAME = `sosumi-cache-v${RESPONSE_CACHE_VERSION}`
