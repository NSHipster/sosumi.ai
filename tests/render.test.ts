/** biome-ignore-all lint/suspicious/noExplicitAny: pedantic type check */
import { describe, expect, it } from "vitest"
import { EmptyContentError } from "../src/lib/markdown"
import { renderFromJSON } from "../src/lib/reference"
import nsdataGetBytesFixture from "./fixtures/reference/nsdata-getbytes.json"
import {
  circularReferenceData,
  deeplyNestedData,
  recursiveListData,
} from "./mocks/infinite-loop-data"

describe("Render Function", () => {
  // Set a reasonable timeout for these tests
  const TIMEOUT_MS = 5000

  // A page needs content below its title, or the renderer reports it as empty.
  const body = {
    primaryContentSections: [
      {
        kind: "content",
        content: [{ type: "paragraph", inlineContent: [{ type: "text", text: "Body." }] }],
      },
    ],
  }

  describe("Front Matter Generation", () => {
    it("should generate proper YAML front matter with title from metadata", async () => {
      const data = {
        metadata: {
          title: "SwiftUI View | Apple Developer Documentation",
        },
        ...body,
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toMatch(
        /^---\ntitle: SwiftUI View\nsource: https:\/\/test\.com\ntimestamp: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n---\n\n/,
      )
    })

    it("should include description from abstract", async () => {
      const data = {
        metadata: { title: "Test Title" },
        abstract: [
          { type: "text", text: "This is the abstract description." },
          { type: "text", text: " Additional text." },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("description: This is the abstract description. Additional text.")
    })

    it("should handle missing title gracefully", async () => {
      const data = { ...body }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toMatch(
        /^---\nsource: https:\/\/test\.com\ntimestamp: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n---\n\n/,
      )
      expect(result).not.toContain("title:")
    })

    it("should mark deprecated symbols in front matter", async () => {
      const result = await renderFromJSON(
        nsdataGetBytesFixture as any,
        "https://developer.apple.com/documentation/foundation/nsdata/getbytes(_:)",
      )

      expect(result).toContain("deprecated: true")
    })
  })

  describe("Abstract rendering", () => {
    const references = {
      "doc://com.apple.SwiftData/documentation/SwiftData/ResultsSection": {
        title: "ResultsSection",
        url: "/documentation/swiftdata/resultssection",
        kind: "symbol",
      },
      "doc://com.apple.SwiftData/documentation/SwiftData/SectionedResults/sections": {
        title: "sections",
        url: "/documentation/swiftdata/sectionedresults/sections",
        kind: "symbol",
        abstract: [
          { type: "text", text: "The " },
          { type: "codeVoice", code: "ResultsSection" },
          { type: "text", text: " values." },
        ],
      },
    }
    const abstract = [
      { type: "text", text: "A " },
      { type: "codeVoice", code: "RandomAccessCollection" },
      { type: "text", text: " of " },
      {
        type: "reference",
        identifier: "doc://com.apple.SwiftData/documentation/SwiftData/ResultsSection",
      },
      { type: "text", text: " instances." },
    ]

    it("should keep code spans and references in the abstract", async () => {
      const result = await renderFromJSON(
        { metadata: { title: "SectionedResults" }, abstract, references } as any,
        "https://developer.apple.com/documentation/swiftdata/sectionedresults",
      )

      expect(result).toContain(
        "> A `RandomAccessCollection` of [ResultsSection](/documentation/swiftdata/resultssection) instances.",
      )
    })

    it("should keep code and reference titles as plain text in the description", async () => {
      const result = await renderFromJSON(
        { metadata: { title: "SectionedResults" }, abstract, references } as any,
        "https://developer.apple.com/documentation/swiftdata/sectionedresults",
      )

      expect(result).toContain(
        "description: A RandomAccessCollection of ResultsSection instances.\n",
      )
    })

    it("should keep code spans in topic abstracts", async () => {
      const result = await renderFromJSON(
        {
          metadata: { title: "SectionedResults" },
          references,
          topicSections: [
            {
              title: "Instance Properties",
              identifiers: [
                "doc://com.apple.SwiftData/documentation/SwiftData/SectionedResults/sections",
              ],
            },
          ],
        } as any,
        "https://developer.apple.com/documentation/swiftdata/sectionedresults",
      )

      expect(result).toContain(
        "- [sections](/documentation/swiftdata/sectionedresults/sections) The `ResultsSection` values.",
      )
    })
  })

  describe("Deprecation", () => {
    it("should render deprecation summary from Apple DocC JSON", async () => {
      const result = await renderFromJSON(
        nsdataGetBytesFixture as any,
        "https://developer.apple.com/documentation/foundation/nsdata/getbytes(_:)",
      )

      expect(result).toContain("> [!WARNING]")
      expect(result).toContain("> **Deprecated**")
      expect(result).toContain("buffer overruns")
      expect(result).toContain(
        "[`getBytes(_:length:)`](/documentation/foundation/nsdata/getbytes(_:length:)",
      )
    })

    it("should render platform deprecation messages when deprecationSummary is absent", async () => {
      const data = {
        metadata: {
          title: "legacyMethod()",
          platforms: [
            {
              name: "iOS",
              introducedAt: "2.0",
              deprecatedAt: "8.0",
              message: "Use modernMethod() instead.",
            },
          ],
        },
        abstract: [{ type: "text", text: "A legacy API." }],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("> **Deprecated**")
      expect(result).toContain("Use modernMethod() instead.")
    })

    it("should render a deprecation callout when only the self-reference is marked deprecated", async () => {
      const symbolId = "doc://com.example/documentation/Example/legacy()"
      const data = {
        metadata: { title: "legacy()" },
        identifier: { url: symbolId },
        references: {
          [symbolId]: { deprecated: true, title: "legacy()" },
        },
        abstract: [{ type: "text", text: "A legacy API." }],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("deprecated: true")
      expect(result).toContain("> **Deprecated**")
      expect(result).toContain("> This symbol is deprecated.")
    })
  })

  describe("Empty pages", () => {
    it("rejects a page with only a title and platforms", async () => {
      await expect(
        renderFromJSON(
          {
            metadata: { title: "Empty", platforms: [{ name: "iOS", introducedAt: "17.0" }] },
          } as any,
          "https://developer.apple.com/documentation/swift/empty",
        ),
      ).rejects.toThrow(EmptyContentError)
    })
  })

  describe("Platform availability", () => {
    it("should show a platform without a version by its name only", async () => {
      const result = await renderFromJSON(
        {
          metadata: {
            title: "autocorrectionType",
            platforms: [
              { name: "iOS", introducedAt: "2.0" },
              { name: "visionOS", beta: true },
              { name: "tvOS" },
            ],
          },
          ...body,
        } as any,
        "https://developer.apple.com/documentation/uikit/uitextinputtraits/autocorrectiontype",
      )

      expect(result).toContain("**Available on:** iOS 2.0+, visionOS Beta, tvOS\n")
      expect(result).not.toContain("undefined")
    })
  })

  describe("Breadcrumb Navigation", () => {
    it("should generate breadcrumbs for documentation URLs", async () => {
      const testCases = [
        {
          url: "https://developer.apple.com/documentation/swiftui/view",
          expected: "**Navigation:** [Swiftui](/documentation/swiftui)\n\n",
        },
        {
          url: "https://developer.apple.com/documentation/swift/array/append",
          expected:
            "**Navigation:** [Swift](/documentation/swift) › [array](/documentation/swift/array)\n\n",
        },
        {
          url: "https://developer.apple.com/documentation/foundation/nsstring/init",
          expected:
            "**Navigation:** [Foundation](/documentation/foundation) › [nsstring](/documentation/foundation/nsstring)\n\n",
        },
      ]

      for (const testCase of testCases) {
        const result = await renderFromJSON(body as any, testCase.url)
        expect(result).toContain(testCase.expected)
      }
    })

    it("should not generate breadcrumbs for short paths", async () => {
      const shortUrls = [
        "https://developer.apple.com/documentation",
        "https://developer.apple.com/documentation/swiftui",
        "https://example.com/short",
      ]

      for (const url of shortUrls) {
        const result = await renderFromJSON(body as any, url)
        expect(result).not.toContain("**Navigation:**")
      }
    })

    it("should capitalize framework names properly", async () => {
      const result = await renderFromJSON(
        body as any,
        "https://developer.apple.com/documentation/swiftui/view",
      )
      expect(result).toContain("[Swiftui](/documentation/swiftui)") // First letter capitalized
    })
  })

  describe("Objective-C pages", () => {
    const swiftVariant = {
      paths: ["/documentation/foundation/datecomponents"],
      traits: [{ interfaceLanguage: "swift" }],
    }
    const objcVariant = {
      paths: ["/documentation/foundation/nsdatecomponents"],
      traits: [{ interfaceLanguage: "occ" }],
    }

    it("should link the Swift version of an Objective-C page", async () => {
      const result = await renderFromJSON(
        {
          metadata: { title: "NSDateComponents" },
          identifier: {
            url: "doc://com.apple.foundation/documentation/Foundation/NSDateComponents",
            interfaceLanguage: "occ",
          },
          variants: [swiftVariant, objcVariant],
        } as any,
        "https://developer.apple.com/documentation/foundation/nsdatecomponents",
      )

      expect(result).toContain(
        "> [!NOTE]\n> This page documents the Objective-C API. For the Swift API, see [/documentation/foundation/datecomponents](/documentation/foundation/datecomponents).",
      )
    })

    it("should say when an Objective-C page has no Swift version", async () => {
      const result = await renderFromJSON(
        {
          metadata: { title: "era" },
          identifier: {
            url: "doc://com.apple.foundation/documentation/Foundation/NSDateComponents/era",
            interfaceLanguage: "occ",
          },
          variants: [objcVariant],
        } as any,
        "https://developer.apple.com/documentation/foundation/nsdatecomponents/era",
      )

      expect(result).toContain(
        "> This page documents the Objective-C API. Apple's documentation doesn't link a Swift version of this symbol",
      )
    })

    it("should not add a note to a Swift page", async () => {
      const result = await renderFromJSON(
        {
          metadata: { title: "DateComponents" },
          identifier: {
            url: "doc://com.apple.foundation/documentation/Foundation/DateComponents",
            interfaceLanguage: "swift",
          },
          variants: [swiftVariant, objcVariant],
          ...body,
        } as any,
        "https://developer.apple.com/documentation/foundation/datecomponents",
      )

      expect(result).not.toContain("Objective-C")
    })
  })

  describe("Declaration Rendering", () => {
    it("should render Swift declarations with proper formatting", async () => {
      const data = {
        metadata: { title: "Declaration Test" },
        primaryContentSections: [
          {
            kind: "declarations",
            declarations: [
              {
                tokens: [
                  { kind: "keyword", text: "func" },
                  { kind: "text", text: " " },
                  { kind: "identifier", text: "myFunction" },
                  { kind: "text", text: "(" },
                  { kind: "externalParam", text: "param" },
                  { kind: "text", text: ": " },
                  { kind: "typeIdentifier", text: "String" },
                  { kind: "text", text: ")" },
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("```swift\nfunc myFunction(param: String)\n```")
    })

    it("should handle multiple declarations", async () => {
      const data = {
        metadata: { title: "Multiple Declarations" },
        primaryContentSections: [
          {
            kind: "declarations",
            declarations: [
              {
                tokens: [
                  { kind: "keyword", text: "var" },
                  { kind: "text", text: " " },
                  { kind: "identifier", text: "property1" },
                  { kind: "text", text: ": String" },
                ],
              },
              {
                tokens: [
                  { kind: "keyword", text: "var" },
                  { kind: "text", text: " " },
                  { kind: "identifier", text: "property2" },
                  { kind: "text", text: ": Int" },
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("```swift\nvar property1: String\n```")
      expect(result).toContain("```swift\nvar property2: Int\n```")
    })

    it("should handle empty or malformed token arrays", async () => {
      const data = {
        metadata: { title: "Malformed Declarations" },
        primaryContentSections: [
          {
            kind: "declarations",
            declarations: [
              { tokens: [] },
              { tokens: [{ text: null }, { kind: "text" }, null] },
              { tokens: null },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toBeDefined()
      expect(result).toContain("# Malformed Declarations")
    })
  })

  describe("Aside/Callout Mapping", () => {
    it("should map aside styles to proper GitHub callouts", async () => {
      const asideStyles = [
        { style: "warning", expected: "[!WARNING]" },
        { style: "important", expected: "[!IMPORTANT]" },
        { style: "caution", expected: "[!CAUTION]" },
        { style: "tip", expected: "[!TIP]" },
        { style: "deprecated", expected: "[!WARNING]" },
        { style: "note", expected: "[!NOTE]" },
        { style: "unknown", expected: "[!NOTE]" },
      ]

      for (const test of asideStyles) {
        const data = {
          metadata: { title: `${test.style} Test` },
          primaryContentSections: [
            {
              kind: "content",
              content: [
                {
                  type: "aside",
                  style: test.style,
                  content: [
                    {
                      type: "paragraph",
                      inlineContent: [{ type: "text", text: `This is a ${test.style} aside.` }],
                    },
                  ],
                },
              ],
            },
          ],
        }

        const result = await renderFromJSON(data as any, "https://test.com")
        expect(result).toContain(`> ${test.expected}`)
        if (test.style === "deprecated") {
          expect(result).toContain("> **Deprecated**")
        }
        expect(result).toContain(`> This is a ${test.style} aside.`)
      }
    })

    it("should handle aside without style (default to note)", async () => {
      const data = {
        metadata: { title: "Default Aside" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "aside",
                content: [
                  {
                    type: "paragraph",
                    inlineContent: [{ type: "text", text: "Default aside content." }],
                  },
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("> [!NOTE]")
      expect(result).toContain("> Default aside content.")
    })
  })

  describe("Table rendering", () => {
    it("should render tables with header row and body rows", async () => {
      const data = {
        metadata: { title: "Import Options" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "table",
                header: "row",
                rows: [
                  [
                    [{ type: "paragraph", inlineContent: [{ type: "text", text: "Attributes" }] }],
                    [{ type: "paragraph", inlineContent: [{ type: "text", text: "Description" }] }],
                  ],
                  [
                    [
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "codeVoice", code: "key" }],
                      },
                    ],
                    [
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "text", text: "The value for the import option." }],
                      },
                    ],
                  ],
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("| Attributes | Description |")
      expect(result).toContain("| --- | --- |")
      expect(result).toContain("| `key` | The value for the import option. |")
    })
  })

  describe("List rendering", () => {
    it("should indent nested unordered lists under their parent item", async () => {
      const data = {
        metadata: { title: "Nested List" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "unorderedList",
                items: [
                  {
                    content: [
                      {
                        type: "paragraph",
                        inlineContent: [
                          {
                            type: "text",
                            text: "This release removes support for the following deprecated ",
                          },
                          { type: "codeVoice", code: "NSPersistentStore" },
                          { type: "text", text: " option keys:" },
                        ],
                      },
                      {
                        type: "unorderedList",
                        items: [
                          {
                            content: [
                              {
                                type: "paragraph",
                                inlineContent: [
                                  {
                                    type: "codeVoice",
                                    code: "NSPersistentStoreUbiquitousContentNameKey",
                                  },
                                ],
                              },
                            ],
                          },
                          {
                            content: [
                              {
                                type: "paragraph",
                                inlineContent: [
                                  {
                                    type: "codeVoice",
                                    code: "NSPersistentStoreUbiquitousContentURLKey",
                                  },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        references: {},
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(
        [
          "- This release removes support for the following deprecated `NSPersistentStore` option keys:",
          "  - `NSPersistentStoreUbiquitousContentNameKey`",
          "  - `NSPersistentStoreUbiquitousContentURLKey`",
        ].join("\n"),
      )
    })

    it("should preserve paragraph breaks inside list items", async () => {
      const data = {
        metadata: { title: "Multi-paragraph List Item" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "unorderedList",
                items: [
                  {
                    content: [
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "text", text: "First paragraph." }],
                      },
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "text", text: "Second paragraph." }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        references: {},
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("- First paragraph.\n\n  Second paragraph.")
    })

    it("should indent nested content under ordered list markers", async () => {
      const data = {
        metadata: { title: "Ordered Nested List" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "orderedList",
                items: [
                  {
                    content: [
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "text", text: "First paragraph." }],
                      },
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "text", text: "Second paragraph." }],
                      },
                      {
                        type: "unorderedList",
                        items: [
                          {
                            content: [
                              {
                                type: "paragraph",
                                inlineContent: [{ type: "text", text: "Nested item" }],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        references: {},
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(
        ["1. First paragraph.", "", "   Second paragraph.", "   - Nested item"].join("\n"),
      )
    })
  })

  describe("Tab navigator rendering", () => {
    const tabNavigatorData = {
      metadata: { title: "NSBackgroundActivityScheduler" },
      primaryContentSections: [
        {
          kind: "content",
          content: [
            {
              type: "tabNavigator",
              tabs: [
                {
                  title: "Swift",
                  content: [
                    {
                      type: "codeListing",
                      syntax: "swift",
                      code: [
                        'let activity = NSBackgroundActivityScheduler(identifier: "com.example.app")',
                      ],
                    },
                  ],
                },
                {
                  title: "Objective-C",
                  content: [
                    {
                      type: "codeListing",
                      syntax: "objc",
                      code: [
                        'NSBackgroundActivityScheduler *activity = [[NSBackgroundActivityScheduler alloc] initWithIdentifier:@"com.example.app"];',
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }

    it("should render only Swift code by default (no language specified)", async () => {
      const result = await renderFromJSON(tabNavigatorData as any, "https://test.com")
      expect(result).not.toContain("**Swift**")
      expect(result).toContain("```swift")
      expect(result).toContain(
        'let activity = NSBackgroundActivityScheduler(identifier: "com.example.app")',
      )
      expect(result).not.toContain("**Objective-C**")
      expect(result).not.toContain("```objc")
      expect(result).not.toContain("NSBackgroundActivityScheduler *activity")
    })

    it("renders all tabs with labels when tabs are not language tabs", async () => {
      const data = {
        metadata: { title: "Example" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "tabNavigator",
                tabs: [
                  {
                    title: "iOS",
                    content: [
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "text", text: "iOS-specific note." }],
                      },
                    ],
                  },
                  {
                    title: "macOS",
                    content: [
                      {
                        type: "paragraph",
                        inlineContent: [{ type: "text", text: "macOS-specific note." }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }
      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("**iOS**")
      expect(result).toContain("iOS-specific note.")
      expect(result).toContain("**macOS**")
      expect(result).toContain("macOS-specific note.")
    })

    it("does not filter when a Swift tab is mixed with non-language tabs", async () => {
      const data = {
        metadata: { title: "Example" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "tabNavigator",
                tabs: [
                  {
                    title: "Swift",
                    content: [{ type: "codeListing", syntax: "swift", code: ["let x = 1"] }],
                  },
                  {
                    title: "iOS",
                    content: [
                      { type: "paragraph", inlineContent: [{ type: "text", text: "iOS note." }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }
      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("**Swift**")
      expect(result).toContain("```swift\nlet x = 1")
      expect(result).toContain("**iOS**")
      expect(result).toContain("iOS note.")
    })

    it("renders all tabs with labels when no Swift tab exists", async () => {
      const data = {
        metadata: { title: "Example" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "tabNavigator",
                tabs: [
                  {
                    title: "Objective-C",
                    content: [
                      {
                        type: "codeListing",
                        syntax: "occ",
                        code: ["@interface Foo : NSObject"],
                      },
                    ],
                  },
                  {
                    title: "C",
                    content: [
                      {
                        type: "codeListing",
                        syntax: "c",
                        code: ["struct Foo;"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }
      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("**Objective-C**")
      expect(result).toContain("```objc\n@interface Foo : NSObject")
      expect(result).toContain("**C**")
      expect(result).toContain("```c\nstruct Foo;")
    })
  })

  describe("Code listing fence normalization", () => {
    it("normalizes DocC's 'occ' syntax to 'objc' for Markdown highlighters", async () => {
      const data = {
        metadata: { title: "Example" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "codeListing",
                syntax: "occ",
                code: ["@property NSArray<NSDate *> *dates;"],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("```objc")
      expect(result).not.toContain("```occ\n")
    })

    it("passes through other syntax values unchanged", async () => {
      const data = {
        metadata: { title: "Example" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "codeListing",
                syntax: "swift",
                code: ["let x = 1"],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("```swift")
    })

    it("preserves alternating Swift and Obj-C code listings on bilingual article pages", async () => {
      const data = {
        metadata: { title: "Using Lightweight Generics" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "codeListing",
                syntax: "occ",
                code: ["@property NSArray<NSDate *> *dates;"],
              },
              {
                type: "codeListing",
                syntax: "swift",
                code: ["var dates: [Date]"],
              },
              {
                type: "codeListing",
                syntax: "occ",
                code: ["@interface List<T: id<NSCopying>> : NSObject"],
              },
              {
                type: "codeListing",
                syntax: "swift",
                code: ["class List<T: NSCopying> : NSObject"],
              },
            ],
          },
        ],
      }
      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("```objc\n@property NSArray<NSDate *> *dates;")
      expect(result).toContain("```swift\nvar dates: [Date]")
      expect(result).toContain("```objc\n@interface List")
      expect(result).toContain("```swift\nclass List")
      expect(result).not.toContain("```occ")
    })

    it("retains both Swift and Obj-C listings in bilingual articles (plain codeListings are not filtered)", async () => {
      const data = {
        metadata: { title: "Using Lightweight Generics" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "codeListing",
                syntax: "occ",
                code: ["@property NSArray<NSDate *> *dates;"],
              },
              {
                type: "codeListing",
                syntax: "swift",
                code: ["var dates: [Date]"],
              },
            ],
          },
        ],
      }
      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("```objc\n@property NSArray<NSDate *> *dates;")
      expect(result).toContain("```swift\nvar dates: [Date]")
    })
  })

  describe("Properties rendering", () => {
    it("should render primaryContentSections with kind properties", async () => {
      const data = {
        metadata: { title: "Songs.Attributes" },
        primaryContentSections: [
          {
            kind: "properties",
            items: [
              {
                name: "audioVariants",
                required: false,
                type: [{ kind: "text", text: "[string]" }],
                attributes: [
                  {
                    kind: "allowedValues",
                    values: [
                      "dolby-atmos",
                      "dolby-audio",
                      "hi-res-lossless",
                      "lossless",
                      "lossy-stereo",
                    ],
                  },
                ],
                content: [
                  {
                    type: "paragraph",
                    inlineContent: [
                      { type: "strong", inlineContent: [{ type: "text", text: "(Extended)" }] },
                      { type: "text", text: " Indicates the specific audio variant for a song." },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("## Properties")
      expect(result).toContain("### `audioVariants` *([string], optional)*")
      expect(result).toContain("**(Extended)** Indicates the specific audio variant for a song.")
      expect(result).toContain(
        "Possible Values: `dolby-atmos`, `dolby-audio`, `hi-res-lossless`, `lossless`, `lossy-stereo`",
      )
    })
  })

  describe("Possible values primary section", () => {
    it("should render kind possibleValues as ## Possible Values with headings and inline links", async () => {
      const data = {
        metadata: { title: "AppVersionState" },
        primaryContentSections: [
          {
            kind: "possibleValues",
            values: [
              {
                name: "READY_FOR_SALE",
                content: [
                  {
                    type: "paragraph",
                    inlineContent: [
                      { type: "text", text: "The version is " },
                      {
                        type: "reference",
                        identifier:
                          "doc://com.apple.appstoreconnectapi/documentation/AppStoreConnectAPI/AppVersionState/ready-for-sale",
                        title: "ready for sale",
                      },
                      { type: "text", text: "." },
                    ],
                  },
                ],
              },
              {
                name: "PENDING",
                content: [
                  {
                    type: "paragraph",
                    inlineContent: [{ type: "codeVoice", code: "pending" }],
                  },
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("## Possible Values")
      expect(result).toContain("### `READY_FOR_SALE`")
      expect(result).toContain("### `PENDING`")
      expect(result).toContain("The version is ")
      expect(result).toContain(
        "[ready for sale](/documentation/AppStoreConnectAPI/AppVersionState/ready-for-sale)",
      )
      expect(result).toContain("`pending`")
    })
  })

  describe("Inline image rendering", () => {
    it("should render inline image with alt and URL from reference", async () => {
      const data = {
        metadata: { title: "Image Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  { type: "text", text: "See figure: " },
                  { type: "image", identifier: "media-123" },
                ],
              },
            ],
          },
        ],
        references: {
          "media-123": {
            type: "image",
            identifier: "media-123",
            alt: "Screenshot showing the timeline.",
            variants: [
              {
                traits: ["2x", "light"],
                url: "https://docs-assets.developer.apple.com/published/media-123%402x.png",
              },
            ],
          } as any,
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(
        "![Screenshot showing the timeline.](https://docs-assets.developer.apple.com/published/media-123%402x.png)",
      )
    })

    it("should render image with empty alt when alt is missing", async () => {
      const data = {
        metadata: { title: "Image Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [{ type: "image", identifier: "media-no-alt" }],
              },
            ],
          },
        ],
        references: {
          "media-no-alt": {
            type: "image",
            identifier: "media-no-alt",
            variants: [{ url: "https://example.com/diagram.png" }],
          } as any,
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("![](https://example.com/diagram.png)")
    })

    it("should output nothing when image reference is missing", async () => {
      const data = {
        metadata: { title: "Image Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  { type: "text", text: "Before " },
                  { type: "image", identifier: "media-missing" },
                  { type: "text", text: " after." },
                ],
              },
            ],
          },
        ],
        references: {},
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("Before  after.")
      expect(result).not.toMatch(/!\[.*\]\(.*\)/)
    })

    it("should output nothing when image reference has no variants URL", async () => {
      const data = {
        metadata: { title: "Image Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  { type: "text", text: "Before" },
                  { type: "image", identifier: "media-no-url" },
                ],
              },
            ],
          },
        ],
        references: {
          "media-no-url": {
            type: "image",
            identifier: "media-no-url",
            alt: "Missing URL",
            variants: [],
          } as any,
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).not.toMatch(/!\[.*\]\(https?:\/\//)
    })
  })

  describe("URL Conversion", () => {
    it("should convert SwiftUI doc identifiers to proper URLs", async () => {
      const data = {
        metadata: { title: "URL Conversion Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "reference",
                    identifier: "doc://com.apple.SwiftUI/documentation/SwiftUI/View",
                    title: "View",
                  },
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("[View](/documentation/SwiftUI/View)")
    })

    it("should handle other Apple framework identifiers", async () => {
      const identifiers = [
        {
          id: "doc://com.apple.Foundation/documentation/Foundation/NSString",
          expected: "/documentation/Foundation/NSString",
        },
        {
          id: "doc://com.apple.Swift/documentation/Swift/Array",
          expected: "/documentation/Swift/Array",
        },
        {
          id: "doc://com.apple.UIKit/documentation/UIKit/UIView",
          expected: "/documentation/UIKit/UIView",
        },
      ]

      for (const test of identifiers) {
        const data = {
          metadata: { title: "Identifier Test" },
          primaryContentSections: [
            {
              kind: "content",
              content: [
                {
                  type: "paragraph",
                  inlineContent: [
                    {
                      type: "reference",
                      identifier: test.id,
                      title: "Test Reference",
                    },
                  ],
                },
              ],
            },
          ],
        }

        const result = await renderFromJSON(data as any, "https://test.com")
        expect(result).toContain(`[Test Reference](${test.expected})`)
      }
    })

    it("should use reference URL when available", async () => {
      const data = {
        metadata: { title: "Reference URL Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "reference",
                    identifier: "doc://test/ref",
                    title: "Test Reference",
                  },
                ],
              },
            ],
          },
        ],
        references: {
          "doc://test/ref": {
            title: "Reference Title",
            url: "https://custom.url/path",
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("[Test Reference](https://custom.url/path)")
    })

    it("should fallback to identifier when no reference URL available", async () => {
      const data = {
        metadata: { title: "Fallback Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "reference",
                    identifier: "unknown://identifier/format",
                    title: "Unknown Reference",
                  },
                ],
              },
            ],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain("[Unknown Reference](unknown://identifier/format)")
    })

    it("should use the reference title for inline links without an inline title", async () => {
      const url = "https://github.com/apple/foundation-models-utilities"
      const data = {
        metadata: { title: "Workaround Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  { type: "text", text: "Import the " },
                  { type: "reference", identifier: url },
                  { type: "text", text: " package." },
                ],
              },
            ],
          },
        ],
        references: {
          [url]: {
            type: "link",
            title: "Foundation Models framework utilities",
            url,
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(`[Foundation Models framework utilities](${url})`)
      expect(result).not.toContain("[foundation-models]")
    })

    it("should preserve code spans in inline link text via titleInlineContent", async () => {
      const url =
        "https://developer.apple.com/documentation/storekit/transaction/revocationtype-swift.property"
      const data = {
        metadata: { title: "Release Notes" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  { type: "text", text: "New fields " },
                  { type: "reference", identifier: url },
                  { type: "text", text: " have been added." },
                ],
              },
            ],
          },
        ],
        references: {
          [url]: {
            type: "link",
            title: "revocationType",
            titleInlineContent: [{ type: "codeVoice", code: "revocationType" }],
            url,
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(`[\`revocationType\`](${url})`)
    })

    it("should backtick inline symbol links that lack titleInlineContent", async () => {
      const id =
        "doc://com.apple.documentation/documentation/Metal/MTLAccelerationStructure/gpuResourceID"
      const url = "/documentation/Metal/MTLAccelerationStructure/gpuResourceID"
      const data = {
        metadata: { title: "Release Notes" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  { type: "text", text: "Use " },
                  { type: "reference", identifier: id },
                  { type: "text", text: " instead." },
                ],
              },
            ],
          },
        ],
        references: {
          [id]: {
            type: "topic",
            kind: "symbol",
            role: "symbol",
            title: "gpuResourceID",
            url,
            identifier: id,
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(`[\`gpuResourceID\`](${url})`)
    })

    it("should not backtick collection references", async () => {
      const id = "doc://com.apple.documentation/documentation/StoreKit"
      const url = "/documentation/StoreKit"
      const data = {
        metadata: { title: "Release Notes" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  { type: "text", text: "See " },
                  { type: "reference", identifier: id },
                  { type: "text", text: "." },
                ],
              },
            ],
          },
        ],
        references: {
          [id]: {
            type: "topic",
            kind: "symbol",
            role: "collection",
            title: "StoreKit",
            url,
            identifier: id,
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(`[StoreKit](${url})`)
      expect(result).not.toContain("[`StoreKit`]")
    })

    it("should backtick symbol links in topic sections", async () => {
      const id = "doc://test/HStack"
      const url = "/documentation/SwiftUI/HStack"
      const data = {
        metadata: { title: "SwiftUI" },
        topicSections: [
          {
            title: "Containers",
            identifiers: [id],
          },
        ],
        references: {
          [id]: {
            type: "topic",
            kind: "symbol",
            role: "symbol",
            title: "HStack",
            url,
            identifier: id,
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")
      expect(result).toContain(`- [\`HStack\`](${url})`)
    })
  })

  describe("Title Extraction from Identifiers", () => {
    it("should extract readable titles from method signatures", async () => {
      const methodIdentifiers = [
        {
          id: "doc://test/init(exactly:)-63925",
          expectedTitle: "init(exactly:)",
        },
        {
          id: "doc://test/append(_:)-1234",
          expectedTitle: "append(_:)",
        },
        {
          id: "doc://test/forEach(perform:)-abcd",
          expectedTitle: "forEach(perform:)",
        },
      ]

      for (const test of methodIdentifiers) {
        const data = {
          metadata: { title: "Title Extraction Test" },
          topicSections: [
            {
              title: "Methods",
              identifiers: [test.id],
            },
          ],
        }

        const result = await renderFromJSON(data as any, "https://test.com")
        expect(result).toContain(`[${test.expectedTitle}]`)
      }
    })

    it("should convert camelCase identifiers to readable format", async () => {
      const camelCaseIdentifiers = [
        {
          id: "doc://test/somePropertyName",
          expectedTitle: "some Property Name",
        },
        {
          id: "doc://test/anotherMethodName",
          expectedTitle: "another Method Name",
        },
        {
          id: "doc://test/XMLHttpRequest",
          expectedTitle: "XMLHttp Request",
        },
      ]

      for (const test of camelCaseIdentifiers) {
        const data = {
          metadata: { title: "CamelCase Test" },
          topicSections: [
            {
              title: "Properties",
              identifiers: [test.id],
            },
          ],
        }

        const result = await renderFromJSON(data as any, "https://test.com")
        expect(result).toContain(`[${test.expectedTitle}]`)
      }
    })

    it("should preserve method signatures with parentheses", async () => {
      const methodSignatures = [
        "init()",
        "init(from:)",
        "append(_:)",
        "forEach(perform:)",
        "reduce(_:_:)",
      ]

      for (const signature of methodSignatures) {
        const data = {
          metadata: { title: "Method Signature Test" },
          topicSections: [
            {
              title: "Methods",
              identifiers: [`doc://test/${signature}`],
            },
          ],
        }

        const result = await renderFromJSON(data as any, "https://test.com")
        expect(result).toContain(`[${signature}]`)
      }
    })

    it("should handle disambiguation suffixes correctly", async () => {
      const disambiguationIdentifiers = [
        {
          id: "doc://test/body-8kl5o",
          expectedTitle: "body",
        },
        {
          id: "doc://test/someProperty-abc123",
          expectedTitle: "some Property",
        },
        {
          id: "doc://test/myMethod-xyz789",
          expectedTitle: "my Method",
        },
        {
          id: "doc://test/init(exactly:)-63925",
          expectedTitle: "init(exactly:)",
        },
      ]

      for (const test of disambiguationIdentifiers) {
        const data = {
          metadata: { title: "Disambiguation Test" },
          topicSections: [
            {
              title: "Properties",
              identifiers: [test.id],
            },
          ],
        }

        const result = await renderFromJSON(data as any, "https://test.com")
        expect(result).toContain(`[${test.expectedTitle}]`)
      }
    })
  })

  describe("Topic Sections", () => {
    it("should render topic sections that have no title", async () => {
      const data = {
        metadata: { title: "Migration Guide" },
        topicSections: [
          {
            identifiers: ["doc://test/DataRaceSafety", "doc://test/MigrationStrategy"],
          },
          {
            title: "Swift Concurrency in Depth",
            identifiers: ["doc://test/RuntimeBehavior"],
          },
        ],
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("[Data Race Safety]")
      expect(result).toContain("[Migration Strategy]")
      expect(result).toContain("## Swift Concurrency in Depth")
      expect(result).toContain("[Runtime Behavior]")
    })
  })

  describe("Relationships", () => {
    it("should render the conditions of a conditional conformance", async () => {
      const data = {
        metadata: { title: "LanguageModelSession.SessionProperty" },
        relationshipsSections: [
          {
            title: "Conforms To",
            type: "conformsTo",
            kind: "relationships",
            identifiers: ["doc://test/Sendable", "doc://test/SendableMetatype"],
          },
        ],
        references: {
          "doc://test/Sendable": {
            type: "topic",
            role: "symbol",
            title: "Sendable",
            url: "/documentation/swift/sendable",
            conformance: {
              conformancePrefix: [{ type: "text", text: "Conforms when" }],
              constraints: [
                { type: "codeVoice", code: "Value" },
                { type: "text", text: " conforms to " },
                { type: "codeVoice", code: "Sendable" },
                { type: "text", text: "." },
              ],
              availabilityPrefix: [{ type: "text", text: "Available when" }],
            },
          },
          "doc://test/SendableMetatype": {
            type: "topic",
            role: "symbol",
            title: "SendableMetatype",
            url: "/documentation/swift/sendablemetatype",
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain(
        "- [`Sendable`](/documentation/swift/sendable) Conforms when `Value` conforms to `Sendable`.\n",
      )
      expect(result).toContain("- [`SendableMetatype`](/documentation/swift/sendablemetatype)\n")
    })

    it("should render the conditions of conditionally available members", async () => {
      const condition = {
        conformancePrefix: [{ type: "text", text: "Conforms when" }],
        constraints: [
          { type: "codeVoice", code: "Element" },
          { type: "text", text: " conforms to " },
          { type: "codeVoice", code: "Hashable" },
          { type: "text", text: "." },
        ],
        availabilityPrefix: [{ type: "text", text: "Available when" }],
      }
      const data = {
        metadata: { title: "Array" },
        topicSections: [
          {
            title: "Hashing",
            identifiers: ["doc://test/hash(into:)", "doc://test/count"],
          },
        ],
        seeAlsoSections: [
          {
            title: "Related",
            identifiers: ["doc://test/hashValue"],
          },
        ],
        references: {
          "doc://test/hash(into:)": {
            type: "topic",
            role: "symbol",
            title: "hash(into:)",
            url: "/documentation/swift/array/hash(into:)",
            abstract: [{ type: "text", text: "Hashes the essential components of this value." }],
            conformance: condition,
          },
          "doc://test/count": {
            type: "topic",
            role: "symbol",
            title: "count",
            url: "/documentation/swift/array/count",
            abstract: [{ type: "text", text: "The number of elements in the array." }],
          },
          "doc://test/hashValue": {
            type: "topic",
            role: "symbol",
            title: "hashValue",
            url: "/documentation/swift/array/hashvalue",
            conformance: condition,
          },
        },
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain(
        "- [`hash(into:)`](/documentation/swift/array/hash(into:)) Hashes the essential components of this value. Available when `Element` conforms to `Hashable`.\n",
      )
      expect(result).toContain(
        "- [`count`](/documentation/swift/array/count) The number of elements in the array.\n",
      )
      expect(result).toContain(
        "- [`hashValue`](/documentation/swift/array/hashvalue) Available when `Element` conforms to `Hashable`.\n",
      )
    })
  })

  describe("Platform Information Rendering", () => {
    it("should render platform availability information", async () => {
      const data = {
        metadata: {
          title: "Platform Test",
          platforms: [
            { name: "iOS", introducedAt: "14.0" },
            { name: "macOS", introducedAt: "11.0", beta: true },
            { name: "watchOS", introducedAt: "7.0" },
          ],
        },
        ...body,
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("**Available on:** iOS 14.0+, macOS 11.0+ Beta, watchOS 7.0+")
    })

    it("should handle single platform", async () => {
      const data = {
        metadata: {
          title: "Single Platform Test",
          platforms: [{ name: "iOS", introducedAt: "15.0" }],
        },
        ...body,
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("**Available on:** iOS 15.0+")
    })

    it("should handle platforms without beta flag", async () => {
      const data = {
        metadata: {
          title: "Platform Without Flag Test",
          platforms: [{ name: "iOS", introducedAt: "13.0", beta: false }],
        },
        ...body,
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).toContain("**Available on:** iOS 13.0+")
      expect(result).not.toContain(" Beta")
    })
  })

  describe("renderFromJSON", () => {
    it(
      "should handle circular references without infinite loop",
      async () => {
        const startTime = Date.now()

        const result = await renderFromJSON(circularReferenceData as any, "https://test.com")

        const elapsedTime = Date.now() - startTime

        // Should complete within reasonable time
        expect(elapsedTime).toBeLessThan(TIMEOUT_MS)
        expect(result).toContain("Test Circular Reference")
        expect(result).toContain("Reference 1")
        expect(result).toContain("Reference 2")
      },
      TIMEOUT_MS,
    )

    it(
      "should handle deeply nested inline content without stack overflow",
      async () => {
        const startTime = Date.now()

        const result = await renderFromJSON(deeplyNestedData as any, "https://test.com")

        const elapsedTime = Date.now() - startTime

        expect(elapsedTime).toBeLessThan(TIMEOUT_MS)
        expect(result).toContain("Test Deep Nesting")
        expect(result).toContain("Very deeply nested text")
        // Should have proper markdown formatting
        expect(result).toContain("***")
      },
      TIMEOUT_MS,
    )

    it(
      "should handle recursive list structures",
      async () => {
        const startTime = Date.now()

        const result = await renderFromJSON(recursiveListData as any, "https://test.com")

        const elapsedTime = Date.now() - startTime

        expect(elapsedTime).toBeLessThan(TIMEOUT_MS)
        expect(result).toContain("Test Recursive Lists")
        expect(result).toContain("Item 1 with")
        expect(result).toContain("Recursive Reference")
      },
      TIMEOUT_MS,
    )
  })

  describe("Performance tests", () => {
    it("should complete complex rendering within reasonable time", async () => {
      // Create a more complex document structure
      const complexData = {
        metadata: {
          title: "Complex Document",
          roleHeading: "Framework",
        },
        primaryContentSections: [
          {
            kind: "content",
            content: Array.from({ length: 50 }, (_, i) => ({
              type: "paragraph",
              inlineContent: [
                {
                  type: "text",
                  text: `Paragraph ${i} with `,
                },
                {
                  type: "reference",
                  identifier: `doc://test/ref${i}`,
                  title: `Reference ${i}`,
                },
                {
                  type: "emphasis",
                  inlineContent: [
                    {
                      type: "strong",
                      inlineContent: [
                        {
                          type: "text",
                          text: "nested content",
                        },
                      ],
                    },
                  ],
                },
              ],
            })),
          },
        ],
        references: Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [
            `doc://test/ref${i}`,
            {
              title: `Reference ${i}`,
              url: `/test/ref${i}`,
            },
          ]),
        ),
      }

      const startTime = Date.now()

      const result = await renderFromJSON(complexData as any, "https://test.com")

      const elapsedTime = Date.now() - startTime

      // Should complete within 2 seconds even for complex documents
      expect(elapsedTime).toBeLessThan(2000)
      expect(result).toContain("Complex Document")
      expect(result.split("Paragraph").length).toBeGreaterThan(45) // Most paragraphs should be rendered
    })
  })

  describe("Edge cases that could cause infinite loops", () => {
    it("should handle self-referencing emphasis/strong tags", async () => {
      const problematicData = {
        metadata: { title: "Self Reference Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "emphasis",
                    inlineContent: [
                      {
                        type: "strong",
                        inlineContent: [
                          {
                            type: "emphasis", // Nested emphasis could cause issues
                            inlineContent: [
                              {
                                type: "text",
                                text: "deeply nested",
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        references: {},
      }

      const startTime = Date.now()
      const result = await renderFromJSON(problematicData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(1000)
      expect(result).toContain("deeply nested")
      expect(result).toContain("***") // Should have proper markdown formatting
    })

    it("should handle references that point to non-existent entries", async () => {
      const missingRefData = {
        metadata: { title: "Missing Reference Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "reference",
                    identifier: "doc://test/nonexistent",
                    title: "Missing Reference",
                  },
                ],
              },
            ],
          },
        ],
        references: {}, // Empty references - the reference doesn't exist
      }

      const startTime = Date.now()
      const result = await renderFromJSON(missingRefData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(1000)
      expect(result).toContain("Missing Reference")
    })
  })

  describe("Recursion Protection and Depth Limiting", () => {
    it("should keep rendering inline content inside deeply nested blocks", async () => {
      // Block nesting past the inline limit must not exhaust the inline budget,
      // which is counted separately.
      const nestBlocks = (depth: number): any => {
        const paragraph = {
          type: "paragraph",
          inlineContent: [{ type: "text", text: `Level ${depth} text` }],
        }
        if (depth <= 0) {
          return { content: [paragraph] }
        }
        return {
          content: [paragraph, { type: "unorderedList", items: [nestBlocks(depth - 1)] }],
        }
      }

      const data = {
        metadata: { title: "Deep Blocks" },
        primaryContentSections: [
          {
            kind: "content",
            content: [{ type: "unorderedList", items: [nestBlocks(30)] }],
          },
        ],
        references: {},
      }

      const result = await renderFromJSON(data as any, "https://test.com")

      expect(result).not.toContain("[Inline content too deeply nested]")
      expect(result).toContain("Level 0 text")
      expect(result).toContain("Level 30 text")
    })

    it("should prevent infinite loops with extremely deep content nesting", async () => {
      // Create extremely deep nesting that would cause stack overflow without protection
      const createExtremelyDeepContent = (depth: number): any => {
        if (depth <= 0) {
          return {
            type: "paragraph",
            inlineContent: [
              {
                type: "text",
                text: "Bottom of the rabbit hole",
              },
            ],
          }
        }

        return {
          type: "aside",
          style: "note",
          content: [createExtremelyDeepContent(depth - 1)],
        }
      }

      const extremeData = {
        metadata: { title: "Extreme Depth Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [createExtremelyDeepContent(100)], // 100 levels deep
          },
        ],
        references: {},
      }

      const startTime = Date.now()
      const result = await renderFromJSON(extremeData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      // Should complete quickly due to depth limiting
      expect(elapsedTime).toBeLessThan(1000)
      expect(result).toContain("Extreme Depth Test")
      // Should contain the depth limiting message
      expect(result).toContain("[Content too deeply nested]")
    })

    it("should prevent infinite loops with extremely deep inline content nesting", async () => {
      // Create extremely deep inline content nesting
      const createExtremelyDeepInline = (depth: number): any => {
        if (depth <= 0) {
          return {
            type: "text",
            text: "Deep inline text",
          }
        }

        return {
          type: depth % 2 === 0 ? "emphasis" : "strong",
          inlineContent: [createExtremelyDeepInline(depth - 1)],
        }
      }

      const extremeInlineData = {
        metadata: { title: "Extreme Inline Depth Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [createExtremelyDeepInline(50)], // 50 levels deep
              },
            ],
          },
        ],
        references: {},
      }

      const startTime = Date.now()
      const result = await renderFromJSON(extremeInlineData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      // Should complete quickly due to depth limiting
      expect(elapsedTime).toBeLessThan(1000)
      expect(result).toContain("Extreme Inline Depth Test")
      // Should contain the depth limiting message
      expect(result).toContain("[Inline content too deeply nested]")
    })

    it("should handle mixed deep nesting scenarios", async () => {
      // Create a scenario with both deep content and deep inline nesting
      const mixedDeepData = {
        metadata: { title: "Mixed Deep Nesting Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: Array.from({ length: 30 }, (_, i) => ({
              type: "unorderedList",
              items: [
                {
                  content: [
                    {
                      type: "paragraph",
                      inlineContent: Array.from({ length: 15 }, (_, j) => ({
                        type: j % 2 === 0 ? "emphasis" : "strong",
                        inlineContent: [
                          {
                            type: "text",
                            text: `Level ${i}-${j}`,
                          },
                        ],
                      })),
                    },
                  ],
                },
              ],
            })),
          },
        ],
        references: {},
      }

      const startTime = Date.now()
      const result = await renderFromJSON(mixedDeepData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      // Should complete within reasonable time
      expect(elapsedTime).toBeLessThan(3000)
      expect(result).toContain("Mixed Deep Nesting Test")
      // Should render at least some content before hitting limits
      expect(result.split("Level").length).toBeGreaterThan(10)
    })

    it("should handle circular-like structures gracefully", async () => {
      // Create a structure that could potentially cause infinite loops
      const circularLikeData = {
        metadata: { title: "Circular-like Structure Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "aside",
                style: "note",
                content: [
                  {
                    type: "unorderedList",
                    items: [
                      {
                        content: [
                          {
                            type: "aside",
                            style: "warning",
                            content: [
                              {
                                type: "paragraph",
                                inlineContent: [
                                  {
                                    type: "emphasis",
                                    inlineContent: [
                                      {
                                        type: "strong",
                                        inlineContent: [
                                          {
                                            type: "emphasis",
                                            inlineContent: [
                                              {
                                                type: "text",
                                                text: "Deeply nested content that could cause issues",
                                              },
                                            ],
                                          },
                                        ],
                                      },
                                    ],
                                  },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        references: {},
      }

      const startTime = Date.now()
      const result = await renderFromJSON(circularLikeData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(2000)
      expect(result).toContain("Circular-like Structure Test")
      expect(result).toContain("Deeply nested content")
    })
  })

  describe("Extreme Nesting Stress Tests", () => {
    it("should handle very deep nesting without stack overflow", async () => {
      // Create data with very deep nesting that could cause stack overflow
      const createDeepNesting = (depth: number): any => {
        if (depth <= 0) {
          return {
            type: "text",
            text: "Deep text",
          }
        }

        return {
          type: depth % 2 === 0 ? "emphasis" : "strong",
          inlineContent: [createDeepNesting(depth - 1)],
        }
      }

      const extremeData = {
        metadata: { title: "Extreme Nesting Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [createDeepNesting(100)], // 100 levels deep
              },
            ],
          },
        ],
        references: {},
      }

      const startTime = Date.now()
      const result = await renderFromJSON(extremeData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(2000) // Should complete within 2 seconds
      // Should contain the depth limiting message instead of the deep text
      expect(result).toContain("[Inline content too deeply nested]")
    })
  })

  describe("Malformed Content and Edge Cases", () => {
    it("should handle malformed inlineContent that could cause infinite loops", async () => {
      // Simulate malformed data that might come from Apple's API
      const malformedData = {
        metadata: { title: "Malformed Content Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "emphasis",
                    inlineContent: [
                      {
                        type: "strong",
                        inlineContent: [
                          {
                            type: "emphasis",
                            inlineContent: [
                              {
                                type: "emphasis", // Multiple nested emphasis
                                inlineContent: [
                                  {
                                    type: "text",
                                    text: "nested text",
                                  },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        references: {},
      }

      const startTime = Date.now()
      const result = await renderFromJSON(malformedData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(5000)
      expect(result).toContain("nested text")
    })

    it("should handle references that might reference themselves", async () => {
      // Test circular reference scenario that might occur in real Apple docs
      const circularRefData = {
        metadata: { title: "Circular Reference Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "reference",
                    identifier: "doc://com.apple.SwiftUI/documentation/swiftui/view",
                    title: "View",
                  },
                ],
              },
            ],
          },
        ],
        references: {
          "doc://com.apple.SwiftUI/documentation/swiftui/view": {
            title: "View",
            url: "/documentation/swiftui/view",
            abstract: [
              {
                type: "text",
                text: "A type that represents part of your app's user interface and provides modifiers that you use to configure views. See ",
              },
              {
                type: "reference",
                identifier: "doc://com.apple.SwiftUI/documentation/swiftui/view", // Self-reference!
                title: "View",
              },
            ],
          },
        },
      }

      const startTime = Date.now()
      const result = await renderFromJSON(circularRefData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(5000)
      expect(result).toContain("View")
    })

    it("should handle deeply nested list structures with references", async () => {
      // Simulate complex nested lists that might appear in Apple documentation
      const createNestedList = (depth: number): any => {
        if (depth <= 0) {
          return {
            content: [
              {
                type: "paragraph",
                inlineContent: [
                  {
                    type: "reference",
                    identifier: `doc://test/ref${depth}`,
                    title: `Reference ${depth}`,
                  },
                ],
              },
            ],
          }
        }

        return {
          content: [
            {
              type: "paragraph",
              inlineContent: [
                {
                  type: "text",
                  text: `Level ${depth} with `,
                },
                {
                  type: "emphasis",
                  inlineContent: [
                    {
                      type: "reference",
                      identifier: `doc://test/ref${depth}`,
                      title: `Reference ${depth}`,
                    },
                  ],
                },
              ],
            },
            {
              type: "unorderedList",
              items: [createNestedList(depth - 1)],
            },
          ],
        }
      }

      const nestedListData = {
        metadata: { title: "Nested List Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "unorderedList",
                items: [createNestedList(20)], // 20 levels deep
              },
            ],
          },
        ],
        references: Object.fromEntries(
          Array.from({ length: 21 }, (_, i) => [
            `doc://test/ref${i}`,
            {
              title: `Reference ${i}`,
              url: `/test/ref${i}`,
            },
          ]),
        ),
      }

      const startTime = Date.now()
      const result = await renderFromJSON(nestedListData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(5000)
      expect(result).toContain("Nested List Test")
      expect(result.split("Level").length).toBeGreaterThan(10)
    })

    it("should handle aside content with complex nested structures", async () => {
      // Test aside (callout) content that might have complex nesting
      const asideData = {
        metadata: { title: "Aside Content Test" },
        primaryContentSections: [
          {
            kind: "content",
            content: [
              {
                type: "aside",
                style: "note",
                content: [
                  {
                    type: "paragraph",
                    inlineContent: [
                      {
                        type: "emphasis",
                        inlineContent: [
                          {
                            type: "strong",
                            inlineContent: [
                              {
                                type: "reference",
                                identifier: "doc://test/nested-ref",
                                title: "Nested Reference",
                              },
                              {
                                type: "text",
                                text: " with more ",
                              },
                              {
                                type: "emphasis",
                                inlineContent: [
                                  {
                                    type: "text",
                                    text: "nested emphasis",
                                  },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        references: {
          "doc://test/nested-ref": {
            title: "Nested Reference",
            url: "/test/nested-ref",
          },
        },
      }

      const startTime = Date.now()
      const result = await renderFromJSON(asideData as any, "https://test.com")
      const elapsedTime = Date.now() - startTime

      expect(elapsedTime).toBeLessThan(3000)
      expect(result).toContain("Aside Content Test")
      expect(result).toContain("> [!NOTE]")
      expect(result).toContain("Nested Reference")
      expect(result).toContain("nested emphasis")
    })
  })
})
