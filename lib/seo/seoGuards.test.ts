import { describe, expect, it } from "vitest"
import {
  repeatedTitleWordCount,
  shortenPhraseStart,
  stripLooseEdges,
  dropBrokenPhraseBlocks,
  ensureCountableKeyword,
  expandTruncatedTags,
  fillDescriptionTemplate,
  fillMissingTags,
  repairCutTags,
  researchPhrases,
  dropRepeatedTitleWords,
  hasNonSearchTitleWord,
  stripNonSearchTitleWords,
  stripSubjectWordsFromTitle,
} from "./seoGuards"

const research = `Primary keyword: "vintage farm nursery" (5400 searches/month)
Secondary keyword: "transportation set" (900 searches/month)
Tag candidate: "nursery gallery wall" (1200 searches/month)
Tag candidate: "farm animal nursery prints for boys room" (10 searches/month)`

describe("researchPhrases", () => {
  it("reads primary, secondary and tag candidate phrases", () => {
    expect(researchPhrases(research)).toEqual([
      "vintage farm nursery",
      "transportation set",
      "nursery gallery wall",
      "farm animal nursery prints for boys room",
    ])
  })
})

describe("expandTruncatedTags", () => {
  it("uses the full research phrase when the model cut it but it fits", () => {
    const phrases = researchPhrases(research)
    expect(expandTruncatedTags(["vintage farm", "transport set", "barn print"], phrases)).toEqual([
      "vintage farm nursery",
      "transportation set",
      "barn print",
    ])
  })
  it("never expands into a phrase over 20 characters or one already used", () => {
    const phrases = researchPhrases(research)
    expect(expandTruncatedTags(["farm animal", "nursery gallery wall", "nursery gallery"], phrases)).toEqual([
      "farm animal",
      "nursery gallery wall",
      "nursery gallery",
    ])
  })
})

describe("stripSubjectWordsFromTitle", () => {
  it("removes Etsy subject option words from later blocks", () => {
    expect(stripSubjectWordsFromTitle("Woodland Fox Print, Watercolor Plants Trees Wall Art, Nursery Decor | (Digital Download)"))
      .toBe("Woodland Fox Print, Watercolor Wall Art, Nursery Decor | (Digital Download)")
  })
  it("keeps them in the first block and when they are the real subject", () => {
    const title = "Pine Trees Print, Snowy Trees Wall Art, Cabin Decor | (Digital Download)"
    expect(stripSubjectWordsFromTitle(title)).toBe(title)
  })
})

describe("description keywords", () => {
  it("gives each slot a countable noun", () => {
    expect(ensureCountableKeyword("duck nursery decor", "nursery_wall_art")).toBe("duck nursery print")
    expect(ensureCountableKeyword("vintage bird paintings", "vertical_wall_art")).toBe("vintage bird painting")
    expect(ensureCountableKeyword("winter cardinal wall art", "vertical_wall_art")).toBe("winter cardinal print")
    expect(ensureCountableKeyword("garden nursery prints", "nursery_bundle")).toBe("garden nursery print set")
    expect(ensureCountableKeyword("retirement shirt", "png_designs")).toBe("retirement shirt design")
    expect(ensureCountableKeyword("winter forest frame tv art", "frame_tv_art")).toBe("winter forest frame tv artwork")
  })

  it("fills articles and capitalizes the header keyword", () => {
    const template = "✨ KEYWORD_1 | Art\nthis beautiful KEYWORD_2\nlooking for A_KEYWORD_4 that\na high-quality KEYWORD_5 that"
    const out = fillDescriptionTemplate(
      template,
      ["vintage cardinal bird", "red cardinal painting", "x", "antique bird print", "winter bird decor"],
      "vertical_wall_art"
    )
    expect(out).toBe("✨ Vintage Cardinal Bird | Art\nthis beautiful red cardinal painting\nlooking for an antique bird print that\na high-quality winter bird print that")
  })
})

describe("stripNonSearchTitleWords", () => {
  it("quita adjetivos de ambiente y texto de investigación", () => {
    expect(stripNonSearchTitleWords(["Elegant", "Airy", "Nostalgic"])).toEqual([])
    expect(stripNonSearchTitleWords(["Nursery", "Buyers", "Searching"])).toEqual(["Nursery"])
    expect(stripNonSearchTitleWords(["Spring", "Bird"])).toEqual(["Spring", "Bird"])
  })
})

