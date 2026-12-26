// SEO de Etsy (título, descripción, tags, atributos y alt text). Lo usan la ruta
// manual /api/generate y el flujo automático del servidor.
import { fetchAllowed, isEtsyImageUrl, isR2PublicUrl } from "../http/safeFetch"
import { readR2Object } from "../r2/readObject"
import { currentPublicUrl, privateKeyFromPublicUrl } from "../r2/privateKey"
import OpenAI from "openai"
import { recordOpenAiUsage } from "./openaiUsage"
import { keepSuffixWithinLimit } from "./titleLimit"
import { fillRoomOptions, subjectTargetCount } from "./attributeFill"
import fs from "fs"
import path from "path"
import { getFreshToken } from "@/lib/integrations/tokenSession"
import { getSellerTaxonomyProperties } from "@/lib/etsy/attributes"
import { getPrimaryShop, getShopListing } from "@/lib/etsy/listings"
import { normalizeProductType } from "@/lib/products"
import { shouldGenerateEtsyAttribute } from "./attributeRules"
import {
  dropBrokenPhraseBlocks,
  repeatedTitleWordCount,
  shortenPhraseStart,
  stripLooseEdges,
  expandTruncatedTags,
  fillDescriptionTemplate,
  fillMissingTags,
  repairCutTags,
  researchPhrases,
  stripSubjectWordsFromTitle,
  dropRepeatedTitleWords,
  hasNonSearchTitleWord,
  stripNonSearchTitleWords,
} from "./seoGuards"


const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY!,
  // Tiempo máximo explícito por llamada (E3) y pocos reintentos del propio SDK.
  timeout: 180_000,
  maxRetries: 2,
})

/** Llamada a OpenAI que anota tokens y coste en el trabajo en curso. */
async function createResponse(params: OpenAI.Responses.ResponseCreateParamsNonStreaming) {
  const response = await client.responses.create(params)
  recordOpenAiUsage(response.usage)
  return response
}

const REMOTE_IMAGE_TIMEOUT_MS = 30000
const REMOTE_IMAGE_MAX_RETRIES = 2

type ProductConfig = {
  product_name?: string
  title_rules?: {
    mandatory_terms?: string[]
    seo_priorities?: Record<string, unknown>
    word_rules?: {
      min_words?: number
      max_words?: number
      max_characters?: number
      target_full_word_budget?: boolean
    }
    allow_variations?: string[]
  }
  normalization_rules?: {
    primary_product_term?: string
    alternate_product_terms?: string[]
    title_suffix?: string
    comma_after_product_term?: boolean
    title_format?: string
    // Sets: número de piezas para «Set of N» (print_set_commas).
    set_size?: number
    keyword_fallback_phrases?: string[]
  }
  description_rules?: {
    template_file?: string
  }
  tag_rules?: {
    max_tags?: number
    max_characters?: number
  }
  image_rules?: {
    alt_text?: {
      min_characters?: number
      max_characters?: number
    }
  }
}

type ResolvedProductConfig = ProductConfig & {
  product_name: string
  description_rules: {
    template_file: string
  }
  tag_rules: {
    max_tags: number
    max_characters: number
  }
  image_rules: {
    alt_text: {
      min_characters: number
      max_characters: number
    }
  }
}

type SeoKnowledge = {
  product_type?: string
  title_tag_examples?: Array<{
    title?: string
    tags?: string[]
  }>
}

type EtsyAttributePromptOption = {
  property_id: number
  display_name: string
  max_values: number
  is_multivalued: boolean
  options: Array<{
    value_id: number
    name: string
    scale_id: number | null
  }>
}

type EtsyAttributeSelection = {
  propertyId: number
  displayName: string
  valueIds: number[]
  values: string[]
  scaleId: number | null
}



function cleanText(value: unknown) {
  return String(value || "").replace(/\s+/g, " ").trim()
}

function normalizeAttributeName(value: unknown) {
  return cleanText(value).toLowerCase()
}


async function loadEtsyAttributeOptionsForDraft({
  draftListingId,
  productType,
}: {
  draftListingId: string
  productType: string
}): Promise<EtsyAttributePromptOption[]> {
  const listingId = cleanText(draftListingId)
  if (!/^\d+$/.test(listingId)) {
    throw new Error("Enter a valid numeric Etsy draft listing ID before generating SEO.")
  }

  try {
    const token = await getFreshToken("etsy")
    if (!token) throw new Error("Etsy is not connected.")

    const shop = await getPrimaryShop(token)
    const shopId = Number(shop.shop_id)
    const listing = await getShopListing(token, shopId, listingId)
    const taxonomyId = Number(listing?.taxonomy_id)
    if (!Number.isInteger(taxonomyId) || taxonomyId <= 0) {
      throw new Error("Etsy did not return a valid taxonomy_id for this draft.")
    }

    const properties = await getSellerTaxonomyProperties(token, taxonomyId)

    return properties
      .filter((property) => {
        const displayName = cleanText(property.display_name || property.name)
        return property.supports_attributes && shouldGenerateEtsyAttribute(productType, displayName)
      })
      .map((property) => {
        const options = Array.isArray(property.possible_values)
          ? property.possible_values
              .map((value) => ({
                value_id: Number(value.value_id),
                name: cleanText(value.name),
                scale_id: value.scale_id ? Number(value.scale_id) : null,
              }))
              .filter((value) => Number.isInteger(value.value_id) && value.value_id > 0 && value.name)
          : []

        return {
          property_id: Number(property.property_id),
          display_name: cleanText(property.display_name || property.name),
          max_values: property.is_multivalued
            ? Math.max(1, Number(property.max_values_allowed || 1))
            : 1,
          is_multivalued: Boolean(property.is_multivalued),
          options,
        }
      })
      .filter(
        (property) =>
          Number.isInteger(property.property_id) &&
          property.property_id > 0 &&
          property.display_name &&
          property.options.length > 0
      )
  } catch (error: any) {
    throw new Error(error?.message || "Failed to load Etsy attribute options for this draft.")
  }
}

// Los archivos finales pesan mucho (p. ej. 5600×8400 a 300 DPI). Para el análisis
// basta con 2048 px: se reducen antes de enviarlos al modelo, conservando la
// transparencia de los PNG.
const MODEL_IMAGE_MAX_SIDE = 2048

async function prepareImageForModel(buffer: Buffer, contentType: string) {
  if (buffer.length < 3 * 1024 * 1024) return { buffer, contentType }
  try {
    const sharp = (await import("sharp")).default
    const image = sharp(buffer).rotate().resize({
      width: MODEL_IMAGE_MAX_SIDE,
      height: MODEL_IMAGE_MAX_SIDE,
      fit: "inside",
      withoutEnlargement: true,
    })
    if (/png/i.test(contentType)) return { buffer: await image.png().toBuffer(), contentType: "image/png" }
    return { buffer: await image.jpeg({ quality: 88 }).toBuffer(), contentType: "image/jpeg" }
  } catch {
    return { buffer, contentType }
  }
}

function toDataUrl(buffer: Buffer, mimeType: string) {
  return `data:${mimeType};base64,${buffer.toString("base64")}`
}

async function fetchRemoteImageAsDataUrl(url: string, label: string) {
  const targetUrl = cleanText(url)

  if (!targetUrl) {
    throw new Error(`Missing image URL for ${label}.`)
  }

  let lastError: unknown = null

  for (let attempt = 1; attempt <= REMOTE_IMAGE_MAX_RETRIES; attempt += 1) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REMOTE_IMAGE_TIMEOUT_MS)

    try {
      // Entregables y otros prefijos privados de R2: por la API de R2, nunca por el dominio
      // público (que los bloquea con 403).
      const privateKey = privateKeyFromPublicUrl(currentPublicUrl(targetUrl))
      if (privateKey) {
        const object = await readR2Object(privateKey)
        const prepared = await prepareImageForModel(object.fileBuffer, object.contentType || "image/jpeg")
        return toDataUrl(prepared.buffer, prepared.contentType)
      }

      const response = await fetchAllowed(targetUrl, (candidate) => isR2PublicUrl(candidate) || isEtsyImageUrl(candidate), {
        cache: "no-store",
        signal: controller.signal,
      })

      if (!response.ok) {
        throw new Error(`${response.status} while downloading ${targetUrl}`)
      }

      const arrayBuffer = await response.arrayBuffer()
      const prepared = await prepareImageForModel(
        Buffer.from(arrayBuffer),
        response.headers.get("content-type") || "image/jpeg"
      )
      return toDataUrl(prepared.buffer, prepared.contentType)
    } catch (error: any) {
      lastError = error

      if (attempt >= REMOTE_IMAGE_MAX_RETRIES) {
        if (error?.name === "AbortError") {
          throw new Error(`Timeout while downloading ${targetUrl}`)
        }

        throw new Error(error?.message || `Failed downloading ${label}`)
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  throw new Error(
    lastError instanceof Error ? lastError.message : `Failed downloading ${label}`
  )
}

function resolveProductConfig(productConfig: ProductConfig): ResolvedProductConfig {
  const productName = cleanText(productConfig.product_name) || "Digital Product"
  const templateFile = cleanText(productConfig.description_rules?.template_file)

  if (!templateFile) {
    throw new Error(`Product config for "${productName}" is missing description_rules.template_file`)
  }

  return {
    ...productConfig,
    product_name: productName,
    description_rules: {
      template_file: templateFile,
    },
    tag_rules: {
      max_tags: productConfig.tag_rules?.max_tags ?? 13,
      max_characters: productConfig.tag_rules?.max_characters ?? 20,
    },
    image_rules: {
      alt_text: {
        min_characters: productConfig.image_rules?.alt_text?.min_characters ?? 200,
        max_characters: productConfig.image_rules?.alt_text?.max_characters ?? 250,
      },
    },
  }
}

function loadSeoKnowledge(productType: string): SeoKnowledge {
  const loadFromFile = (type: string): SeoKnowledge => {
    const knowledgePath = path.join(process.cwd(), "seo_knowledge", `${type}.json`)

    if (!fs.existsSync(knowledgePath)) {
      return {
        product_type: type,
        title_tag_examples: [],
      }
    }

    const parsed = JSON.parse(fs.readFileSync(knowledgePath, "utf-8")) as SeoKnowledge
    const examples = Array.isArray(parsed.title_tag_examples)
      ? parsed.title_tag_examples
          .map((example) => ({
            title: cleanText(example?.title),
            tags: Array.isArray(example?.tags)
              ? example.tags.map((tag) => cleanText(tag)).filter(Boolean)
              : [],
          }))
          .filter((example) => example.title || example.tags.length > 0)
      : []

    return {
      product_type: cleanText(parsed.product_type) || type,
      title_tag_examples: examples,
    }
  }

  const knowledge = loadFromFile(productType)

  if (productType === "horizontal_wall_art" && knowledge.title_tag_examples?.length === 0) {
    return {
      ...knowledge,
      title_tag_examples: loadFromFile("vertical_wall_art").title_tag_examples || [],
    }
  }

  return knowledge
}

function normalizeWord(value: string) {
  return cleanText(value).replace(/^[^\w]+|[^\w]+$/g, "")
}

function clampAltText(text: string, min = 200, max = 250) {
  let normalized = cleanText(text)

  if (normalized.length > max) {
    normalized = normalized.slice(0, max)
    const lastSpace = normalized.lastIndexOf(" ")
    if (lastSpace > Math.max(40, min - 20)) normalized = normalized.slice(0, lastSpace)
  }

  return normalized
}

function titleCase(input: string) {
  return cleanText(input)
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const acronymMatch = word.match(/^([^A-Za-z0-9]*)(TV|AI|PNG|POD|DTF|CNA|RN|LPN|NICU)([^A-Za-z0-9]*)$/i)

      if (acronymMatch) {
        return `${acronymMatch[1]}${acronymMatch[2].toUpperCase()}${acronymMatch[3]}`
      }

      if (word.startsWith("(") && word.endsWith(")")) {
        const inner = word.slice(1, -1)
        if (inner.toUpperCase() === "DIGITAL DOWNLOAD") {
          return "(Digital Download)"
        }
      }

      if (word.includes("-")) {
        return word
          .split("-")
          .map((part) => {
            const partUpper = part.toUpperCase()
            if (!part) return part
            if (["TV", "AI", "PNG", "POD", "DTF", "CNA", "RN", "LPN", "NICU"].includes(partUpper)) return partUpper
            return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
          })
          .join("-")
      }

      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    })
    .join(" ")
    .replace(/\(digital download\)/gi, "(Digital Download)")
}

