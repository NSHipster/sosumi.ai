// Renders the homepage share image to PNG.
// The `/og.png` route loads this module with a dynamic `import()`.
// Wrangler still bundles the wasm and font imports below with the Worker,
// so they load with every isolate;
// the dynamic import defers only initialization and rendering.
//
// Satori lays out the card as SVG, and resvg rasterizes the SVG to PNG.
// Workers cannot compile WebAssembly from bytes at run time,
// so both wasm files are imported as modules that Wrangler links.

import { initWasm, Resvg } from "@resvg/resvg-wasm"
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm"
import satori, { init as initSatori } from "satori/standalone"
import yogaWasm from "satori/yoga.wasm"
import interMedium from "./fonts/Inter-Medium-Latin.ttf"
import interDisplayBold from "./fonts/InterDisplay-Bold-Latin.ttf"
import { OG_IMAGE_HEIGHT, OG_IMAGE_WIDTH } from "./index"

const BACKGROUND = "#121212"
const MARK_COLOR = "#ffbb53"
const NAME_COLOR = "#eee3d7"
const TAGLINE_COLOR = "#c3a98c"

// The mark from `public/favicon.svg`.
// Source: https://www.streamlinehq.com/icons/pixel?icon=ico_girK3NdW2U5HOWO0
const MARK_PATHS = [
  "M21.72 4.575V0H10.29v1.14H5.715v1.148H2.287v8.002h-1.14v2.28H0V24h24V4.575zM5.715 22.86H1.148v-6.863h4.567zm0-8.002h-2.28V3.428h2.28zm1.148-12.57h3.427v1.14H8.003v11.43h-1.14zm3.427 2.287v10.282H9.15V4.575zm1.14 18.285H6.863v-6.863h4.567zm11.43 0H12.578v-8.003H11.43V1.14h9.143v3.435h-3.428v1.14h5.715z",
  "M19.433 15.997h1.14v1.148h-1.14zM19.433 13.717h1.14v1.14h-1.14zM17.145 17.145h2.287v1.14h-2.287zM16.005 15.997h1.14v1.148h-1.14zM16.005 13.717h1.14v1.14h-1.14zM16.005 5.715h1.14v2.287h-1.14zM14.857 8.002h1.148v2.288h-1.147zM13.717 10.29h1.14v2.28h-1.14zM13.717 2.287h1.14v1.14h-1.14zM12.578 12.57h1.14v2.287h-1.14zM8.002 18.285h2.288v2.287H8.003zM2.287 18.285h2.288v2.287H2.287z",
]

const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${MARK_PATHS.map(
  (d) => `<path fill="${MARK_COLOR}" d="${d}"/>`,
).join("")}</svg>`

// A Satori element: the same shape as a React element, without React.
interface SatoriElement {
  type: string
  props: {
    style?: Record<string, string | number>
    children?: string | SatoriElement | SatoriElement[]
    [attribute: string]: unknown
  }
}

function card(): SatoriElement {
  return {
    type: "div",
    props: {
      style: {
        width: OG_IMAGE_WIDTH,
        height: OG_IMAGE_HEIGHT,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: BACKGROUND,
      },
      children: [
        {
          type: "img",
          props: {
            src: `data:image/svg+xml;base64,${btoa(MARK_SVG)}`,
            width: 168,
            height: 168,
          },
        },
        {
          type: "div",
          props: {
            style: {
              marginTop: 40,
              fontFamily: "Inter Display",
              fontWeight: 700,
              fontSize: 128,
              lineHeight: 1,
              letterSpacing: -2,
              color: NAME_COLOR,
            },
            children: "sosumi.ai",
          },
        },
        {
          type: "div",
          props: {
            style: {
              marginTop: 28,
              fontFamily: "Inter",
              fontWeight: 500,
              fontSize: 52,
              lineHeight: 1,
              color: TAGLINE_COLOR,
            },
            children: "Apple Docs for LLMs",
          },
        },
      ],
    },
  }
}

// Satori 0.32 keeps Yoga in one private promise:
// its `init` starts the load without returning it,
// and a failed load leaves that promise rejected for the life of the isolate.
// So this module instantiates the same Yoga module first, with stub imports,
// and calls Satori's `init` only after that succeeds.
// A failed check clears `satoriReady`, so a later request tries again.
// Remaining risk: Satori's own load of the module can still fail
// after the check succeeds, for example if the isolate runs out of memory,
// and then rendering fails until the isolate is recycled.
// With a precompiled module that has just instantiated, this is very unlikely.
let satoriReady: Promise<void> | undefined

function stubImports(module: WebAssembly.Module): WebAssembly.Imports {
  const imports: Record<string, Record<string, () => void>> = {}
  for (const { module: namespace, name } of WebAssembly.Module.imports(module)) {
    imports[namespace] ??= {}
    imports[namespace][name] = () => {}
  }
  return imports
}

function initializeSatori(): Promise<void> {
  satoriReady ??= WebAssembly.instantiate(yogaWasm, stubImports(yogaWasm)).then(
    // Called at most once, because a success keeps `satoriReady`.
    () => initSatori(yogaWasm),
    (error) => {
      satoriReady = undefined
      throw error
    },
  )
  return satoriReady
}

// resvg marks itself initialized only after a successful load,
// and rejects a second `initWasm` call after that.
// Tracking it apart from Satori keeps a success when only Satori failed.
let resvgReady: Promise<void> | undefined

function initializeResvg(): Promise<void> {
  resvgReady ??= initWasm(resvgWasm).catch((error) => {
    resvgReady = undefined
    throw error
  })
  return resvgReady
}

export async function renderShareImage(): Promise<Uint8Array<ArrayBuffer>> {
  await Promise.all([initializeSatori(), initializeResvg()])

  const svg = await satori(card() as unknown as Parameters<typeof satori>[0], {
    width: OG_IMAGE_WIDTH,
    height: OG_IMAGE_HEIGHT,
    fonts: [
      { name: "Inter Display", data: interDisplayBold, weight: 700, style: "normal" },
      { name: "Inter", data: interMedium, weight: 500, style: "normal" },
    ],
  })

  const renderer = new Resvg(svg, { fitTo: { mode: "width", value: OG_IMAGE_WIDTH } })
  try {
    const image = renderer.render()
    try {
      // Copy the bytes into a plain `ArrayBuffer`, which `Response` accepts.
      return new Uint8Array(image.asPng())
    } finally {
      image.free()
    }
  } finally {
    renderer.free()
  }
}