describe("bloques del título", () => {
  it("detecta texto de investigación en el título completo", () => {
    expect(hasNonSearchTitleWord("Lily Pond Print, Vintage Botanical Wall Art, Living Room Buyers Decor | (Digital Download)")).toBe(true)
    expect(hasNonSearchTitleWord("Lily Pond Print, Vintage Botanical Wall Art, Water Garden Decor | (Digital Download)")).toBe(false)
  })
  it("no repite palabras de los bloques anteriores, salvo nursery, y nunca deja el bloque vacío", () => {
    expect(dropRepeatedTitleWords(["Vintage", "Impressionist"], ["Vintage", "Seascape"])).toEqual(["Impressionist"])
    expect(dropRepeatedTitleWords(["Nursery", "Bunny"], ["Bunnies", "Nursery"])).toEqual(["Nursery", "Bunny"])
    expect(dropRepeatedTitleWords(["Vintage"], ["Vintage"])).toEqual(["Vintage"])
  })
})

describe("dropBrokenPhraseBlocks", () => {
  it("removes the whole design phrase when one of its words repeats", () => {
    expect(dropBrokenPhraseBlocks("Book Lover Valentine PNG, Books Are My Valentine Watercolor Coquette Shirt Graphic, Reader Apparel", "Books Are My Valentine"))
      .toBe("Book Lover Valentine PNG, Watercolor Coquette Shirt Graphic, Reader Apparel")
    expect(dropBrokenPhraseBlocks("Galentines Day Shirt PNG, Galentine's Club Retro Coquette Graphic, Girls Night Apparel", "Galentine's Club Est. Feb 13"))
      .toBe("Galentines Day Shirt PNG, Retro Coquette Graphic, Girls Night Apparel")
  })
  it("drops a block that was only the repeated phrase and strips loose words without a phrase", () => {
    expect(dropBrokenPhraseBlocks("Book Lover Valentine PNG, Books Are My Valentine", "Books Are My Valentine")).toBe("Book Lover Valentine PNG")
    expect(dropBrokenPhraseBlocks("Book Valentine PNG, Books Are My Valentine Coquette Tee", "")).toBe("Book Valentine PNG, Coquette Tee")
  })
  it("keeps phrases that repeat nothing", () => {
    const title = "Wildflower Christian Shirt PNG, Grow In Grace, Floral Bible Verse Apparel"
    expect(dropBrokenPhraseBlocks(title, "Grow in Grace 2 Peter 3:18")).toBe(title)
  })
})

describe("repairCutTags", () => {
  const phrases = ["wildflower christian png", "book themed valentine", "bee art print", "farm nursery prints"]
  it("completes a word cut in half when it fits and drops it when it does not", () => {
    expect(repairCutTags(["wildflower christ", "book themed val", "faith png"], phrases)).toEqual(["wildflower christian", "faith png"])
  })
  it("leaves whole words and singulars alone", () => {
    expect(repairCutTags(["bee art", "farm nursery print"], phrases)).toEqual(["bee art", "farm nursery print"])
  })
  it("fills the gap with researched phrases that fit", () => {
    expect(fillMissingTags(["faith png"], ["faith png", "a phrase that is far too long", "bee art print"], 3)).toEqual(["faith png", "bee art print"])
  })
})

describe("shortenPhraseStart", () => {
  it("keeps the end of the phrase, where the searched noun is", () => {
    expect(shortenPhraseStart("Vintage Dutch Still Life".split(" "), 3).join(" ")).toBe("Dutch Still Life")
    expect(shortenPhraseStart("Watercolor Storybook Under the Sea".split(" "), 3).join(" ")).toBe("Under the Sea")
  })
  it("never leaves loose words at the edges", () => {
    expect(shortenPhraseStart("Under the Sea".split(" "), 2).join(" ")).toBe("Sea")
    expect(stripLooseEdges("Watercolor Under the".split(" "))).toEqual(["Watercolor"])
  })
})

describe("repeatedTitleWordCount", () => {
  it("counts repeated content words and ignores articles", () => {
    expect(repeatedTitleWordCount("Bear Nursery Print, Vintage Storybook Wall Art, Nursery Decor")).toBe(1)
    expect(repeatedTitleWordCount("Whale Nursery Print, Under the Sea Art, Baby Room Decor of the Ocean")).toBe(0)
  })
})