function dedupeWordRoots(words: string[]) {
  const seen = new Set<string>()
  const result: string[] = []

  for (const word of words) {
    const root = word
      .toLowerCase()
      .replace(/[(),]/g, "")
      .replace(/'s$/i, "")
      .replace(/s$/i, "")

    if (!root) continue

    if (root === "and" || root === "for" || root === "with") {
      result.push(word)
      continue
    }

    if (seen.has(root)) continue
    seen.add(root)
    result.push(word)
  }

  return result
}

function getTitleSuffix(productConfig: ProductConfig) {
  return cleanText(productConfig.normalization_rules?.title_suffix) || "(Digital Download)"
}

function escapeRegex(input: string) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function getProductTerms(productConfig: ProductConfig) {
  const preferred =
    cleanText(productConfig.normalization_rules?.primary_product_term) ||
    cleanText(productConfig.title_rules?.allow_variations?.[0]) ||
    cleanText(productConfig.product_name)

  const alternates = [
    ...(productConfig.normalization_rules?.alternate_product_terms || []),
    ...(productConfig.title_rules?.allow_variations || []),
    cleanText(productConfig.product_name),
  ]
    .map((item) => cleanText(item))
    .filter(Boolean)

  const allTerms = uniquePhrases([preferred, ...alternates])

  return {
    preferred,
    all: allTerms,
  }
}

const WALL_ART_FORMAT_TERMS = [
  "printable wall art",
  "vertical wall art",
  "horizontal wall art",
  "nursery wall art",
  "instant download wall art",
  "digital wall art",
  "digital download",
  "instant download",
  "printable art",
  "wall art",
  "wall decor",
  "home decor",
  "printable",
  "digital",
  "download",
  "print",
]

function stripWallArtFormatTerms(value: string) {
  let output = cleanText(value)

  for (const term of WALL_ART_FORMAT_TERMS) {
    output = output.replace(new RegExp(`\\b${escapeRegex(term)}\\b`, "gi"), " ")
  }

  return cleanText(output.replace(/\s+/g, " "))
}

function wordRoot(word: string) {
  return normalizeWord(word)
    .toLowerCase()
    .replace(/'s$/i, "")
    .replace(/ies$/i, "y")
    .replace(/s$/i, "")
}

function cleanSearchPhrase(value: string, maxWords = 4, keepWholePhrase = false) {
  const plain = stripWallArtFormatTerms(value)
    .replace(/\(([^)]*)\)/g, " ")
    .replace(/[,:;|/]+/g, " ")
  // En los títulos se conserva la frase como se busca («Under the Sea»); en el resto se quitan los nexos.
  const words = (keepWholePhrase ? plain : plain.replace(/\b(and|with|for|the|a|an|of|in|at)\b/gi, " "))
    .split(/\s+/)
    .map((word) => normalizeWord(word))
    .filter(Boolean)

  const seen = new Set<string>()
  const result: string[] = []

  for (const word of words) {
    const root = wordRoot(word)
    if (!root || seen.has(root)) continue
    seen.add(root)
    result.push(word)
    if (!keepWholePhrase && result.length >= maxWords) break
  }

  return cleanText((keepWholePhrase ? shortenPhraseStart(result, maxWords) : result).join(" "))
}

function firstSearchPhrase(values: unknown[], maxWords = 4, keepWholePhrase = false): string {
  for (const value of values) {
    if (Array.isArray(value)) {
      const nested: string = firstSearchPhrase(value, maxWords, keepWholePhrase)
      if (nested) return nested
      continue
    }

    const phrase = cleanSearchPhrase(String(value || ""), maxWords, keepWholePhrase)
    if (phrase.split(/\s+/).filter(Boolean).length >= 2) return phrase
  }

  return ""
}

function buildPrintableWallArtTitle(
  rawTitle: unknown,
  components: Record<string, unknown>,
  productConfig: ProductConfig,
  minWords: number,
  maxWords: number,
  maxCharacters: number
) {
  const suffix = getTitleSuffix(productConfig)
  const style = cleanText(components.style)
  const primary = cleanText(components.primary_subject)
  const secondary = cleanText(components.secondary_subject)
  const decorContext = cleanText(components.decor_context)

  const countWords = (value: string) =>
    value
      .replace(/[(),|]/g, "")
      .split(/\s+/)
      .filter(Boolean).length

  const searchPhrases = Array.isArray((components as any).search_phrases)
    ? ((components as any).search_phrases as unknown[])
    : []
  const rawLead = cleanText(rawTitle).split(",")[0] || cleanText(rawTitle)
  const subject = firstSearchPhrase(
    [
      (components as any).search_core,
      (components as any).subject_phrase,
      primary,
      searchPhrases,
      rawLead,
    ],
    3,
    true
  ) || "Botanical"
  const styleBlock = firstSearchPhrase(
    [
      (components as any).style_phrase,
      [style, decorContext].filter(Boolean).join(" "),
      style,
      searchPhrases,
    ],
    3,
    true
  ) || "Modern Botanical"
  const requiresNurseryIntent =
    Boolean(productConfig.title_rules?.seo_priorities?.include_nursery_intent_once) ||
    (productConfig.title_rules?.mandatory_terms || []).some((term) =>
      /\b(nursery|baby|kids|playroom|child)\b/i.test(term)
    )
  const decorBlock = firstSearchPhrase(
    [
      (components as any).decor_phrase,
      decorContext,
      secondary,
      searchPhrases,
    ],
    3,
    true
  ) || (requiresNurseryIntent ? "Baby Room" : "Nature Decor")

  // Sets (Nursery Bundles): "[tema] Prints, Set of N [estilo] Wall Art, [decor] Decor".
  const isSet = productConfig.normalization_rules?.title_format === "print_set_commas"
  const setSize = Number(productConfig.normalization_rules?.set_size) || 3
  const printNoun = isSet ? "Prints" : "Print"
  const setPhrase = isSet ? `Set of ${setSize} ` : ""
  const SET_LABEL_ROOTS = ["set", "of", "bundle", "three", "trio", String(setSize)]

  const removeTitleLabelWords = (words: string[]) =>
    words.filter((word) => {
      const root = wordRoot(word)
      if (isSet && SET_LABEL_ROOTS.includes(root)) return false
      return !["print", "prints", "wall", "art", "decor", "digital", "download", "printable", "instant"].includes(root)
    })

  let subjectWords = stripNonSearchTitleWords(removeTitleLabelWords(subject.split(/\s+/).filter(Boolean)))
  let styleWords = stripNonSearchTitleWords(removeTitleLabelWords(styleBlock.split(/\s+/).filter(Boolean)))
  let decorWords = stripNonSearchTitleWords(removeTitleLabelWords(decorBlock.split(/\s+/).filter(Boolean)))

  // Sin repetir palabras entre bloques («Vintage Seascape Print, Vintage Impressionist Wall Art»).
  styleWords = stripLooseEdges(dropRepeatedTitleWords(styleWords, subjectWords))
  decorWords = stripLooseEdges(dropRepeatedTitleWords(decorWords, [...subjectWords, ...styleWords]))

  if (subjectWords.length === 0) subjectWords = ["Botanical"]
  if (styleWords.length === 0) styleWords = ["Modern", "Botanical"]
  if (decorWords.length === 0) decorWords = ["Nature"]

  const NURSERY_ROOTS = ["nursery", "baby", "kid", "kids", "playroom", "child"]
  const subjectHasNursery = subjectWords.some((word) => wordRoot(word) === "nursery")
  // «Bear Nursery Print, …, Nursery Decor»: si el sujeto ya dice Nursery, el decor no lo repite.
  if (subjectHasNursery) {
    decorWords = decorWords.filter((word) => wordRoot(word) !== "nursery")
    if (decorWords.length === 0) decorWords = isSet ? ["Baby"] : ["Baby", "Room"]
  }
  const hasNurseryIntent = subjectHasNursery || decorWords.some((word) => NURSERY_ROOTS.includes(wordRoot(word)))

  if (requiresNurseryIntent && !hasNurseryIntent) {
    decorWords = ["Nursery", ...decorWords].slice(0, 3)
  }

  // Al acortar el decor de nursery se conserva la palabra de la habitación («Baby Room» → «Baby»).
  const shortenDecor = () => {
    const next = shortenPhraseStart(decorWords, decorWords.length - 1)
    const nurseryWord = decorWords.find((word) => NURSERY_ROOTS.includes(wordRoot(word)))
    return next.length === 1 && nurseryWord ? [nurseryWord] : next
  }

  const buildCandidate = () =>
    `${subjectWords.join(" ")} ${printNoun}, ${setPhrase}${styleWords.join(" ")} Wall Art, ${decorWords.join(" ")} Decor | (${suffix})`
      .replace(/\s+/g, " ")
      .replace(/\s+,/g, ",")
      .trim()

  let normalized = buildCandidate()

  while (countWords(normalized) > maxWords && decorWords.length > 2) {
    decorWords = shortenDecor()
    normalized = buildCandidate()
  }

  while (countWords(normalized) > maxWords && styleWords.length > 2) {
    styleWords = shortenPhraseStart(styleWords, styleWords.length - 1)
    normalized = buildCandidate()
  }

  // Sets (antes de recortar el tema): «Set of 3» ocupa 3 palabras; el estilo y el decor pueden quedar en una palabra.
  while (isSet && countWords(normalized) > maxWords && decorWords.length > 1) {
    decorWords = shortenDecor()
    normalized = buildCandidate()
  }
  while (isSet && countWords(normalized) > maxWords && styleWords.length > 1) {
    styleWords = shortenPhraseStart(styleWords, styleWords.length - 1)
    normalized = buildCandidate()
  }
  while (countWords(normalized) > maxWords && subjectWords.length > 2) {
    subjectWords = shortenPhraseStart(subjectWords, subjectWords.length - 1)
    normalized = buildCandidate()
  }


  // Un título corto lo completa lengthenTitle con una frase buscada. No se añaden palabras
  // sueltas de search_intent: es prosa («Japandi Buyers Searching Decor»).

  // Límite de caracteres: quitar palabras de los bloques, nunca cortar el sufijo "(Digital Download)".
  while (normalized.length > maxCharacters && decorWords.length > 1) {
    decorWords = shortenDecor()
    normalized = buildCandidate()
  }
  while (normalized.length > maxCharacters && styleWords.length > 1) {
    styleWords = shortenPhraseStart(styleWords, styleWords.length - 1)
    normalized = buildCandidate()
  }
  while (normalized.length > maxCharacters && subjectWords.length > 2) {
    subjectWords = shortenPhraseStart(subjectWords, subjectWords.length - 1)
    normalized = buildCandidate()
  }

  normalized = titleCase(normalized).replace(/\s+,/g, ",").trim()
  // titleCase pone «Of» en mayúscula; en los sets se escribe «Set of 3».
  if (isSet) normalized = normalized.replace(/\bSet Of\b/g, "Set of")

  if (normalized.length > maxCharacters) {
    return keepSuffixWithinLimit(normalized, `| (${suffix})`, maxCharacters)
  }

  return normalized
}



/** Palabras del título sin el sufijo «| (Digital Download)». */
export function titlePrefixWordCount(title: string, suffix: string) {
  return cleanText(title).replace(new RegExp(`${escapeRegex(suffix)}$`, "i"), "")
    .replace(/\s*\|?\s*\(?\s*digital download\s*\)?\s*$/i, "")
    .replace(/[|]/g, " ").split(/\s+/).filter(Boolean).length
}

/**
 * Si el título pasa del límite de palabras, se pide a la IA que lo acorte quitando frases
 * completas (nunca cortar a mitad de frase: «Christmas Living», «Forest Cozy»). Si la
 * respuesta no sirve, queda el recorte mecánico de normalizeTitle como último recurso.
 */
async function fitTitleToWordLimit(rawTitle: string, productConfig: ProductConfig) {
  const title = cleanText(rawTitle)
  const suffix = getTitleSuffix(productConfig)
  const maxWords = productConfig?.title_rules?.word_rules?.max_words ?? 15
  const suffixWords = suffix.replace(/[()|]/g, "").split(/\s+/).filter(Boolean).length
  const target = maxWords - suffixWords
  const minWords = productConfig?.title_rules?.word_rules?.min_words ?? 0
  const minTarget = Math.max(1, minWords - suffixWords)
  if (title && minWords > 0 && titlePrefixWordCount(title, suffix) < minTarget) {
    return lengthenTitle(title, suffix, minTarget, target)
  }
  if (!title || titlePrefixWordCount(title, suffix) <= target) return title
  try {
    const response = await createResponse({
      model: "gpt-5.4-mini",
      temperature: 0.2,
      input: [
        {
          role: "system",
          content: [{
            type: "input_text",
            text: `You shorten Etsy listing titles. Return ONLY the new title.
Rules: exactly ${target} words before the final "${suffix}" (which must stay exactly as is at the end); remove whole phrases or filler words, never leave a phrase cut in half (no dangling words like "Living", "Cozy", "Decor" at the end of a block); keep the first block (the main search phrase) intact; keep one comma separating the blocks; no word repeated; Title Case.`,
          }],
        },
        { role: "user", content: [{ type: "input_text", text: title }] },
      ],
    })
    const shortened = cleanText(response.output_text || "").replace(/^["']|["']$/g, "")
    if (shortened && titlePrefixWordCount(shortened, suffix) <= target) {
      return shortened
    }
  } catch (error) {
    console.warn("[seo] title shortening failed; using mechanical trim:", error instanceof Error ? error.message : error)
  }
  return title
}

/**
 * Títulos cortos (Frame TV salía con 12 palabras de un rango 13-14): se pide a la IA que
 * añada una frase de búsqueda completa y coherente, sin repetir raíces. Si no lo logra,
 * queda el título original.
 */
async function lengthenTitle(title: string, suffix: string, minTarget: number, maxTarget: number) {
  try {
    const response = await createResponse({
      model: "gpt-5.4-mini",
      temperature: 0.2,
      input: [
        {
          role: "system",
          content: [{
            type: "input_text",
            text: `You lengthen Etsy listing titles. Return ONLY the new title.
Rules: between ${minTarget} and ${maxTarget} words before the final "${suffix}" (which must stay exactly as is at the end); keep every existing block and the first block (the main search phrase) exactly as it is; add one complete, natural phrase that a buyer would really search (style, subject, room or season of the artwork), never filler or mood adjectives like "Beautiful", "Perfect", "Elegant", "Airy" or "Calm", and never words like "Buyers" or "Searching"; never repeat a word or word root already in the title; separate blocks with a comma where the phrase needs it; Title Case.`,
          }],
        },
        { role: "user", content: [{ type: "input_text", text: title }] },
      ],
    })
    const longer = cleanText(response.output_text || "").replace(/^["']|["']$/g, "")
    const count = longer ? titlePrefixWordCount(longer, suffix) : 0
    const firstBlock = title.split(",")[0].trim().toLowerCase()
    const maxCharacters = 140
    if (
      count >= minTarget && count <= maxTarget && longer.length <= maxCharacters &&
      longer.toLowerCase().startsWith(firstBlock) && longer.endsWith(suffix) && !hasNonSearchTitleWord(longer) &&
      repeatedTitleWordCount(longer) <= repeatedTitleWordCount(title)
    ) return longer
  } catch (error) {
    console.warn("[seo] title lengthening failed; keeping the short title:", error instanceof Error ? error.message : error)
  }
  return title
}

/** Último paso: si tras normalizar el título queda corto, se completa con una frase buscada. */
async function completeShortTitle(title: string, productConfig: ProductConfig) {
  if (productConfig.normalization_rules?.title_format === "png_design_commas") return title
  const suffix = getTitleSuffix(productConfig)
  const suffixWords = suffix.replace(/[()|]/g, "").split(/\s+/).filter(Boolean).length
  const minTarget = (productConfig?.title_rules?.word_rules?.min_words ?? 0) - suffixWords
  const maxTarget = (productConfig?.title_rules?.word_rules?.max_words ?? 15) - suffixWords
  if (!title || minTarget <= 0 || titlePrefixWordCount(title, suffix) >= minTarget) return title
  // El título ya lleva «| (Digital Download)» aunque la configuración diga «Digital Download»:
  // se exige el final real para que la IA no pierda el «|» ni los paréntesis.
  const fullSuffix = title.match(/\|\s*\(?digital download\)?\s*$/i)?.[0] ?? suffix
  return stripSubjectWordsFromTitle(await lengthenTitle(title, fullSuffix, minTarget, maxTarget))
}

function normalizeTitle(
  rawTitle: unknown,
  productConfig: ProductConfig,
  components: Record<string, unknown>,
  minWords = 13,
  maxWords = 15,
  maxCharacters = 140
) {
  if (productConfig.normalization_rules?.title_format === "png_design_commas") {
    return buildPngDesignTitle(
      rawTitle,
      components,
      minWords,
      maxWords,
      maxCharacters
    )
  }

  if (
    productConfig.normalization_rules?.title_format === "print_wall_art_commas" ||
    productConfig.normalization_rules?.title_format === "print_set_commas"
  ) {
    return buildPrintableWallArtTitle(
      rawTitle,
      components,
      productConfig,
      minWords,
      maxWords,
      maxCharacters
    )
  }

  let title = cleanText(rawTitle).replace(/\s+,/g, ",")

  if (!title) return ""

  const suffix = getTitleSuffix(productConfig)
  const productTerms = getProductTerms(productConfig)

  title = titleCase(title)

  const suffixPattern = new RegExp(`${escapeRegex(suffix)}$`, "i")

  if (!suffixPattern.test(title)) {
    // Quitar cualquier variante final ("(Digital Download)", "| Digital Download", "|") y poner el sufijo exacto.
    title = title
      .replace(/\s*\([^)]*\)\s*$/i, "")
      .replace(/\s*\|?\s*digital download\s*$/i, "")
      .replace(/\s*\|\s*$/, "")
      .trim()
    title += ` ${suffix}`
  }

  const hasProductTerm = productTerms.all.some((term) => {
    const pattern = new RegExp(escapeRegex(term), "i")
    return pattern.test(title)
  })

  if (!hasProductTerm && productTerms.preferred) {
    title = `${title.replace(suffixPattern, "").trim()} ${productTerms.preferred} ${suffix}`.trim()
  }

  const withoutSuffix = title.replace(suffixPattern, "").trim()

  let prefix = withoutSuffix
  if (prefix.includes(",")) {
    const firstComma = prefix.indexOf(",")
    const before = prefix.slice(0, firstComma).trim()
    const after = prefix.slice(firstComma + 1).replace(/,/g, "").trim()
    prefix = `${before}, ${after}`.trim()
  } else if (productConfig.normalization_rules?.comma_after_product_term) {
    for (const term of productTerms.all) {
      const pattern = new RegExp(escapeRegex(term), "i")
      if (pattern.test(prefix)) {
        prefix = prefix.replace(pattern, (match) => `${match},`)
        break
      }
    }
  }

  prefix = prefix.replace(/,+/g, ",").replace(/\s+,/g, ",").replace(/,\s*,/g, ",")
  prefix = prefix.replace(/,\s*$/, "").trim()

  let words = dedupeWordRoots(prefix.split(/\s+/).filter(Boolean))
  const suffixWords = suffix.replace(/[()|]/g, "").split(/\s+/).filter(Boolean).length

  if (words.length > maxWords - suffixWords) {
    words = words.slice(0, maxWords - suffixWords)
  }

  let normalized = `${words.join(" ")} ${suffix}`.replace(/\s+/g, " ").trim()

  const commaCount = (normalized.match(/,/g) || []).length
  if (commaCount === 0 && productConfig.normalization_rules?.comma_after_product_term) {
    for (const term of productTerms.all) {
      const pattern = new RegExp(escapeRegex(term), "i")
      if (pattern.test(normalized)) {
        normalized = normalized.replace(pattern, (match) => `${match},`)
        break
      }
    }
  } else if (commaCount > 1) {
    let usedComma = false
    normalized = normalized.replace(/,/g, () => {
      if (usedComma) return ""
      usedComma = true
      return ","
    })
  }

  normalized = normalized.replace(/\s+/g, " ").trim()
  normalized = normalized.replace(/\s+/g, " ").trim()

  const finalWords = normalized
    .replace(/[(),]/g, "")
    .split(/\s+/)
    .filter(Boolean)

  if (finalWords.length > maxWords) {
    const parts = normalized
      .replace(suffixPattern, "")
      .trim()
      .split(/\s+/)
    const allowed = Math.max(minWords, maxWords - suffixWords)
    normalized = `${parts.slice(0, allowed).join(" ")} ${suffix}`.replace(/\s+/g, " ").trim()
  }

  if (normalized.length > maxCharacters) {
    normalized = keepSuffixWithinLimit(normalized, suffix, maxCharacters)
  }

  return normalized
}

function normalizeTags(tags: unknown, maxTags = 13, maxChars = 20) {
  const values = Array.isArray(tags) ? tags : []
  const seen = new Set<string>()
  const result: string[] = []

  for (const tag of values) {
    let clean = cleanText(tag)
    if (!clean) continue

    // Un tag largo NO se recorta (quitar palabras cambia la búsqueda: "samsung christmas art"
    // → "samsung christmas"); se descarta y entra el siguiente de la lista.
    if (clean.length > maxChars) continue

    clean = cleanText(clean)
    if (!clean) continue

    const key = clean.toLowerCase()
    if (seen.has(key)) continue

    seen.add(key)
    result.push(clean)
  }

  return result.slice(0, maxTags)
}

function uniquePhrases(values: string[]) {
  const seen = new Set<string>()
  const result: string[] = []

  for (const value of values) {
    const cleaned = cleanText(value)
    if (!cleaned) continue

    const key = cleaned
      .toLowerCase()
      .replace(/[^\w\s]/g, "")
      .split(/\s+/)
      .map((word) => word.replace(/s$/i, ""))
      .join(" ")

    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(cleaned)
  }

  return result
}

const ATTRIBUTE_STOP_WORDS = new Set([
  "and",
  "art",
  "decor",
  "digital",
  "download",
  "for",
  "home",
  "in",
  "nursery",
  "of",
  "print",
  "printable",
  "room",
  "the",
  "wall",
  "with",
])

const ATTRIBUTE_SYNONYM_GROUPS = [
  ["animal", "animals", "zebra", "lion", "tiger", "bear", "bunny", "rabbit", "dog", "cat", "fox", "giraffe", "elephant", "dinosaur", "dragon", "bird", "fish", "whale"],
  ["beach", "coastal", "tropical", "ocean", "sea", "surf", "surfboard", "palm", "island"],
  ["fantasy", "sci", "dragon", "dinosaur", "magic", "mythical", "storybook"],
  ["flower", "flowers", "floral", "botanical", "blossom", "lotus", "cherry"],
  ["landscape", "scenery", "mountain", "river", "lake", "forest", "jungle", "lagoon", "garden", "nature"],
  ["celestial", "sun", "moon", "star", "stars", "rainbow", "cloud", "clouds", "sky"],
  ["minimalist", "minimal", "simple", "clean", "neutral"],
  ["contemporary", "modern", "abstract", "geometric", "graphic"],
  ["rustic", "farmhouse", "country", "primitive"],
  ["bohemian", "boho", "eclectic"],
]

const HOME_STYLE_OPTION_BOOSTS: Array<{
  optionWords: string[]
  evidenceWords: string[]
  boost: number
}> = [
  {
    optionWords: ["coastal", "tropical"],
    evidenceWords: ["beach", "coastal", "tropical", "ocean", "sea", "surf", "surfboard", "palm", "island"],
    boost: 12,
  },
  {
    optionWords: ["minimalist"],
    evidenceWords: ["minimalist", "minimal", "simple", "clean", "neutral", "airy"],
    boost: 8,
  },
  {
    optionWords: ["contemporary"],
    evidenceWords: ["contemporary", "modern", "abstract", "geometric", "graphic"],
    boost: 8,
  },
  {
    optionWords: ["country", "farmhouse"],
    evidenceWords: ["country", "farmhouse", "cottage", "pastoral", "barn", "farm", "meadow"],
    boost: 8,
  },
  {
    optionWords: ["lodge"],
    evidenceWords: ["lodge", "cabin", "woodland", "wildlife", "deer", "elk", "moose", "bear", "pine", "snowy", "mountain", "hunting"],
    boost: 10,
  },
  {
    optionWords: ["victorian"],
    evidenceWords: ["victorian", "baroque", "gilded", "ornate", "antique", "old master", "renaissance", "regency", "edwardian"],
    boost: 10,
  },
  {
    optionWords: ["rustic", "primitive"],
    evidenceWords: ["rustic", "primitive", "folk", "weathered", "handmade", "distressed"],
    boost: 8,
  },
  {
    optionWords: ["bohemian", "eclectic"],
    evidenceWords: ["bohemian", "boho", "eclectic", "macrame", "mandala"],
    boost: 6,
  },
]

const SUBJECT_FALLBACK_PRIORITY = [
  "Animal",
  "Beach & tropical",
  "Fantasy & Sci Fi",
  "Flowers",
  "Landscape & scenery",
  "Nature",
  "Celestial & astrology",
  "Kids & baby",
  "Abstract & geometric",
  "Architecture & cityscape",
  "Educational",
]

function flattenAttributeEvidence(values: unknown[]): string[] {
  const result: string[] = []

  for (const value of values) {
    if (Array.isArray(value)) {
      result.push(...flattenAttributeEvidence(value))
      continue
    }

    if (value && typeof value === "object") {
      result.push(
        ...flattenAttributeEvidence(
          Object.values(value as Record<string, unknown>)
        )
      )
      continue
    }

    const cleaned = cleanText(value)
    if (cleaned) result.push(cleaned)
  }

  return result
}

function tokenizeAttributeText(values: unknown[]) {
  const tokens = new Set<string>()
  const sources = flattenAttributeEvidence(values)

  for (const source of sources) {
    const words = source
      .toLowerCase()
      .replace(/&/g, " ")
      .replace(/[^\w\s-]/g, " ")
      .split(/\s+/)
      .map((word) => wordRoot(word))
      .filter((word) => word && !ATTRIBUTE_STOP_WORDS.has(word))

    for (const word of words) {
      tokens.add(word)
      for (const group of ATTRIBUTE_SYNONYM_GROUPS) {
        if (group.includes(word)) {
          group.map(wordRoot).forEach((synonym) => tokens.add(synonym))
        }
      }
    }
  }

  return tokens
}

function optionWordRoots(optionName: string) {
  return optionName
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^\w\s-]/g, " ")
    .split(/\s+/)
    .map((word) => wordRoot(word))
    .filter((word) => word && !ATTRIBUTE_STOP_WORDS.has(word))
}

function scoreAttributeOption(optionName: string, evidenceTokens: Set<string>) {
  const optionWords = optionWordRoots(optionName)
  let score = 0

  for (const word of optionWords) {
    if (evidenceTokens.has(word)) score += 4
    for (const token of evidenceTokens) {
      if (word.length > 3 && token.includes(word)) score += 1
      if (token.length > 3 && word.includes(token)) score += 1
    }
  }

  for (const group of ATTRIBUTE_SYNONYM_GROUPS) {
    const optionMatches = optionWords.some((word) => group.map(wordRoot).includes(word))
    const evidenceMatches = group.map(wordRoot).some((word) => evidenceTokens.has(word))
    if (optionMatches && evidenceMatches) score += 6
  }

  return score
}

function fallbackPriorityScore(optionName: string) {
  const normalized = normalizeAttributeName(optionName)
  const index = SUBJECT_FALLBACK_PRIORITY.findIndex(
    (item) => normalizeAttributeName(item) === normalized
  )
  return index === -1 ? 0 : SUBJECT_FALLBACK_PRIORITY.length - index
}

function fillSubjectOptions(
  selectedOptions: EtsyAttributePromptOption["options"],
  optionSet: EtsyAttributePromptOption,
  evidenceTokens: Set<string>
) {
  const targetCount = subjectTargetCount(selectedOptions.length, optionSet.max_values, optionSet.options.length)
  if (targetCount <= selectedOptions.length) return selectedOptions.slice(0, targetCount)

  const selectedIds = new Set(selectedOptions.map((option) => option.value_id))
  const ranked = optionSet.options
    .filter((option) => !selectedIds.has(option.value_id))
    .map((option, index) => ({
      option,
      index,
      score:
        scoreAttributeOption(option.name, evidenceTokens) * 10 +
        fallbackPriorityScore(option.name),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)

  const filled = [...selectedOptions]
  for (const candidate of ranked) {
    if (filled.length >= targetCount) break
    filled.push(candidate.option)
  }

  return filled
}

function buildPngDesignTitle(
  rawTitle: unknown,
  components: Record<string, unknown>,
  minWords: number,
  maxWords: number,
  maxCharacters: number
) {
  const suffix = "| (Digital Download)"
  const subjectiveWords = new Set([
    "adorable",
    "aesthetic",
    "amazing",
    "beautiful",
    "charming",
    "cute",
    "gorgeous",
    "lovely",
    "perfect",
    "stunning",
    "trendy",
    "unique",
  ])
  const repeatableWords = new Set(["a", "an", "and", "before", "for", "of", "the", "to", "with"])
  const countWords = (value: string) =>
    value.match(/[A-Za-z0-9]+(?:['-][A-Za-z0-9]+)*/g)?.length || 0

  const sanitizePrefix = (value: string) => {
    const seenRoots = new Set<string>()
    const result: string[] = []

    for (const token of value.split(/\s+/).filter(Boolean)) {
      const word = normalizeWord(token)
      const root = wordRoot(word)
      const carriesComma = token.includes(",")

      if (!root || subjectiveWords.has(root) || root === "digital" || root === "download") {
        if (carriesComma && result.length > 0 && !result[result.length - 1].endsWith(",")) {
          result[result.length - 1] += ","
        }
        continue
      }

      if (seenRoots.has(root) && !repeatableWords.has(root)) {
        if (carriesComma && result.length > 0 && !result[result.length - 1].endsWith(",")) {
          result[result.length - 1] += ","
        }
        continue
      }

      if (!repeatableWords.has(root)) seenRoots.add(root)
      result.push(token)
    }

    return result
      .join(" ")
      .replace(/\s+,/g, ",")
      .replace(/,+/g, ",")
      .replace(/,\s*,/g, ",")
      .replace(/^,|,$/g, "")
      .trim()
  }

  const structuredBlocks = [
    cleanText(components.buyer_search_phrase || components.niche_subject_phrase),
    cleanText(components.design_hook_phrase || components.complementary_phrase),
    cleanText(components.production_use_phrase || components.audience_use_phrase),
  ]
  const structuredTitle = structuredBlocks[0]
    ? `${structuredBlocks[0]} PNG${structuredBlocks[1] ? `, ${structuredBlocks[1]}` : ""}${structuredBlocks[2] ? `, ${structuredBlocks[2]}` : ""}`
    : ""

  // Preserve the model's polished commercial phrasing. Structured components are
  // a fallback only; rebuilding every pass used to overwrite good buyer language.
  const rawCandidate = cleanText(rawTitle)
  const weakCatalogLanguage = /\b(healthcare apparel|medical icons|versatile physical products?|commercial use graphic)\b/i
  let prefix = cleanText(
    weakCatalogLanguage.test(rawCandidate) && structuredTitle
      ? structuredTitle
      : rawCandidate || structuredTitle
  )
    .replace(/\s*\|?\s*\(?digital download\)?\s*$/i, "")
    .replace(/\bPNG\b/gi, (match, offset, source) => {
      const before = source.slice(0, offset)
      return /\bPNG\b/i.test(before) ? "" : match
    })
    .replace(/\s+,/g, ",")
    .replace(/,+/g, ",")
    .replace(/,\s*,/g, ",")
    .trim()

  if (!/\bPNG\b/i.test(prefix)) {
    const commaIndex = prefix.indexOf(",")
    prefix = commaIndex >= 0
      ? `${prefix.slice(0, commaIndex).trim()} PNG, ${prefix.slice(commaIndex + 1).trim()}`
      : `${prefix} PNG`
  }

  const visiblePhrase = cleanText(components.visible_phrase)
  prefix = sanitizePrefix(dropBrokenPhraseBlocks(titleCase(prefix).replace(/\bPng\b/g, "PNG"), visiblePhrase))

  if (!/\bPNG\b/i.test(prefix)) {
    const commaIndex = prefix.indexOf(",")
    prefix = commaIndex >= 0
      ? `${prefix.slice(0, commaIndex).trim()} PNG, ${prefix.slice(commaIndex + 1).trim()}`
      : `${prefix} PNG`
  }

  const targetPrefixWords = Math.max(1, maxWords - 2)
  const tokens = prefix.split(/\s+/).filter(Boolean)
  while (countWords(tokens.join(" ")) > targetPrefixWords) {
    tokens.pop()
  }
  prefix = tokens.join(" ").replace(/[,:;|-]+$/g, "").trim()

  const expansionSources = [
    components.production_use_phrase,
    components.audience_use_phrase,
    components.design_hook_phrase,
    components.complementary_phrase,
    "Sublimation Design",
    "Physical Product Graphic",
  ]

  for (const source of expansionSources) {
    if (countWords(`${prefix} ${suffix}`) >= minWords) break
    const phrase = cleanText(source)
    if (!phrase) continue

    const candidate = sanitizePrefix(dropBrokenPhraseBlocks(`${prefix}, ${titleCase(phrase)}`, visiblePhrase))
    const candidateWords = countWords(`${candidate} ${suffix}`)
    if (
      candidateWords <= maxWords &&
      candidateWords > countWords(`${prefix} ${suffix}`) &&
      `${candidate} ${suffix}`.length <= maxCharacters
    ) {
      prefix = candidate
    }
  }

  let normalized = `${prefix} ${suffix}`.replace(/\s+/g, " ").trim()
  while (normalized.length > maxCharacters && prefix.includes(" ")) {
    prefix = prefix.replace(/\s+\S+$/, "").replace(/[,:;|-]+$/g, "").trim()
    normalized = `${prefix} ${suffix}`
  }

  return normalized
}

function refineHomeStyleOption(
  selectedOptions: EtsyAttributePromptOption["options"],
  optionSet: EtsyAttributePromptOption,
  evidenceTokens: Set<string>
) {
  if (selectedOptions.length === 0) return selectedOptions
  const selected = selectedOptions[0]
  const selectedName = normalizeAttributeName(selected.name)

  const ranked = optionSet.options
    .map((option, index) => {
      let score = scoreAttributeOption(option.name, evidenceTokens) * 10
      const optionWords = optionWordRoots(option.name)

      for (const boost of HOME_STYLE_OPTION_BOOSTS) {
        const optionMatches = boost.optionWords
          .map(wordRoot)
          .some((word) => optionWords.includes(word))
        const evidenceMatches = boost.evidenceWords
          .map(wordRoot)
          .some((word) => evidenceTokens.has(word))
        if (optionMatches && evidenceMatches) score += boost.boost
      }

      return { option, index, score }
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)

  const best = ranked[0]
  if (!best || best.score <= 0) return selectedOptions

  const selectedScore =
    ranked.find((entry) => entry.option.value_id === selected.value_id)?.score || 0

  if (
    selectedName === "bohemian & eclectic" &&
    normalizeAttributeName(best.option.name) !== selectedName &&
    best.score >= selectedScore
  ) {
    return [best.option]
  }

  if (best.score >= selectedScore + 12) return [best.option]

  return selectedOptions
}

function normalizeKeywords5(
  list: unknown,
  analysis: Record<string, unknown>,
  productConfig: ProductConfig,
  title: string
) {
  const requested = Array.isArray(list) ? list : []
  const titlePhrases = cleanText(title)
    .split(",")
    .map((item) => cleanText(item))
    .filter(Boolean)
  const searchPhrases = Array.isArray(analysis.search_phrases)
    ? analysis.search_phrases.map((item) => cleanText(item))
    : []

  const keywordCoreSources = [
    cleanText((analysis as any).search_core),
    ...requested.map((item) => cleanText(item)),
    cleanText(analysis.search_intent),
    ...searchPhrases,
    cleanText(analysis.primary_subject),
    cleanText(analysis.secondary_subject),
    cleanText(titlePhrases[0]),
  ].filter(Boolean) as string[]

  const keywordSupportSources = [
    ...requested.map((item) => cleanText(item)),
    ...searchPhrases,
    cleanText(analysis.primary_subject),
    cleanText(analysis.secondary_subject),
    cleanText(analysis.style) && `${cleanText(analysis.style)} decor`,
    cleanText(analysis.decor_context) && `${cleanText(analysis.decor_context)} decor`,
    cleanText(analysis.mood) && `${cleanText(analysis.mood)} decor`,
    cleanText(titlePhrases[0]),
    cleanText(titlePhrases[1]),
    ...(productConfig.normalization_rules?.keyword_fallback_phrases || []),
  ].filter(Boolean) as string[]

  const mainKeyword =
    firstSearchPhrase(keywordCoreSources, 4) ||
    firstSearchPhrase(keywordSupportSources, 4) ||
    "Printable Artwork"

  const supportKeywords = uniquePhrases(
    keywordSupportSources
      .map((phrase) => cleanSearchPhrase(phrase, 4))
      .filter((phrase) => {
        const words = phrase.split(" ").filter(Boolean)
        return words.length >= 2 && words.length <= 4
      })
  ).filter((phrase) => phrase.toLowerCase() !== mainKeyword.toLowerCase())

  const normalized = uniquePhrases([mainKeyword, ...supportKeywords]).slice(0, 5)

  const finalFallbacks = [
    "nature artwork",
    "botanical decor",
    "gallery wall artwork",
    "home accent art",
    "statement artwork",
  ]

  while (normalized.length < 5) {
    const fallback = cleanSearchPhrase(finalFallbacks[normalized.length % finalFallbacks.length], 4)
    if (!fallback || normalized.some((item) => item.toLowerCase() === fallback.toLowerCase())) {
      break
    }
    normalized.push(fallback)
  }

  return normalized
}

const NEUTRAL_COLOR_FALLBACK = ["beige", "white", "brown", "gray", "grey", "black"]

/** Paleta de la IA (analysis.color_palette), en su orden, para elegir colores de Etsy. */
function paletteFromEvidence(evidence: unknown[]) {
  for (const item of evidence) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const palette = (item as Record<string, unknown>).color_palette
      if (Array.isArray(palette)) return palette.map((entry) => cleanText(entry).toLowerCase()).filter(Boolean)
    }
  }
  return []
}

/**
 * Primary color, Secondary color y Home style nunca quedan vacíos (revisión de drafts, 16/dic/2026):
 * si la IA no los devolvió, se eligen de la paleta y de la evidencia del diseño.
 */
function fillRequiredStyleAndColors(
  result: EtsyAttributeSelection[],
  optionSets: EtsyAttributePromptOption[],
  evidence: unknown[],
  evidenceTokens: Set<string>
) {
  const has = (name: string) => result.some((selection) => normalizeAttributeName(selection.displayName) === name)
  const push = (optionSet: EtsyAttributePromptOption, option: EtsyAttributePromptOption["options"][number]) => {
    result.push({
      propertyId: optionSet.property_id,
      displayName: optionSet.display_name,
      valueIds: [option.value_id],
      values: [option.name],
      scaleId: option.scale_id ? Number(option.scale_id) : null,
    })
  }
  const palette = paletteFromEvidence(evidence)

  for (const name of ["primary color", "secondary color"]) {
    const optionSet = optionSets.find((item) => normalizeAttributeName(item.display_name) === name)
    if (!optionSet || has(name)) continue
    const taken = new Set(
      result
        .filter((selection) => normalizeAttributeName(selection.displayName).endsWith(" color"))
        .flatMap((selection) => selection.valueIds)
    )
    const available = optionSet.options.filter((option) => !taken.has(option.value_id))
    const fromPalette = palette
      .map((color) => available.find((option) => color.split(/[\s-]+/).includes(normalizeAttributeName(option.name))))
      .find(Boolean)
    const fromNeutral = NEUTRAL_COLOR_FALLBACK
      .map((color) => available.find((option) => normalizeAttributeName(option.name) === color))
      .find(Boolean)
    const chosen = fromPalette || fromNeutral || available[0]
    if (chosen) push(optionSet, chosen)
  }

  const homeStyleSet = optionSets.find((item) => normalizeAttributeName(item.display_name) === "home style")
  if (homeStyleSet && !has("home style") && homeStyleSet.options.length > 0) {
    const ranked = homeStyleSet.options
      .map((option, index) => {
        let score = scoreAttributeOption(option.name, evidenceTokens) * 10
        const optionWords = optionWordRoots(option.name)
        for (const boost of HOME_STYLE_OPTION_BOOSTS) {
          const optionMatches = boost.optionWords.map(wordRoot).some((word) => optionWords.includes(word))
          const evidenceMatches = boost.evidenceWords.map(wordRoot).some((word) => evidenceTokens.has(word))
          if (optionMatches && evidenceMatches) score += boost.boost
        }
        return { option, index, score }
      })
      .sort((a, b) => b.score - a.score || a.index - b.index)
    const best = ranked[0].score > 0
      ? ranked[0].option
      : homeStyleSet.options.find((option) => normalizeAttributeName(option.name) === "contemporary") || ranked[0].option
    push(homeStyleSet, best)
  }
}

function normalizeEtsyAttributeSelections(
  rawSelections: unknown,
  optionSets: EtsyAttributePromptOption[],
  evidence: unknown[] = [],
  productType = ""
): EtsyAttributeSelection[] {
  if (!Array.isArray(rawSelections) || optionSets.length === 0) return []

  const evidenceTokens = tokenizeAttributeText([
    ...flattenAttributeEvidence(evidence),
    ...flattenAttributeEvidence(rawSelections),
  ])
  const optionSetById = new Map(optionSets.map((optionSet) => [optionSet.property_id, optionSet]))
  const optionSetByName = new Map(
    optionSets.map((optionSet) => [normalizeAttributeName(optionSet.display_name), optionSet])
  )
  const result: EtsyAttributeSelection[] = []

  for (const rawSelection of rawSelections) {
    if (!rawSelection || typeof rawSelection !== "object") continue
    const selection = rawSelection as Record<string, unknown>
    const propertyId = Number(selection.property_id || selection.propertyId)
    const displayName = cleanText(selection.display_name || selection.displayName)
    const optionSet =
      (Number.isInteger(propertyId) ? optionSetById.get(propertyId) : null) ||
      optionSetByName.get(normalizeAttributeName(displayName))

    if (!optionSet) continue

    const requestedValues = Array.isArray(selection.values)
      ? selection.values.map((value) => cleanText(value)).filter(Boolean)
      : []
    const optionsByName = new Map(
      optionSet.options.map((option) => [normalizeAttributeName(option.name), option])
    )
    const selectedOptions = uniquePhrases(requestedValues)
      .map((value) => optionsByName.get(normalizeAttributeName(value)))
      .filter((option): option is EtsyAttributePromptOption["options"][number] => Boolean(option))
      .slice(0, optionSet.max_values)

    const normalizedDisplayName = normalizeAttributeName(optionSet.display_name)
    const finalOptions =
      normalizedDisplayName === "subject"
        ? fillSubjectOptions(selectedOptions, optionSet, evidenceTokens)
        : normalizedDisplayName === "home style"
          ? refineHomeStyleOption(selectedOptions, optionSet, evidenceTokens)
          : normalizedDisplayName === "room"
            ? fillRoomOptions(selectedOptions, optionSet.options, optionSet.max_values, productType)
            : selectedOptions

    if (finalOptions.length === 0) continue

    const scaleIds = uniquePhrases(
      finalOptions
        .map((option) => (option.scale_id ? String(option.scale_id) : ""))
        .filter(Boolean)
    )
    const scaleId = scaleIds.length === 1 ? Number(scaleIds[0]) : null

    result.push({
      propertyId: optionSet.property_id,
      displayName: optionSet.display_name,
      valueIds: finalOptions.map((option) => option.value_id),
      values: finalOptions.map((option) => option.name),
      scaleId,
    })
  }

  const subjectOptionSet = optionSets.find(
    (optionSet) => normalizeAttributeName(optionSet.display_name) === "subject"
  )
  const hasSubject = result.some(
    (selection) => normalizeAttributeName(selection.displayName) === "subject"
  )

  const roomOptionSet = optionSets.find(
    (optionSet) => normalizeAttributeName(optionSet.display_name) === "room"
  )
  if (roomOptionSet && !result.some((selection) => normalizeAttributeName(selection.displayName) === "room")) {
    const rooms = fillRoomOptions([], roomOptionSet.options, roomOptionSet.max_values, productType)
    if (rooms.length > 0) {
      result.push({
        propertyId: roomOptionSet.property_id,
        displayName: roomOptionSet.display_name,
        valueIds: rooms.map((option) => option.value_id),
        values: rooms.map((option) => option.name),
        scaleId: null,
      })
    }
  }

  fillRequiredStyleAndColors(result, optionSets, evidence, evidenceTokens)

  if (subjectOptionSet && !hasSubject) {
    const finalOptions = fillSubjectOptions([], subjectOptionSet, evidenceTokens)
    if (finalOptions.length > 0) {
      const scaleIds = uniquePhrases(
        finalOptions
          .map((option) => (option.scale_id ? String(option.scale_id) : ""))
          .filter(Boolean)
      )
      const scaleId = scaleIds.length === 1 ? Number(scaleIds[0]) : null

      result.push({
        propertyId: subjectOptionSet.property_id,
        displayName: subjectOptionSet.display_name,
        valueIds: finalOptions.map((option) => option.value_id),
        values: finalOptions.map((option) => option.name),
        scaleId,
      })
    }
  }

  return result
}

function fillTemplate(template: string, keywords5: string[], productType = "") {
  if (productType) return fillDescriptionTemplate(template, keywords5, productType)
  let output = template

  for (let i = 0; i < 5; i++) {
    output = output.replaceAll(`KEYWORD_${i + 1}`, keywords5[i] || "")
  }

  return output
}

function appendListingId(description: string, listingId: string | null) {
  const cleanListingId = cleanText(listingId)
  if (!cleanListingId) return description

  const shortCode = cleanListingId.split("-").pop() || cleanListingId
  const marker = cleanText(shortCode)
  const normalized = description.trim()

  if (!normalized) return marker
  if (normalized.includes(marker)) return normalized

  // Justo debajo de la última línea, sin línea en blanco.
  return `${normalized}\n${marker}`
}

// Red de seguridad para el alt text: si una foto se quedó sin texto (el modelo a
// veces omite las imágenes fijas o informativas), se pide de nuevo para ESA foto
// sola, enviando solo su imagen. Así nunca se cruza el texto de una foto con otra.
async function fillMissingAltTexts({
  productConfig,
  listingTitle,
  media,
  images,
}: {
  productConfig: ProductConfig
  listingTitle: string
  media: Array<{ id: string; position: number; alt_text: string }>
  images: Array<{ id: string; position: number; dataUrl: string }>
}) {
  const minAlt = productConfig?.image_rules?.alt_text?.min_characters ?? 200
  const maxAlt = productConfig?.image_rules?.alt_text?.max_characters ?? 250
  const filled = []
  for (const item of media) {
    if (cleanText(item.alt_text).length >= Math.min(80, minAlt)) {
      filled.push(item)
      continue
    }
    const image = images.find((candidate) => candidate.id === item.id)
    if (!image) throw new Error(`Alt text missing for image ${item.position} and its image is not available.`)
    let altText = ""
    for (let attempt = 0; attempt < 2 && !altText; attempt += 1) {
      const response = await createResponse({
        model: "gpt-5.4-mini",
        temperature: 0.2,
        input: [
          {
            role: "system",
            content: [{
              type: "input_text",
              text: `You write Etsy image alt text for one listing photo of a digital art product.
Describe exactly what THIS image shows (scene, artwork, any visible text or layout such as a size guide, a features panel or an artwork preview), naturally including the main search phrase of the listing once.
The photo at position 2 is the Artwork Preview: a flat, straight-on view of the final digital file itself, with no room, wall, frame, furniture or hands. Its alt text must describe only the artwork as a flat preview of the downloadable file, never a room scene.
${minAlt}-${maxAlt} characters, one or two plain sentences, no quotes, no hashtags, no emojis, do not start with "Image of" or "Picture of".
Return only the alt text.`,
            }],
          },
          {
            role: "user",
            content: [
              { type: "input_text", text: `Listing title: ${listingTitle}
Photo position in the listing: ${item.position}` },
              { type: "input_image", image_url: image.dataUrl, detail: "auto" },
            ],
          },
        ],
      })
      altText = clampAltText(String(response.output_text || "").replace(/^["']|["']$/g, ""), minAlt, maxAlt)
    }
    if (!altText) throw new Error(`Alt text could not be generated for image ${item.position}.`)
    filled.push({ ...item, alt_text: altText })
  }
  return filled
}

async function rewriteTitleAndAltTexts({
  productConfig,
  listingTitle,
  analysis,
  mediaDrafts,
}: {
  productConfig: ProductConfig
  listingTitle: string
  analysis: Record<string, unknown>
  mediaDrafts: Array<{
    id: string
    position: number
    alt_text: string
  }>
}) {
  if (mediaDrafts.length === 0) {
    return {
      title: listingTitle,
      media: mediaDrafts,
    }
  }

  const minAlt = productConfig?.image_rules?.alt_text?.min_characters ?? 200
  const maxAlt = productConfig?.image_rules?.alt_text?.max_characters ?? 250

  const systemPrompt = `
You are polishing an Etsy listing title and rewriting Etsy listing image alt text for a digital art product.

YOUR TITLE GOAL
- Keep the original title strategy and search intent intact.
- Improve coherence, readability, and phrasing.
- Remove awkward redundancy and clumsy wording.
- Do not turn the title into a completely new title.
- Preserve the product type and overall keyword intent.
- For wall art ratio products, avoid redundant constructions such as "Printable Print" or repeated product nouns.
- For PNG Designs, never repeat the same meaningful word or close grammatical form. Preserve the design's meaning, then use complementary terms or synonyms across the title blocks.
- For PNG Designs, think like the buyer searching Etsy, not like an image-captioning system. The title must target a realistic product-intent query.
- For PNG Designs, the first title block must be the strongest buyer search phrase combining the niche with the season, audience, subject, or intended physical product when relevant, such as "Halloween Nurse Shirt PNG". A physical-product word describes what the PNG is intended to make; never imply that the listing delivers that physical item.
- For PNG Designs, visible text may appear only as a complementary phrase when it has 4 words or fewer and adds useful search meaning. Never copy a long sentence or paragraph from the artwork into the title.
- For PNG Designs, remove subjective promotional adjectives such as cute, aesthetic, beautiful, perfect, lovely, adorable, stunning, gorgeous, amazing, unique, charming, or trendy. Those ideas belong in the description, not the title.
- For PNG Designs, never leave a broad word such as Healthcare, Gift, Design, Graphic, or Sublimation dangling by itself at the end of a title block. Attach it to a meaningful buyer phrase.
- For PNG Designs, prefer natural buyer vocabulary such as nurse shirt, teacher tee, mug design, or sublimation design. Avoid catalog-like abstractions such as "medical icons for healthcare apparel" when a direct shopping phrase exists.
- Keep the title commercially strong, polished, and natural.

YOUR GOAL
- Rewrite each alt text so it sounds fully natural, human, and coherent.
- Describe what is actually visible in the image.
- Integrate relevant listing keywords naturally, without stuffing.
- Make each image sound unique.

STRICT RULES
- Each alt text must be between ${minAlt} and ${maxAlt} characters.
- Do not append keyword fragments or keyword lists.
- Do not repeat the exact same keyword phrase across every image.
- Use complete sentences or one coherent sentence only.
- Keep the original image id and position exactly.
- Preserve image-specific differences such as framed mockup, room scene, promo graphic, size guide, or tabletop styling.
- The photo at position 2 is the Artwork Preview: a flat, straight-on view of the final digital file itself, with no room, wall, frame, furniture or hands. Its alt text must describe only the artwork as a flat preview of the downloadable file, never a room scene.

OUTPUT
- Return ONLY valid JSON.
- Do not add markdown.
- Do not add commentary.
  `

  const userPrompt = `
product_config:
${JSON.stringify(productConfig)}

listing_title:
${listingTitle}

listing_analysis:
${JSON.stringify(analysis)}

Polish the title and rewrite the following alt text drafts into polished final alt text:
${JSON.stringify(mediaDrafts)}

Return JSON in this exact shape:
{
  "title": "",
  "media": [
    { "id": "", "position": 0, "alt_text": "" }
  ]
}
`

  const response = await createResponse({
    model: "gpt-5.4-mini",
    text: { format: { type: "json_object" } },
    temperature: 0.2,
    input: [
      {
        role: "system",
        content: [{ type: "input_text", text: systemPrompt }],
      },
      {
        role: "user",
        content: [{ type: "input_text", text: userPrompt }],
      },
    ],
  })

  const raw = response.output_text || ""
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")

  if (start === -1 || end === -1) {
    return {
      title: listingTitle,
      media: mediaDrafts,
    }
  }

  const parsed = JSON.parse(raw.slice(start, end + 1))
  const rewrittenMedia = Array.isArray(parsed.media) ? parsed.media : []
  const polishedTitle = cleanText(parsed.title) || listingTitle

  return {
    title: polishedTitle,
    media: mediaDrafts.map((draft) => {
      const found =
        rewrittenMedia.find((entry: any) => entry.id === draft.id) ||
        rewrittenMedia.find((entry: any) => entry.position === draft.position)

      return {
        ...draft,
        alt_text: clampAltText(found?.alt_text || draft.alt_text || "", minAlt, maxAlt),
      }
    }),
  }
}

function buildTitleFromComponents(
  components: Record<string, unknown>,
  productConfig: ProductConfig
) {
  const suffix = getTitleSuffix(productConfig)
  if (productConfig.normalization_rules?.title_format === "png_design_commas") {
    const buyerSearchPhrase = cleanText(
      components.buyer_search_phrase || components.niche_subject_phrase
    )
    const designHookPhrase = cleanText(
      components.design_hook_phrase || components.complementary_phrase
    )
    const productionUsePhrase = cleanText(
      components.production_use_phrase || components.audience_use_phrase
    )

    return `${buyerSearchPhrase} PNG${designHookPhrase ? `, ${designHookPhrase}` : ""}${productionUsePhrase ? `, ${productionUsePhrase}` : ""} ${suffix}`
      .replace(/\s+/g, " ")
      .replace(/\s+,/g, ",")
      .trim()
  }

  const productTerm =
    cleanText(components.product_term) ||
    getProductTerms(productConfig).preferred ||
    cleanText(productConfig.product_name)

  const parts = [
    cleanText(components.style),
    cleanText(components.primary_subject),
    cleanText(components.secondary_subject),
    productTerm,
  ].filter(Boolean)

  const decorContext = cleanText(components.decor_context)

  const prefix = decorContext ? `${parts.join(" ")}, ${decorContext}` : parts.join(" ")
  return `${prefix} ${suffix}`.replace(/\s+/g, " ").trim()
}

export type GenerateEtsySeoInput = {
  productType: string
  draftListingId: string
  /** URL pública de la imagen del diseño completo. */
  designUrl: string
  mockups: Array<{ id: string; position: number; url: string }>
  /** Prompt con el que se generó el diseño (Midjourney o Kittl). */
  midjourneyPrompt: string
  /** Código del producto; se añade al final de la descripción. */
  listingId: string | null
  /** Investigación de keywords hecha por Claude (Alura) para este diseño. */
  keywordResearch?: string | null
  /** Lecciones aprendidas en las revisiones y activadas por el propietario. */
  shopLessons?: string[]
}

export type EtsySeoResult = {
  title: string
  description_keywords_5: string[]
  description_final: string
  tags_13: string[]
  etsy_attributes: EtsyAttributeSelection[]
  media: Array<{ id: string; position: number; alt_text: string }>
}

export async function generateEtsySeo(body: GenerateEtsySeoInput): Promise<EtsySeoResult> {
  {
    const { designUrl, mockups = [], midjourneyPrompt, listingId } = body
    const draftListingId = cleanText(body.draftListingId)
    const productType = normalizeProductType(body.productType)

    const configPath = path.join(process.cwd(), "product_configs", `${productType}.json`)
    const rawProductConfig = JSON.parse(fs.readFileSync(configPath, "utf-8")) as ProductConfig
    const productConfig = resolveProductConfig(rawProductConfig)
    const seoKnowledge = loadSeoKnowledge(productType)

    const templatePath = path.join(
      process.cwd(),
      "templates",
      productConfig.description_rules.template_file
    )
    const descriptionTemplate = fs.readFileSync(templatePath, "utf-8")
    const etsyAttributeOptions = await loadEtsyAttributeOptionsForDraft({
      draftListingId,
      productType,
    })
    if (etsyAttributeOptions.length === 0) {
      throw new Error("No dynamic Etsy attribute options were found for this draft category.")
    }

    const designDataUrl = await fetchRemoteImageAsDataUrl(designUrl, "primary design image")
    const mockupInputs = await Promise.all(
      mockups.map(async (img: any) => ({
        id: img.id,
        position: img.position,
        dataUrl: await fetchRemoteImageAsDataUrl(
          img.url,
          `mockup ${img.position || img.id || "image"}`
        ),
      }))
    )

    const systemPrompt = `
You are an elite Etsy SEO strategist working across multiple digital Etsy products.

Your workflow is:
1. Read the product configuration carefully.
2. Analyze the design image and the Midjourney prompt together.
3. Extract the strongest searchable signals for Etsy.
4. Generate a coherent SEO package for the current product.

ANALYSIS PRINCIPLES
- Use the image as the source of truth for what is visually present.
- Use the Midjourney prompt to clarify style, subject intent, mood, and missing visual clues.
- Do not copy Midjourney syntax, weights, parameters, aspect ratios, or camera jargon into the final SEO.
- Think like an Etsy SEO expert, not like an image captioning model.
- Before writing the title, silently ask: "What would a buyer type to find a design like this, and what finished physical product do they intend to create?"
- Treat visual description as evidence, not as the title outline. Translate that evidence into real buyer search language.
- Prefer concrete, searchable language over vague aesthetic filler.
- Choose terms that describe what buyers would actually search for on Etsy.

TITLE STRATEGY
- Build a title that feels intentional, searchable, and coherent.
- Follow the title rules from product_config exactly.
- Use seo_market_reference_examples only as market guidance for title shape, phrase flow, and title-to-tag relationship.
- Do not copy reference titles or tags verbatim unless the phrase is a normal generic Etsy search phrase.
- Let the reference examples improve the natural connection between keyword clusters, so the title reads like a human searchable phrase rather than disconnected keywords.
- Use the strongest subject, style, and decor context discovered from the image plus prompt.
- Avoid stuffing disconnected words together.
- Avoid awkward phrases such as "Printable Print", repeated product nouns, or keyword chunks with no connector.
- Do not repeat a meaningful word anywhere in the title. If a visible phrase already contains a word such as coffee or nurse, use complementary language such as caffeine, healthcare, CNA, caregiver, medical worker, mug, apparel, or profession-specific terms later instead of repeating it.
- Do not use subjective promotional adjectives in titles, including cute, aesthetic, beautiful, perfect, lovely, adorable, stunning, gorgeous, amazing, unique, charming, or trendy. Put that language in the description when useful.
- Prefer a strong search phrase cluster over decorative adjectives.
- If the product rules require a full word budget, use as much of that allowed budget as possible without breaking coherence.
- Every title, for every product, ends with " | (Digital Download)": the "|" separates the title itself from the delivery type. The "|" does not count as a word.
- For wall art ratio products, think in 3 clear blocks: subject cluster ending in "Print", style/decor cluster ending in "Wall Art", and a final "| (Digital Download)" suffix.
- For wall art ratio products, build title_components as buyer-search phrases, not loose words:
  1. search_core / subject_phrase = the strongest 2-4 word visual search phrase without product terms.
  2. style_phrase = the art style or visual category that makes the piece searchable.
  3. decor_phrase = a searched decor phrase naming the room, season, occasion or decor style (for example "Spring Bird", "Cottage Wall", "Baby Room", "Lodge Cabin Wall") without repeating the product term. Never mood adjectives (elegant, airy, calm, refined, nostalgic, serene, timeless) and never words about buyers or searching.
- The title should read like: "[meaningful subject phrase] Print, [style phrase] Wall Art, [decor phrase] Decor | (Digital Download)" while staying inside the product_config word and character limits.

PRODUCT-SPECIFIC SEO INTENT
- For horizontal_wall_art, treat the product as standard wall art for SEO. Do not mention horizontal, wide, orientation, ratio, dimensions, or landscape as a product orientation in the title, tags, or description keywords. Use landscape only when the artwork is genuinely a landscape scene.
- For nursery_wall_art, keep the same wall art title structure, but make the buyer intent nursery-specific. Include nursery, baby room, kids room, or playroom intent naturally once in the title, preferably in the decor phrase, and avoid repeating nursery/baby/kids roots across the title.
- For nursery_wall_art, tags and description keywords should acknowledge the nursery niche without becoming repetitive. Use nursery intent as one part of the SEO mix, then keep the rest focused on subject, style, mood, color, and decor context.
- For nursery_bundle, the product is a SET OF 3 different nursery prints sold together (3 designs, each in 5 sizes). The design image shows the 3 designs side by side; describe the set as a whole: its shared theme, subjects, palette and style. Never describe it as a single print.
- For nursery_bundle, title_components.search_core must name the shared theme or the main subjects of the set (for example "Woodland Animal", "Hot Air Balloon", "Safari Animals"), title_components.style_phrase the shared art style (watercolor, boho, pastel, vintage...), and title_components.decor_phrase the nursery or kids-room intent. The title is built as "[theme] Prints, Set of 3 [style] Wall Art, [decor] Decor | (Digital Download)"; do not add "set", "3", "trio" or "bundle" to the components.
- For nursery_bundle, build title_components from the brief's measured research before generic words: style_phrase should be a searched phrase when one fits (for example "Watercolor Animal" from "watercolor animal art"), and decor_phrase the most searched niche nursery phrase in the research (for example "Travel Nursery" from "travel nursery") instead of a bare "Nursery" or "Children's". Prefer phrases with real search volume and moderate or low competition.
- For nursery_bundle tags, avoid ultra-broad tags with millions of competing listings or mostly physical-gift intent ("kids room decor", "baby shower gift") and ambiguous ones that lose the decor intent ("hot air balloon" alone); prefer specific nursery phrases with real searches ("travel nursery", "nursery gallery wall", "nursery wall art set").
- For nursery_bundle, include set intent in tags and description keywords: at most 2-3 tags such as "set of 3 prints", "nursery print set", "nursery wall art set", "gallery wall set", "printable nursery set"; the rest of the tags cover the theme, subjects, style, palette and nursery/baby/kids room intent without repeating roots.
- For png_designs, treat the uploaded transparent graphic as a reusable design for finished physical products, not as wall art and not as a T-shirt-only product. However, when one intended product forms a strong real buyer query, it may lead the title, for example "Halloween Nurse Shirt PNG".
- For png_designs, identify visible text accurately, but treat it as supporting information rather than the primary title strategy.
- For png_designs, lead with the strongest realistic buyer query, followed by PNG. Build that query from the most commercially important combination of niche, season, audience, subject, and intended finished product. Do not mechanically lead with the largest object in the image.
- For png_designs, create a natural three-part title: (1) buyer search phrase ending in PNG, (2) differentiating design hook or short visible phrase, and (3) searchable subject plus production use, followed by the exact suffix "| (Digital Download)".
- For png_designs, title_components.buyer_search_phrase must be a coherent 3-5 word phrase without PNG or file-format terms. It should resemble a query a buyer would genuinely type, such as "Halloween Nurse Shirt" rather than "Medical Icons".
- For png_designs, title_components.design_hook_phrase must be 2-4 words and may use the exact visible phrase only when it is short, legible, relevant, and commercially useful; otherwise express the concept, humor, season, or differentiator.
- For png_designs, title_components.production_use_phrase must be a coherent 2-4 word phrase joining a concrete subject, audience, or production use. Never output disconnected object inventories such as "Stethoscope Cap".
- For png_designs, do not use formal category language such as "healthcare apparel", "versatile physical product", or "commercial use graphic" merely to fill the word target. Prefer a direct long-tail phrase that carries search intent.
- For png_designs, use exactly 13 or 14 words including "Digital Download", prefer 14, use PNG exactly once, and do not make Sublimation Design mandatory. Every meaningful word root should appear only once. Vary complementary terms such as sublimation design, shirt graphic, printable graphic, commercial use, profession, hobby, season, and recipient only when they genuinely fit.
- For png_designs, never describe the file as SVG, editable, layered, a cut file, or a physical product.
- Before returning a png_designs title, verify all three questions: Could a real buyer plausibly type the opening phrase? Does the rest distinguish this exact design? Is it unmistakable that the item sold is a digital PNG rather than the pictured physical product? Rewrite the title if any answer is no.

SELLER KEYWORD RESEARCH
- seller_keyword_research, when present, holds real Etsy search data (monthly searches, competition, trend) chosen for this exact design before it was created.
- Prefer the primary keyword's search intent as the opening buyer phrase of the title and in KEYWORD_1 whenever it matches what is visible. Research keywords are search intent, not text to paste: adapt plurals, word order and the product noun so they read naturally and match what is sold (a Frame TV artwork is not a "print"; "vintage santa claus prints" becomes "Vintage Santa Claus Frame TV Art" in a title or "vintage Santa Claus painting" in a sentence).
- Use secondary keywords as tags or description keywords when they fit the artwork. Never force a keyword that contradicts the image.
- Tag candidates carry real monthly searches and competition: when two tags are equally relevant to the image, prefer the one with more searches and lower competition. They complement your own tag ideas; they are not a list to copy.
- Competitor listings are top sellers for the primary keyword. Treat tags repeated across several of them, or used by the higher-selling ones, as proven search terms for this niche, and reuse them only when they describe this artwork. Never copy a competitor title or a full tag set, and never use another shop's brand or name.
- Tags must stay within 20 characters; shorten or rephrase a longer candidate instead of truncating it mid-word.

DESCRIPTION KEYWORDS STRATEGY
- Generate exactly 5 keyword phrases.
- These phrases must strengthen the existing description template.
- KEYWORD_1 must be the strongest Etsy search phrase for this listing, even if it is long-tail, but it must not include format/product terms already provided by the template such as "print", "wall art", "printable", "digital download", or "instant download". It heads the description, so it must name what the artwork shows ("Vintage Christmas Sleigh", "Old World Santa") and still make sense on its own: never the leftover of a keyword after removing those terms ("christmas wall art for tv" must not become "Christmas Tv").
- For nursery_wall_art, KEYWORD_1 should usually carry the strongest nursery-relevant buyer intent while still avoiding repeated product terms from the template.
- For nursery_bundle, KEYWORD_1 must carry the set intent plus the theme (for example "woodland nursery print set"), and the other keywords describe the set's subjects, style and nursery intent. Never write a keyword in singular "print" form that implies one artwork.
- For png_designs, KEYWORD_1 must be the strongest niche, phrase, subject, profession, season, or audience search phrase. Do not waste a keyword slot on generic format terms such as PNG, digital download, instant download, printable file, or sublimation file.
- Each keyword must have a distinct role and should not feel generic or repetitive.
- Keywords must fit the template naturally. Each one is inserted verbatim into a sentence of the description template, e.g. "this beautiful KEYWORD_2 designed for…", "this KEYWORD_3 turns your screen…", "anyone searching for KEYWORD_4 that feels…", "high-quality KEYWORD_5 that…". So every keyword (except KEYWORD_1, which heads the description) must be a complete, grammatical, SINGULAR noun phrase that reads correctly after "this beautiful" and after "high-quality", e.g. "old world Santa painting", "Christmas art for Samsung Frame TV". Never a plural ("prints"), never a fragment ("christmas art samsung frame"), never a keyword that names a different product than the one sold.
- Read each finished template sentence in your head before answering; if it is not natural English, rewrite that keyword.

TAG STRATEGY
- Generate 16 tags ordered from best to worst (the first 13 valid ones are used; the extras replace any that fail validation). Every tag must be 20 characters or fewer as written. Never shorten a longer search phrase by dropping or cutting words ("samsung christmas art" → "samsung christmas", "christmas wall art for tv" → "christmas wall tv"): that creates a phrase nobody searches. Use a different real phrase that fits in 20 characters instead (e.g. "samsung xmas art", "christmas tv art").
- Follow the product configuration.
- Use seo_market_reference_examples to understand which tag phrases naturally belong with successful titles in this product type.
- Do not copy an entire reference tag set; adapt the tag mix to the current artwork, title, and search intent.
- Every tag must be a phrase a buyer would actually type into Etsy search. Prefer tags backed by seller_keyword_research (searches, competition) or repeated across competitor listings. Avoid invented descriptive phrases nobody searches (made-up combinations of adjectives and nouns with no research behind them), near-duplicates of another tag (the same words in a different order), and very broad category tags with enormous competition ("christmas decor") unless nothing more specific fits.
- Keep the current good balance across product, style, subject, decor, and digital format.
- For horizontal_wall_art, do not create orientation tags such as "horizontal art" or "wide wall art"; keep tags about the artwork and buyer search intent.
- For nursery_wall_art, include only a small number of nursery/baby/kids-room intent tags, then prioritize subject and style tags that fit the design.
- For png_designs, balance niche, audience, visible phrase, subject, style, season, and physical-use intent. Avoid repeating PNG or sublimation across several tags.

ETSY ATTRIBUTE STRATEGY
- If etsy_attribute_options is empty, return an empty etsy_attributes array.
- If etsy_attribute_options contains properties, choose values only from the exact option names provided for each property.
- Never invent an Etsy attribute value and never return a value that is not listed in etsy_attribute_options.
- Fill Primary color and Secondary color whenever they are offered. Use the actual colors of the artwork, not mockup props. Primary color is the color that covers the largest area of the artwork (often the background or setting), not the color of a small focal element; the focal element's color can be the Secondary color. Never fill Frame color: the files are digital and unframed.
- Always fill Room when it is offered, with at least 4 rooms (or the allowed maximum if lower): choose every room where this artwork genuinely fits, up to the allowed maximum (e.g. living room, bedroom, office, entryway, kitchen & dining for general decor). For nursery_wall_art and nursery_bundle use Nursery, Kids and Bedroom plus the closest coherent extra (e.g. Game room as a playroom); never Dorm, Office, Laundry or Kitchen & dining for baby or children's art.
- Always fill Home style with the closest available style.
- Choose Home Style from the actual visual style, subject matter, and buyer decor intent of the artwork. Do not default to "Bohemian & eclectic"; use it only when the design is genuinely boho or eclectic. If the artwork clearly has beach, ocean, surf, palm, island, or tropical cues, prefer "Coastal & tropical" when available. If it is clean/simple, consider "Minimalist" or "Contemporary" when available. Do not default to "Rustic & primitive" either: use it only for naive folk art, primitive/country-store style or distressed hand-painted signs. For vintage or antique paintings choose by the scene and the buyer: woodland wildlife, cabins, mountains or snowy pine forests (deer, reindeer, elk, bears, moose) → "Lodge"; neutral farmhouse, pastoral, country or cozy cottage scenes → "Country & farmhouse"; ornate old-master, gilded or Victorian-era subjects → "Victorian"; calm, sparse, neutral compositions with lots of empty space → "Minimalist".
- Choose Subject (or Art subject): at least 2 values, and a 3rd whenever one is genuinely coherent. Analyze what the artwork represents and pick the most specific matching value first, then the next closest ones. After choosing two, always go through the whole option list again looking for a third that truly describes something visible in the artwork (a Santa Claus scene: people & portrait, landscape & scenery, fantasy; a reindeer in a forest: animal, landscape & scenery, plants & trees). Return only 2 when no remaining option describes the artwork; never add a filler value just to reach 3, and never a value that contradicts the image (no "Nautical" without sea, boats or coast; no "Animal" without an animal; no "Stars & celestial" without visible stars, moon or planets — fairy lights, glowing windows or bokeh are not stars).
- Choose Room only when the property is included in etsy_attribute_options.
- Choose Holiday and Occasion (for every product type) only when the artwork has explicit, confident evidence, e.g. Santa Claus, a decorated Christmas tree or Christmas village means Holiday "Christmas"; pumpkins and ghosts mean "Halloween". Omit either property completely when the connection is weak or merely possible.
- Occasion is the life event the artwork itself is about (a nursery print for a baby shower, wedding rings or vows for a wedding, a retirement saying, a pet memorial for pet loss). Never use "Housewarming" or "Moving" just because the item is home decor or could be a gift: almost all wall art could be, so it says nothing. For seasonal or landscape art, Occasion is normally omitted.
- Holiday and Occasion are the only attributes you may skip (when the theme is not evident). Every other offered property must receive the closest coherent value.

ALT TEXT STRATEGY
- Analyze each mockup independently.
- The photo at position 2 is the Artwork Preview: a flat, straight-on view of the final digital file itself, with no room, wall, frame, furniture or hands. Its alt text must describe only the artwork as a flat preview of the downloadable file, never a room scene.
- Describe what is actually visible in that image first.
- Use listing keywords only when they fit naturally.
- Keep each alt text unique and image-specific.
- Maintain the original image id and position.
- Obey the product-specific alt text character range strictly.
- Rotate keyword emphasis across images instead of repeating the exact same product phrase every time.

OUTPUT
- Return ONLY valid JSON.
- Do not add markdown.
- Do not add commentary.
`

    const userPrompt = `
product_config:
${JSON.stringify(productConfig)}

seo_market_reference_examples:
${JSON.stringify(seoKnowledge)}

description_template:
${descriptionTemplate}

etsy_attribute_options:
${JSON.stringify(etsyAttributeOptions)}

midjourney_prompt:
${midjourneyPrompt}

seller_keyword_research:
${body.keywordResearch || "none"}

shop_lessons (rules the shop owner approved after reviewing earlier listings; follow every one of them, and when one conflicts with the general guidance above, the lesson wins):
${body.shopLessons?.length ? body.shopLessons.map((lesson) => `- ${lesson}`).join("\n") : "none"}

IMPORTANT IMAGE MAPPING RULES:
- Use the exact mockup id provided.
- Do NOT invent, rename, omit, or reorder ids.
- Each uploaded image must appear exactly once in media when mockups are provided.
- Keep the exact position value provided for each image.

Return JSON in this exact shape:

{
  "analysis": {
    "visible_phrase": "",
    "buyer_search_phrase": "",
    "design_hook_phrase": "",
    "production_use_phrase": "",
    "niche_subject_phrase": "",
    "complementary_phrase": "",
    "audience_use_phrase": "",
    "primary_subject": "",
    "secondary_subject": "",
    "niche": "",
    "audience": "",
    "style": "",
    "decor_context": "",
    "mood": "",
    "color_palette": [],
    "search_intent": "",
    "physical_product_uses": [],
    "search_phrases": []
  },
  "title_components": {
    "buyer_search_phrase": "",
    "design_hook_phrase": "",
    "production_use_phrase": "",
    "niche_subject_phrase": "",
    "complementary_phrase": "",
    "audience_use_phrase": "",
    "search_core": "",
    "subject_phrase": "",
    "style_phrase": "",
    "decor_phrase": "",
    "style": "",
    "primary_subject": "",
    "secondary_subject": "",
    "decor_context": "",
    "product_term": ""
  },
  "title": "",
  "description_keywords_5": [],
  "description_final": "",
  "tags_13": [],
  "etsy_attributes": [
    { "property_id": 0, "display_name": "", "values": [] }
  ],
  "media": [
    { "id": "", "position": 0, "alt_text": "" }
  ]
}
`
    const responseContent = [
      { type: "input_text" as const, text: userPrompt },
      { type: "input_text" as const, text: "PRIMARY DESIGN IMAGE" },
      { type: "input_image" as const, image_url: designDataUrl, detail: "auto" as const },
      ...mockupInputs.flatMap((img: any) => [
        {
          type: "input_text" as const,
          text: `LISTING IMAGE position=${img.position} id=${img.id}`,
        },
        {
          type: "input_image" as const,
          image_url: img.dataUrl,
          detail: "auto" as const,
        },
      ]),
    ]

    const response = await createResponse({
      model: "gpt-5.4-mini",
    text: { format: { type: "json_object" } },
      temperature: 0.2,
      input: [
        {
          role: "system",
          content: [{ type: "input_text", text: systemPrompt }],
        },
        {
          role: "user",
          content: responseContent,
        },
      ],
    })

    const raw = response.output_text || ""
    const start = raw.indexOf("{")
    const end = raw.lastIndexOf("}")

    if (start === -1 || end === -1) {
      throw new Error("Model did not return JSON")
    }

    const parsed = JSON.parse(raw.slice(start, end + 1))
    const analysis = parsed.analysis && typeof parsed.analysis === "object" ? parsed.analysis : {}
    const titleComponents =
      parsed.title_components && typeof parsed.title_components === "object"
        ? { ...analysis, ...parsed.title_components }
        : analysis
    const titleBase =
      cleanText(parsed.title) || buildTitleFromComponents(parsed.title_components || {}, productConfig)

    const title = normalizeTitle(
      await fitTitleToWordLimit(titleBase, productConfig),
      productConfig,
      titleComponents,
      productConfig?.title_rules?.word_rules?.min_words ?? 13,
      productConfig?.title_rules?.word_rules?.max_words ?? 15,
      productConfig?.title_rules?.word_rules?.max_characters ?? 140
    )
    const rawTags = Array.isArray(parsed.tags_13) ? parsed.tags_13.map((tag: unknown) => cleanText(tag)) : []
    const tagPhrases = researchPhrases(body.keywordResearch)
    const maxTagChars = productConfig.tag_rules.max_characters
    const tags = fillMissingTags(
      normalizeTags(
        repairCutTags(expandTruncatedTags(rawTags, tagPhrases, maxTagChars), tagPhrases, maxTagChars),
        productConfig.tag_rules.max_tags,
        maxTagChars
      ),
      // Un PNG no es un cuadro: las frases de wall art de la investigación no le sirven.
      productType === "png_designs" ? tagPhrases.filter((phrase) => !/\bwall (art|decor)\b/.test(phrase)) : tagPhrases,
      productConfig.tag_rules.max_tags,
      maxTagChars
    )
    const keywords5 = normalizeKeywords5(parsed.description_keywords_5, titleComponents, productConfig, title)
    const description = appendListingId(
      fillTemplate(descriptionTemplate, keywords5, productType),
      listingId
    )
    const etsyAttributes = normalizeEtsyAttributeSelections(
      parsed.etsy_attributes,
      etsyAttributeOptions,
      [
        midjourneyPrompt,
        title,
        tags,
        keywords5,
        analysis,
        titleComponents,
      ],
      productType
    )

    const parsedMedia = Array.isArray(parsed.media) ? parsed.media : []
    const mediaDrafts = mockups.map((img: any, index: number) => {
      const foundById = parsedMedia.find((entry: any) => entry.id === img.id)
      const foundByPosition = parsedMedia.find(
        (entry: any) => entry.position === img.position
      )
      const found = foundById || foundByPosition
      const minAlt = productConfig.image_rules.alt_text.min_characters
      const maxAlt = productConfig.image_rules.alt_text.max_characters

      return {
        id: img.id,
        position: img.position,
        alt_text: clampAltText(found?.alt_text || "", minAlt, maxAlt),
      }
    })

    const polished = await rewriteTitleAndAltTexts({
      productConfig,
      listingTitle: title,
      analysis,
      mediaDrafts,
    })

    const polishedTitle = await completeShortTitle(stripSubjectWordsFromTitle(normalizeTitle(
      await fitTitleToWordLimit(polished.title, productConfig),
      productConfig,
      titleComponents,
      productConfig?.title_rules?.word_rules?.min_words ?? 13,
      productConfig?.title_rules?.word_rules?.max_words ?? 15,
      productConfig?.title_rules?.word_rules?.max_characters ?? 140
    )), productConfig)

    const finalMedia = await fillMissingAltTexts({
      productConfig,
      listingTitle: polishedTitle,
      media: polished.media,
      images: mockupInputs,
    })

    const output = {
      title: polishedTitle,
      description_keywords_5: keywords5,
      description_final: description,
      tags_13: tags,
      etsy_attributes: etsyAttributes,
      media: finalMedia,
    }

    return output as EtsySeoResult
  }
}

/**
 * Alt text nuevo para fotos ya publicadas (regeneración de mockups): uno por foto,
 * a partir de la imagen real, con la frase principal del título.
 */
export async function generateImageAltTexts({
  productType,
  listingTitle,
  images,
}: {
  productType: string
  listingTitle: string
  images: Array<{ position: number; url: string }>
}) {
  const configPath = path.join(process.cwd(), "product_configs", `${productType}.json`)
  const productConfig = resolveProductConfig(JSON.parse(fs.readFileSync(configPath, "utf8")))
  const prepared = []
  for (const image of images) {
    prepared.push({
      id: `image-${image.position}`,
      position: image.position,
      dataUrl: await fetchRemoteImageAsDataUrl(image.url, `listing image ${image.position}`),
    })
  }
  const filled = await fillMissingAltTexts({
    productConfig,
    listingTitle,
    media: prepared.map((image) => ({ id: image.id, position: image.position, alt_text: "" })),
    images: prepared,
  })
  return new Map(filled.map((item) => [item.position, item.alt_text]))
}
