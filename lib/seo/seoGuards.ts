// Correcciones deterministas del SEO generado por la IA. Salen de la revisión de
// drafts del 16/dic/2026: etiquetas recortadas sin necesidad, palabras del atributo
// Subject coladas en el título y frases de la descripción sin sustantivo.

const MAX_TAG_CHARS = 20

/** Frases medidas de la investigación (keyword principal, secundarias y tags candidatos). */
export function researchPhrases(keywordResearch: string | null | undefined) {
  if (!keywordResearch) return []
  const phrases: string[] = []
  const pattern = /^(?:Primary keyword|Secondary keyword|Tag candidate):\s*"([^"]+)"/gim
  for (const match of keywordResearch.matchAll(pattern)) {
    const phrase = match[1].trim().toLowerCase().replace(/\s+/g, " ")
    if (phrase && !phrases.includes(phrase)) phrases.push(phrase)
  }
  return phrases
}

/**
 * La IA recorta frases que sí caben en 20 caracteres ("transport set" en vez de
 * "transportation set", "vintage farm" en vez de "vintage farm nursery"). Si una
 * etiqueta es el comienzo de una frase investigada que cabe, se usa la frase completa.
 */
export function expandTruncatedTags(tags: string[], phrases: string[], maxChars = MAX_TAG_CHARS) {
  const used = new Set(tags.map((tag) => tag.toLowerCase()))
  const candidates = phrases.filter((phrase) => phrase.length <= maxChars)
  return tags.map((tag) => {
    const tagWords = tag.toLowerCase().split(/\s+/).filter(Boolean)
    if (tagWords.length === 0) return tag
    let best: string | null = null
    for (const candidate of candidates) {
      if (used.has(candidate) || candidate === tag.toLowerCase()) continue
      const words = candidate.split(" ")
      if (words.length < tagWords.length) continue
      const isPrefix = tagWords.every((word, index) => words[index].startsWith(word))
      if (!isPrefix) continue
      if (!best || candidate.length < best.length) best = candidate
    }
    if (!best) return tag
    used.delete(tag.toLowerCase())
    used.add(best)
    return best
  })
}

/**
 * Palabras de las opciones del atributo Subject de Etsy ("Plants & trees", "Landscape & scenery")
 * que la IA copia en los bloques de estilo o decor del título ("Nursery Plants Trees Decor").
 * Solo se quitan si no forman parte del sujeto real del título.
 */
const SUBJECT_ATTRIBUTE_WORDS = new Set(["plants", "plant", "trees", "scenery"])

export function stripSubjectAttributeWords(words: string[], subjectWords: string[]) {
  const subject = new Set(subjectWords.map((word) => word.toLowerCase()))
  return words.filter((word) => {
    const lower = word.toLowerCase().replace(/[^a-z]/g, "")
    return !SUBJECT_ATTRIBUTE_WORDS.has(lower) || subject.has(lower)
  })
}

// Sustantivos contables con los que una frase de la descripción se lee bien tras
// "this beautiful …", "a high-quality …" o "looking for a …".
const COUNTABLE_NOUNS = new Set([
  "print", "painting", "illustration", "portrait", "poster", "sketch", "drawing", "scene",
  "landscape", "seascape", "design", "graphic", "png", "set", "piece", "artwork", "still",
  "screensaver", "watercolor", "photograph", "photo",
])

const PNG_GARMENT_WORDS = new Set(["shirt", "tee", "tshirt", "t-shirt", "sweatshirt", "hoodie", "apparel", "top"])

function productNoun(productType: string) {
  if (productType === "png_designs") return "design"
  if (productType === "nursery_bundle") return "set"
  if (productType === "frame_tv_art") return "piece"
  return "print"
}

/**
 * Convierte una keyword en una frase nominal que encaja en las plantillas:
 * - PNG: lo que se vende es el diseño, no la camiseta ("retirement shirt" → "retirement shirt design").
 * - Sets de nursery: "garden nursery prints" → "garden nursery print set".
 * - Si no termina en un sustantivo contable ("duck nursery decor"), se añade el del producto.
 */
export function ensureCountableKeyword(keyword: string, productType: string) {
  const clean = keyword.trim().replace(/\s+/g, " ")
  if (!clean) return clean
  const words = clean.split(" ")
  const last = words[words.length - 1].toLowerCase()

  if (productType === "png_designs") {
    if (PNG_GARMENT_WORDS.has(last)) return `${clean} design`
    if (["design", "graphic", "png", "illustration"].includes(last)) return clean
    return `${clean} design`
  }
  if (productType === "nursery_bundle") {
    if (last === "set") return clean
    if (last === "prints") return `${words.slice(0, -1).join(" ")} print set`.trim()
    return `${clean} set`
  }
  if (last.endsWith("s") && COUNTABLE_NOUNS.has(last.slice(0, -1))) {
    return `${words.slice(0, -1).join(" ")} ${last.slice(0, -1)}`.trim()
  }
  if (COUNTABLE_NOUNS.has(last)) return clean
  // "duck nursery decor" → "duck nursery print"; "meadow frame tv art" → "meadow frame tv artwork".
  if (last === "decor" || last === "art") {
    const base = words.slice(0, -1)
    if (last === "art" && base[base.length - 1]?.toLowerCase() === "wall") base.pop()
    const noun = productType === "frame_tv_art" ? (last === "art" ? "artwork" : "piece") : "print"
    return `${base.join(" ")} ${noun}`.trim()
  }
  return `${clean} ${productNoun(productType)}`
}

