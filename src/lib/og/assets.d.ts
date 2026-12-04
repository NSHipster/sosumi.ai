// Wrangler links `.wasm` imports as compiled modules
// and `.ttf` imports as bytes (see the `rules` in `wrangler.jsonc`).

declare module "*.wasm" {
  const module: WebAssembly.Module
  export default module
}

declare module "*.ttf" {
  const bytes: ArrayBuffer
  export default bytes
}