function article(phrase: string) {
  return /^[aeiou]/i.test(phrase.trim()) ? "an" : "a"
}

function titleCaseWords(phrase: string) {
  return phrase
    .split(" ")
    .map((word) => (word === word.toLowerCase() ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ")
}

/**
 * Rellena la plantilla. KEYWORD_1 encabeza la descripción (en Title Case); las demás
 * se convierten en frases nominales contables. A_KEYWORD_n pone el artículo correcto.
 */
export function fillDescriptionTemplate(template: string, keywords: string[], productType: string) {
  const values = keywords.map((keyword, index) =>
    index === 0 ? titleCaseWords(keyword.trim()) : ensureCountableKeyword(keyword, productType))
  let output = template
  for (let i = 0; i < 5; i++) {
    const value = values[i] || ""
    output = output.replaceAll(`A_KEYWORD_${i + 1}`, value ? `${article(value)} ${value}` : "")
    output = output.replaceAll(`KEYWORD_${i + 1}`, value)
  }
  return output
}

/** Palabras del título sin el sufijo «| (Digital Download)». */
export function titleWordCount(title: string) {
  return title
    .replace(/\s*\|?\s*\(?\s*digital download\s*\)?\s*$/i, "")
    .replace(/[|(),]/g, " ")
    .split(/\s+/)
    .filter(Boolean).length
}

/**
 * Quita del título las palabras de opciones de Subject ("Plants", "Trees", "Scenery") que la IA
 * mete en los bloques de estilo/decor. El primer bloque (frase de búsqueda) no se toca.
 */
export function stripSubjectWordsFromTitle(title: string) {
  const pipe = title.lastIndexOf(" | ")
  const prefix = pipe === -1 ? title : title.slice(0, pipe)
  const suffix = pipe === -1 ? "" : title.slice(pipe)
  const blocks = prefix.split(",")
  if (blocks.length < 2) return title
  const subjectWords = blocks[0].trim().split(/\s+/)
  const cleaned = blocks.slice(1).map((block) => {
    const words = stripSubjectAttributeWords(block.trim().split(/\s+/).filter(Boolean), subjectWords)
    return words.join(" ").replace(/(^|\s)&(\s|$)/g, " ").replace(/\s+/g, " ").trim()
  })
  const kept = [blocks[0].trim(), ...cleaned.filter((block) => block && block !== "&")]
  return `${kept.join(", ")}${suffix}`
}

// Palabras que nadie busca en un título: adjetivos de ambiente y texto de la investigación
// («Elegant Airy Nostalgic Decor», «Nursery Buyers Searching Decor»).
const NON_SEARCH_TITLE_WORDS = new Set([
  "elegant", "airy", "calm", "refined", "nostalgic", "serene", "timeless", "tranquil", "peaceful",
  "soothing", "dreamy", "whimsical", "sophisticated", "graceful", "delicate", "subtle", "moodboard",
  "buyer", "buyers", "searching", "search", "searches", "shopper", "shoppers", "intent", "niche",
  "keyword", "keywords", "audience", "aesthetic", "beautiful", "perfect", "lovely", "stunning",
  "gorgeous", "amazing", "unique", "charming", "trendy", "cute", "adorable",
])

export function stripNonSearchTitleWords(words: string[]) {
  return words.filter((word) => !NON_SEARCH_TITLE_WORDS.has(word.toLowerCase().replace(/[^a-z]/g, "")))
}

export function hasNonSearchTitleWord(title: string) {
  const words = title.split(/\s+/).filter(Boolean)
  return stripNonSearchTitleWords(words).length !== words.length
}

const titleWordRoot = (word: string) => word.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/s$/, "")
// La intención nursery puede repetirse entre bloques: es la búsqueda principal del producto.
const REPEATABLE_TITLE_ROOTS = new Set(["nursery", "baby", "kid"])

/** Quita de un bloque las palabras que ya están en los bloques anteriores; nunca lo deja vacío. */
export function dropRepeatedTitleWords(words: string[], previous: string[]) {
  const seen = new Set(previous.map(titleWordRoot))
  const kept = words.filter((word) => {
    const root = titleWordRoot(word)
    return REPEATABLE_TITLE_ROOTS.has(root) || !seen.has(root)
  })
  return kept.length > 0 ? kept : words
}
