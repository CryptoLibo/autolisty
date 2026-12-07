// Postproducción en el servidor: lo que antes se hacía a mano en Scale.
//
// Cuando Automaty deja un listing en LOCAL_COMPLETE (todo verificado en R2), el
// worker lo lleva hasta el draft de Etsy listo para revisar:
//
//   LOCAL_COMPLETE → DRAFT_ASSIGNED → SEO_GENERATING → SEO_READY
//   → DELIVERY_PREPARING → DELIVERY_READY → ETSY_TEXT_SYNCING
//   → ETSY_MEDIA_SYNCING → ETSY_FILE_SYNCING → (ETSY_VIDEO_SYNCING)
//   → WAITING_ETSY_REVIEW → (publicado) → ETSY_ACTIVE
//   → PINTEREST_PUBLISHING → COMPLETED
//
// Cada estado "-ING" se puede repetir: si el servidor se reinicia o un paso
// falla, el trabajo vuelve a ese estado y el paso se ejecuta de nuevo entero.
// Al detectar la publicación en Etsy se preparan los 3 pines y entran en la cola de
// Pinterest (pinterestQueue): salen espaciados, uno cada vez, y cada id se guarda al
// momento, así un reintento nunca duplica un pin ya publicado.
import { reviewPollDelayMs } from "./reviewPolling"
import { withOpenAiUsage, type OpenAiUsage } from "../seo/openaiUsage"
import type { EtsyTokenPayload } from "../etsy/auth"
import { FIXED_ETSY_ATTRIBUTES } from "../etsy/fixedAttributes"
import type { PinterestTokenPayload } from "../pinterest/auth"
import type { GeneratePinterestCopyInput, PinterestCopy } from "../seo/pinterestSeo"
import type { DraftSyncAttribute, DraftSyncMockup } from "../etsy/draftSync"
import type { EtsySeoResult, GenerateEtsySeoInput } from "../seo/etsySeo"
import { getProductOption, type ProductType } from "../products"
import { fixedImageAltText } from "../seo/fixedImageAltTexts"
import type { DesignBrief } from "./designIntake"
import { getProductionProductContract } from "./productContracts"
import type { AutomationRepository } from "./repository"
import type { AutomationJob, AutomationJobFile, AutomationJobStatus } from "./types"
import { completedNotification, parsePlan, runPinterestQueue, type PinterestPlan } from "./pinterestQueue"

export type PostProductionDeps = {
  repository: AutomationRepository
  getEtsyToken: () => Promise<EtsyTokenPayload | null>
  getShopId: (token: EtsyTokenPayload) => Promise<number>
  generateSeo: (input: GenerateEtsySeoInput) => Promise<EtsySeoResult>
  buildDeliveryPdf: (productType: ProductType, productCode: string) => Promise<{ url: string }>
  syncText: (draft: DraftRef, input: { title: string; description: string; tags: string[]; attributes: DraftSyncAttribute[]; fixedAttributes?: Record<string, string[]> }) => Promise<void>
  syncImages: (
    draft: DraftRef,
    mockups: DraftSyncMockup[],
    progress?: { uploadedRanks: number[]; onUploaded: (rank: number) => void }
  ) => Promise<void>
  syncFile: (draft: DraftRef, input: { url: string; filename: string }) => Promise<void>
  syncVideo: (draft: DraftRef, input: { url: string; name: string }) => Promise<void>
  getListing: (token: EtsyTokenPayload, shopId: number, listingId: string) => Promise<{ state?: string; url?: string } | null>
  /** Estado actual de un draft en Etsy; null si ya no existe (opcional: valida antes de asignar). */
  getDraftState?: (token: EtsyTokenPayload, listingId: string) => Promise<{ state: string; taxonomyId: number | null } | null>
  /** Estado de varios listings en una sola llamada a Etsy (opcional). */
  getListingsBatch?: (token: EtsyTokenPayload, listingIds: string[]) => Promise<Map<string, { state?: string; url?: string }>>
  notify?: (input: { title: string; body: string; url?: string | null; tag?: string | null }) => Promise<void>
  publicUrl: (r2Key: string) => string
  /** Lecciones activas del SEO para un producto (opcional). */
  getLessons?: (productType: string) => string[]
  getPinterestToken: () => Promise<PinterestTokenPayload | null>
  generatePinCopy: (input: GeneratePinterestCopyInput) => Promise<{ pins: PinterestCopy[] }>
  findBoard: (token: PinterestTokenPayload, name: string) => Promise<{ id: string; name: string } | null>
  publishPin: (
    token: PinterestTokenPayload,
    input: { boardId: string; title: string; description: string; link: string; imageUrl: string; altText?: string }
  ) => Promise<{ pinId: string; boardId: string }>
  /** Busca en el tablero un pin ya publicado con ese título y enlace (opcional; evita duplicados). */
  findExistingPin?: (token: PinterestTokenPayload, input: { boardId: string; title: string; link: string }) => Promise<string | null>
  recordPin: (input: { pinId: string; boardId: string; title: string; destinationUrl: string; imageUrl: string }) => void
  /** Título, tags y descripción actuales del listing en Etsy (opcional; para los textos de los pines). */
  getListingText?: (token: EtsyTokenPayload, listingId: string) => Promise<{ title?: string; tags?: string[]; description?: string } | null>
  now?: () => Date
}

type DraftRef = { token: EtsyTokenPayload; shopId: number; listingId: string }

/** Estados que el worker avanza (RETRY_WAIT solo si el reintento es de un paso de servidor). */
export const POST_PRODUCTION_STATUSES = [
  "LOCAL_COMPLETE",
  "DRAFT_ASSIGNED",
  "SEO_GENERATING",
  "SEO_READY",
  "DELIVERY_PREPARING",
  "DELIVERY_READY",
  "ETSY_TEXT_SYNCING",
  "ETSY_MEDIA_SYNCING",
  "ETSY_FILE_SYNCING",
  "ETSY_VIDEO_SYNCING",
  "WAITING_ETSY_REVIEW",
  "ETSY_ACTIVE",
  "PINTEREST_PUBLISHING",
] as const satisfies readonly AutomationJobStatus[]

const SERVER_STATUSES = new Set<AutomationJobStatus>(POST_PRODUCTION_STATUSES)

// Etsy: comprobar si ya publicaste los drafts (cada 5 min en tus horas de revisión, cada 30
// el resto; ver reviewPolling). Todos los que esperan se consultan juntos en UNA llamada.
const MAX_AUTOMATIC_RETRIES = 3
/** Al quedar exactamente estos drafts de un producto se avisa (una vez por bajada). */
export const LOW_DRAFT_STOCK = 5
const RETRY_DELAY_MS = 10 * 60_000

export class PostProductionError extends Error {
  constructor(message: string, readonly transient = false) {
    super(message)
  }
}

function isTransient(error: unknown) {
  if (error instanceof PostProductionError) return error.transient
  const message = error instanceof Error ? error.message : String(error)
  return /\b(429|500|502|503|504)\b|timeout|timed out|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(message)
}

function errorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2000)
}

// ---- Datos del trabajo ----

function verifiedFiles(repository: AutomationRepository, jobId: string) {
  return repository.listJobFiles(jobId).filter((file) => file.status === "VERIFIED" && file.r2Key)
}

function fileBySlot(files: AutomationJobFile[], slotKey: string) {
  return files.find((file) => file.slotKey === slotKey) || null
}

/** Fotos del listing en el orden de Etsy (la vista previa, 12.jpg, va segunda). */
export function listingImagesInEtsyOrder(job: AutomationJob, files: AutomationJobFile[], publicUrl: (key: string) => string) {
  const order = getProductionProductContract(job.productType).listing.etsyImageOrder
  const images: Array<{ id: string; position: number; url: string; slot: number }> = []
  for (const slot of order) {
    const file = fileBySlot(files, `listing:${slot}`)
    if (!file?.r2Key) throw new PostProductionError(`Falta la imagen ${slot} del listing en R2.`)
    // id = posición en Etsy: el modelo no puede confundir "listing-12" con la posición 12.
    images.push({ id: `image-${images.length + 1}`, position: images.length + 1, url: publicUrl(file.r2Key), slot })
  }
  return images
}

/** Keywords de la investigación (principal primero) para reforzar los textos. */
export function briefKeywords(briefJson: string | null) {
  if (!briefJson) return []
  try {
    const brief = JSON.parse(briefJson) as Partial<DesignBrief>
    return [brief.primaryKeyword, ...(brief.secondaryKeywords || [])]
      .map((item) => item?.keyword?.trim())
      .filter((keyword): keyword is string => Boolean(keyword))
  } catch {
    return []
  }
}

export function keywordResearchFromBrief(briefJson: string | null) {
  if (!briefJson) return null
  try {
    const brief = JSON.parse(briefJson) as Partial<DesignBrief>
    const lines: string[] = []
    const describe = (label: string, item: NonNullable<DesignBrief["primaryKeyword"]>) => {
      const metrics = [
        item.etsyMonthlySearches != null ? `${item.etsyMonthlySearches} searches/month` : null,
        item.competingListings != null ? `${item.competingListings} competing listings` : null,
        item.competition ? `competition ${item.competition}` : null,
        item.trend3m != null ? `3-month trend ${Math.round(item.trend3m * 100)}%` : null,
      ].filter(Boolean)
      lines.push(`${label}: "${item.keyword}"${metrics.length ? ` (${metrics.join(", ")})` : ""}`)
    }
    if (brief.primaryKeyword?.keyword) describe("Primary keyword", brief.primaryKeyword)
    for (const keyword of brief.secondaryKeywords || []) {
      if (keyword?.keyword) describe("Secondary keyword", keyword)
    }
    for (const keyword of brief.tagCandidates || []) {
      if (keyword?.keyword) describe("Tag candidate", keyword)
    }
    for (const listing of brief.competitorListings || []) {
      if (!listing?.tags?.length) continue
      const signals = [
        listing.estimatedMonthlySales != null ? `~${listing.estimatedMonthlySales} sales/month` : null,
        listing.listingScore != null ? `listing score ${listing.listingScore}` : null,
      ].filter(Boolean)
      lines.push(`Competitor listing${signals.length ? ` (${signals.join(", ")})` : ""}${listing.title ? ` "${listing.title}"` : ""}: tags ${listing.tags.join(" | ")}`)
    }
    if (brief.collection) lines.push(`Collection: ${brief.collection}`)
    if (brief.rationale) lines.push(`Why this design: ${brief.rationale}`)
    return lines.length ? lines.join("\n") : null
  } catch {
    return null
  }
}

/**
 * Imagen del diseño para el SEO, como en Scale: el archivo final real (el PNG en
 * PNG Designs, el 16:9 en Frame TV, la proporción principal en Wall Art), no un
 * mockup. Si faltara, la vista previa.
 */
export function designFileForSeo(job: AutomationJob, files: AutomationJobFile[]) {
  const contract = getProductionProductContract(job.productType)
  // Sets: la vista previa con los 3 diseños (un ZIP no es una imagen).
  const seoSlot = contract.listing.seoImageSlot
  if (seoSlot) {
    const preview = fileBySlot(files, `listing:${seoSlot}`)
    if (!preview?.r2Key) throw new PostProductionError(`Falta la imagen ${seoSlot} del listing para generar el SEO.`)
    return preview
  }
  const fieldId = contract.delivery.requiredFieldIds.find((id) => id !== "instructions")
  const file = (fieldId && fileBySlot(files, `deliverable:${fieldId}`)) || fileBySlot(files, "listing:12")
  if (!file?.r2Key) throw new PostProductionError("No hay imagen del diseño en R2 para generar el SEO.")
  return file
}

function parseSeo(job: AutomationJob): EtsySeoResult {
  if (!job.seoJson) throw new PostProductionError("El SEO de este listing no está generado.")
  return JSON.parse(job.seoJson) as EtsySeoResult
}

// ---- Pasos ----

type StepContext = { job: AutomationJob; deps: PostProductionDeps; files: AutomationJobFile[] }

async function etsyDraft({ job, deps }: StepContext): Promise<DraftRef> {
  if (!job.etsyDraftId) throw new PostProductionError("El trabajo no tiene draft de Etsy asignado.")
  const token = await deps.getEtsyToken()
  if (!token) throw new PostProductionError("Etsy no está conectado en Autolisty. Conéctalo y reintenta.")
  return { token, shopId: await deps.getShopId(token), listingId: job.etsyDraftId }
}

function move(ctx: StepContext, to: AutomationJobStatus, message?: string) {
  ctx.job = ctx.deps.repository.transitionJob(ctx.job.id, to, { message })
  return ctx.job
}

/**
 * Antes de asignar, confirma en Etsy que el draft sigue siendo un draft (no lo borraste ni
 * publicaste a mano). Los que no cuadran se marcan como inválidos y se prueba el siguiente.
 */
async function pickValidDraft(ctx: StepContext) {
  const repository = ctx.deps.repository
  if (!ctx.deps.getDraftState) return repository.assignDraftToJob(ctx.job.id)
  const token = await ctx.deps.getEtsyToken()
  if (!token) throw new PostProductionError("Etsy no está conectado en Autolisty. Conéctalo y reintenta.")
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = repository.peekAvailableDraft(ctx.job.productType)
    if (!candidate) return null
    const info = await ctx.deps.getDraftState(token, candidate)
    if (info && info.state === "draft") {
      return repository.assignDraftToJob(ctx.job.id, { draftId: candidate, taxonomyId: info.taxonomyId })
    }
    const reason = info ? `está en estado «${info.state}»` : "ya no existe en Etsy"
    repository.markDraftInvalid(candidate)
    repository.recordJobEvent(ctx.job.id, "WARNING", `Draft ${candidate} descartado: ${reason}.`)
  }
  return null
}

/** Tokens y coste de OpenAI del paso, para el coste por listing del Dashboard (V4). */
function recordUsage(ctx: StepContext, step: "seo" | "pinterest", usage: OpenAiUsage) {
  if (!usage.calls) return
  ctx.deps.repository.recordJobEvent(ctx.job.id, "OPENAI_USAGE", JSON.stringify({ step, ...usage }))
}

async function stepAssignDraft(ctx: StepContext) {
  // Antes de gastar un draft, comprobar que el listing tiene todas sus fotos.
  listingImagesInEtsyOrder(ctx.job, ctx.files, ctx.deps.publicUrl)
  const repository = ctx.deps.repository
  const label = getProductionProductContract(ctx.job.productType).label
  const draftId = await pickValidDraft(ctx)
  if (!draftId) {
    // Sin drafts: el listing ESPERA (no es una incidencia) y sigue solo en cuanto
    // añadas drafts. Se avisa una vez por espera.
    if (!repository.lastEventIs(ctx.job.id, "WAITING_DRAFT")) {
      repository.recordJobEvent(ctx.job.id, "WAITING_DRAFT", `Esperando drafts de Etsy para ${label}.`)
      await ctx.deps.notify?.({
        title: `Sin drafts de ${label}`,
        body: `${ctx.job.productCode} espera un draft. Importa drafts en Automation y seguirá solo.`,
        url: "/automation",
        tag: `drafts-${ctx.job.productType}`,
      }).catch(() => {})
    }
    return
  }
  move(ctx, "DRAFT_ASSIGNED", `Draft de Etsy ${draftId} asignado.`)

  // Aviso de existencias: quedan pocos drafts de este producto (una vez al bajar del umbral).
  const remaining = repository.countAvailableDrafts(ctx.job.productType)
  if (remaining === LOW_DRAFT_STOCK) {
    await ctx.deps.notify?.({
      title: `Quedan ${remaining} drafts de ${label}`,
      body: "Importa más drafts en Automation para que la producción no se detenga.",
      url: "/automation",
      tag: `drafts-${ctx.job.productType}`,
    }).catch(() => {})
  }
}

async function stepSeo(ctx: StepContext) {
  if (ctx.job.status === "DRAFT_ASSIGNED") move(ctx, "SEO_GENERATING")
  const images = listingImagesInEtsyOrder(ctx.job, ctx.files, ctx.deps.publicUrl)
  const design = designFileForSeo(ctx.job, ctx.files)
  const generate = () => withOpenAiUsage(() => ctx.deps.generateSeo({
    productType: ctx.job.productType,
    draftListingId: ctx.job.etsyDraftId!,
    designUrl: ctx.deps.publicUrl(design.r2Key!),
    // Las fotos fijas no se envían: su alt text está escrito a mano por producto.
    mockups: images
      .filter((image) => !fixedImageAltText(ctx.job.productType, image.slot))
      .map(({ id, position, url }) => ({ id, position, url })),
    midjourneyPrompt: ctx.job.sourcePrompt,
    listingId: ctx.job.productCode,
    keywordResearch: keywordResearchFromBrief(ctx.job.briefJson),
    shopLessons: ctx.deps.getLessons?.(ctx.job.productType) ?? [],
  }))
  const { result: seo, usage } = await generate()
  recordUsage(ctx, "seo", usage)
  ctx.deps.repository.updatePostProductionFields(ctx.job.id, { seoJson: JSON.stringify(seo) })
  move(ctx, "SEO_READY", `SEO generado: ${seo.title}`)
}

async function stepDelivery(ctx: StepContext) {
  if (ctx.job.status === "SEO_READY") move(ctx, "DELIVERY_PREPARING")
  const option = getProductOption(ctx.job.productType)
  let delivery: { url: string; filename: string }
  if (option.delivery.mode === "direct") {
    const design = fileBySlot(ctx.files, "deliverable:design")
    if (!design?.r2Key) throw new PostProductionError("Falta el Design.png verificado en R2.")
    delivery = { url: ctx.deps.publicUrl(design.r2Key), filename: "Design.png" }
  } else {
    const pdf = await ctx.deps.buildDeliveryPdf(ctx.job.productType, ctx.job.productCode)
    delivery = { url: pdf.url, filename: `${ctx.job.productCode}.pdf` }
  }
  ctx.deps.repository.updatePostProductionFields(ctx.job.id, {
    deliveryUrl: delivery.url,
    deliveryFilename: delivery.filename,
  })
  move(ctx, "DELIVERY_READY", `Entrega lista: ${delivery.filename}`)
}

async function stepEtsyText(ctx: StepContext) {
  if (ctx.job.status === "DELIVERY_READY") move(ctx, "ETSY_TEXT_SYNCING")
  const seo = parseSeo(ctx.job)
  await ctx.deps.syncText(await etsyDraft(ctx), {
    title: seo.title,
    description: seo.description_final,
    tags: seo.tags_13,
    attributes: (seo.etsy_attributes || []).map((attribute) => ({
      propertyId: attribute.propertyId,
      valueIds: attribute.valueIds,
      values: attribute.values,
      scaleId: attribute.scaleId ?? null,
    })),
    fixedAttributes: FIXED_ETSY_ATTRIBUTES[ctx.job.productType],
  })
  move(ctx, "ETSY_MEDIA_SYNCING", "Título, descripción, tags y atributos en Etsy.")
}

/**
 * Fotos ya subidas en la pasada actual por Etsy: las anotadas desde la última vez que el
 * trabajo ENTRÓ en ETSY_MEDIA_SYNCING desde un paso anterior (no desde un reintento).
 */
export function uploadedImageRanks(events: Array<{ eventType: string; fromStatus: string | null; toStatus: string | null; message: string | null }>) {
  let start = -1
  events.forEach((event, index) => {
    if (event.toStatus === "ETSY_MEDIA_SYNCING" && event.fromStatus !== "RETRY_WAIT" && event.fromStatus !== "NEEDS_ATTENTION") start = index
  })
  if (start < 0) return []
  return [...new Set(events.slice(start + 1)
    .filter((event) => event.eventType === "IMAGE_UPLOADED")
    .map((event) => Number(event.message))
    .filter((rank) => Number.isInteger(rank) && rank > 0))]
}

async function stepEtsyMedia(ctx: StepContext) {
  const seo = parseSeo(ctx.job)
  const altById = new Map((seo.media || []).map((item) => [item.id, item.alt_text]))
  const images = listingImagesInEtsyOrder(ctx.job, ctx.files, ctx.deps.publicUrl)
  // En un reintento solo se suben las fotos que faltan (E2): cada foto subida queda anotada.
  const uploadedRanks = uploadedImageRanks(ctx.deps.repository.listJobEvents(ctx.job.id))
  await ctx.deps.syncImages(
    await etsyDraft(ctx),
    images.map((image) => ({
      url: image.url,
      rank: image.position,
      altText: fixedImageAltText(ctx.job.productType, image.slot) ?? altById.get(image.id),
    })),
    {
      uploadedRanks,
      onUploaded: (rank) => ctx.deps.repository.recordJobEvent(ctx.job.id, "IMAGE_UPLOADED", String(rank)),
    }
  )
  move(ctx, "ETSY_FILE_SYNCING", `${images.length} fotos subidas a Etsy.`)
}

async function stepEtsyFile(ctx: StepContext) {
  if (!ctx.job.deliveryUrl || !ctx.job.deliveryFilename) {
    throw new PostProductionError("No hay archivo de entrega preparado.")
  }
  await ctx.deps.syncFile(await etsyDraft(ctx), { url: ctx.job.deliveryUrl, filename: ctx.job.deliveryFilename })
  const video = fileBySlot(ctx.files, "listing:2")
  if (video?.r2Key) {
    move(ctx, "ETSY_VIDEO_SYNCING", "Archivo digital subido a Etsy.")
  } else {
    waitForReview(ctx, "Archivo digital subido a Etsy. Draft listo para revisar.")
  }
}

async function stepEtsyVideo(ctx: StepContext) {
  const video = fileBySlot(ctx.files, "listing:2")
  try {
    if (video?.r2Key) {
      await ctx.deps.syncVideo(await etsyDraft(ctx), {
        url: ctx.deps.publicUrl(video.r2Key),
        name: `${ctx.job.productCode}.mp4`,
      })
    }
    waitForReview(ctx, "Video subido. Draft listo para revisar.")
  } catch (error) {
    // El video es opcional: si Etsy lo rechaza, el draft sigue adelante sin él.
    ctx.deps.repository.recordJobEvent(ctx.job.id, "WARNING", `No se pudo subir el video: ${errorMessage(error)}`)
    waitForReview(ctx, "Draft listo para revisar (sin video).")
  }
}

function waitForReview(ctx: StepContext, message: string) {
  move(ctx, "WAITING_ETSY_REVIEW", message)
  const now = (ctx.deps.now || (() => new Date()))()
  ctx.job = ctx.deps.repository.updatePostProductionFields(ctx.job.id, {
    etsyState: "draft",
    nextAttemptAt: new Date(now.getTime() + reviewPollDelayMs(now)).toISOString(),
  })!
}

async function stepCheckPublished(ctx: StepContext) {
  const draft = await etsyDraft(ctx)
  const listing = await ctx.deps.getListing(draft.token, draft.shopId, draft.listingId)
  const state = String(listing?.state || "")
  if (state === "active") {
    ctx.deps.repository.updatePostProductionFields(ctx.job.id, {
      etsyState: state,
      etsyUrl: String(listing?.url || "") || null,
    })
    move(ctx, "ETSY_ACTIVE", "Publicado en Etsy.")
    return
  }
  const now = (ctx.deps.now || (() => new Date()))()
  ctx.job = ctx.deps.repository.updatePostProductionFields(ctx.job.id, {
    etsyState: state || null,
    nextAttemptAt: new Date(now.getTime() + reviewPollDelayMs(now)).toISOString(),
  })!
}

/** Títulos de pines demasiado parecidos (iguales o que empiezan igual). null = bien. */
export function pinTitlesProblem(titles: string[]) {
  const words = titles.map((title) => title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean))
  for (let a = 0; a < words.length; a += 1) {
    for (let b = a + 1; b < words.length; b += 1) {
      if (words[a].join(" ") === words[b].join(" ")) return `Los pines ${a + 1} y ${b + 1} tienen el mismo título.`
      if (words[a].slice(0, 3).join(" ") === words[b].slice(0, 3).join(" ")) return `Los pines ${a + 1} y ${b + 1} empiezan igual ("${words[a].slice(0, 3).join(" ")}").`
    }
  }
  return null
}

/** Prepara los 3 pines: tablero, imágenes y textos distintos a partir del listing actual en Etsy. */
async function buildPinterestPlan(ctx: StepContext, etsyUrl: string): Promise<PinterestPlan> {
  const token = await ctx.deps.getPinterestToken()
  if (!token) throw new PostProductionError("Pinterest no está conectado en Autolisty. Conéctalo y reintenta.")
  // El tablero se llama exactamente como el producto (p. ej. "Frame TV Art").
  const boardName = getProductionProductContract(ctx.job.productType).label
  const board = await ctx.deps.findBoard(token, boardName)
  if (!board) throw new PostProductionError(`No hay un tablero de Pinterest llamado "${boardName}".`)

  const images = [1, 2, 3].map((index) => {
    const file = fileBySlot(ctx.files, `pinterest:${index}`)
    if (!file?.r2Key) throw new PostProductionError(`Falta el pin ${index} en R2.`)
    return { id: `pin-${index}`, url: ctx.deps.publicUrl(file.r2Key) }
  })
  const seo = parseSeo(ctx.job)
  // Título y tags tal como están ahora en Etsy (pueden haberse corregido tras el SEO original).
  let current: { title?: string; tags?: string[]; description?: string } | null = null
  if (ctx.deps.getListingText && ctx.job.etsyDraftId) {
    try {
      const etsyToken = await ctx.deps.getEtsyToken()
      if (etsyToken) current = await ctx.deps.getListingText(etsyToken, ctx.job.etsyDraftId)
    } catch (error) {
      ctx.deps.repository.recordJobEvent(ctx.job.id, "WARNING", `No se pudo leer el listing actual de Etsy; se usa el SEO original: ${errorMessage(error)}`)
    }
  }
  const tags = current?.tags?.length ? current.tags : seo.tags_13
  const input = {
    productType: ctx.job.productType,
    listingTitle: current?.title || seo.title,
    listingDescription: current?.description || seo.description_final,
    listingTags: tags,
    listingKeywords: [...new Set([...briefKeywords(ctx.job.briefJson), ...tags, ...seo.description_keywords_5])],
    destinationLink: etsyUrl,
    pins: images,
  }
  let { result: copy, usage } = await withOpenAiUsage(() => ctx.deps.generatePinCopy(input))
  recordUsage(ctx, "pinterest", usage)
  const problem = pinTitlesProblem(images.map((image, index) => (copy.pins.find((item) => item.id === image.id) || copy.pins[index])?.title || ""))
  if (problem) {
    // Una segunda vuelta con la indicación concreta de qué corregir.
    ;({ result: copy, usage } = await withOpenAiUsage(() => ctx.deps.generatePinCopy({
      ...input,
      feedback: `${problem} Each pin title must target a different search phrase and start with different words.`,
    })))
    recordUsage(ctx, "pinterest", usage)
    const still = pinTitlesProblem(copy.pins.map((pin) => pin.title))
    if (still) ctx.deps.repository.recordJobEvent(ctx.job.id, "WARNING", `Títulos de pines parecidos tras regenerar: ${still}`)
  }
  const now = (ctx.deps.now || (() => new Date()))()
  return {
    version: 2,
    createdAt: now.toISOString(),
    boardId: board.id,
    boardName: board.name,
    pins: images.map((image, index) => {
      const text = copy.pins.find((item) => item.id === image.id) || copy.pins[index]
      return {
        id: image.id,
        imageUrl: image.url,
        title: text?.title || input.listingTitle.slice(0, 100),
        description: text?.description || "",
        keyword: text?.keyword || null,
        pinId: null,
      }
    }),
  }
}

/**
 * Al publicarse en Etsy: prepara los 3 pines y los deja en la cola de Pinterest
 * (pinterestQueue publica uno cada vez, espaciados). Termina cuando sale el último.
 */
async function stepPinterest(ctx: StepContext) {
  if (ctx.job.status === "ETSY_ACTIVE") move(ctx, "PINTEREST_PUBLISHING", "Pines en la cola de Pinterest.")
  const etsyUrl = ctx.job.etsyUrl
  if (!etsyUrl) throw new PostProductionError("Falta la URL pública del listing de Etsy.")

  let plan = parsePlan(ctx.job)
  if (!plan) {
    plan = await buildPinterestPlan(ctx, etsyUrl)
    ctx.job = ctx.deps.repository.updatePostProductionFields(ctx.job.id, { pinterestSeoJson: JSON.stringify(plan), nextAttemptAt: null })!
    const first = plan.pins[0]?.keyword
    ctx.deps.repository.recordJobEvent(ctx.job.id, "PINTEREST_PLANNED", `3 pines preparados${first ? ` (búsquedas: ${plan.pins.map((pin) => pin.keyword).filter(Boolean).join(" · ")})` : ""}.`)
  } else if (!plan.version) {
    // Plan antiguo (de antes de la cola): se mantienen sus textos y sus marcas de
    // publicación, así un pin que Pinterest creó aunque respondiera error se detecta
    // por título y no se publica dos veces. Los pines ya publicados no se tocan.
    plan.version = 2
    plan.createdAt ||= ctx.job.updatedAt
    ctx.job = ctx.deps.repository.updatePostProductionFields(ctx.job.id, { pinterestSeoJson: JSON.stringify(plan), nextAttemptAt: null })!
  } else if (ctx.job.nextAttemptAt) {
    ctx.job = ctx.deps.repository.updatePostProductionFields(ctx.job.id, { nextAttemptAt: null })!
  }
  if (plan.pins.every((pin) => pin.pinId)) {
    move(ctx, "COMPLETED", `${plan.pins.length} pines publicados en "${plan.boardName}".`)
  }
}

const STEP_BY_STATUS: Partial<Record<AutomationJobStatus, (ctx: StepContext) => Promise<void>>> = {
  LOCAL_COMPLETE: stepAssignDraft,
  DRAFT_ASSIGNED: stepSeo,
  SEO_GENERATING: stepSeo,
  SEO_READY: stepDelivery,
  DELIVERY_PREPARING: stepDelivery,
  DELIVERY_READY: stepEtsyText,
  ETSY_TEXT_SYNCING: stepEtsyText,
  ETSY_MEDIA_SYNCING: stepEtsyMedia,
  ETSY_FILE_SYNCING: stepEtsyFile,
  ETSY_VIDEO_SYNCING: stepEtsyVideo,
  WAITING_ETSY_REVIEW: stepCheckPublished,
  ETSY_ACTIVE: stepPinterest,
  PINTEREST_PUBLISHING: stepPinterest,
}

// Estados en los que el worker se detiene con este trabajo y pasa al siguiente.
const STOP_STATUSES = new Set<AutomationJobStatus>(["WAITING_ETSY_REVIEW", "COMPLETED"])

/** Avanza un trabajo todo lo posible. Devuelve el estado final. */
export async function advanceJob(job: AutomationJob, deps: PostProductionDeps): Promise<AutomationJob> {
  const ctx: StepContext = { job, deps, files: verifiedFiles(deps.repository, job.id) }

  if (ctx.job.status === "RETRY_WAIT") {
    if (!ctx.job.resumeStatus || !SERVER_STATUSES.has(ctx.job.resumeStatus)) return ctx.job
    move(ctx, ctx.job.resumeStatus, "Reintento automático.")
  }

  for (let guard = 0; guard < 14; guard += 1) {
    const step = STEP_BY_STATUS[ctx.job.status]
    if (!step) break
    const before = ctx.job.status
    try {
      await step(ctx)
    } catch (error) {
      // Retomar en el estado en el que se quedó (p. ej. SEO_GENERATING, no DRAFT_ASSIGNED).
      const resumeStatus = ctx.job.status
      const transient = isTransient(error)
      const canRetry = transient && ctx.job.retryCount < MAX_AUTOMATIC_RETRIES
      const now = (deps.now || (() => new Date()))()
      ctx.job = deps.repository.transitionJob(ctx.job.id, canRetry ? "RETRY_WAIT" : "NEEDS_ATTENTION", {
        error: errorMessage(error),
        resumeStatus,
        nextAttemptAt: canRetry ? new Date(now.getTime() + RETRY_DELAY_MS).toISOString() : null,
      })
      break
    }
    if (STOP_STATUSES.has(ctx.job.status)) break
    // Sin cambio de estado = el paso está esperando (revisión en Etsy, siguiente pin).
    if (ctx.job.status === before) break
  }
  return ctx.job
}

/** Consulta en bloque los drafts que esperan revisión y devuelve deps que usan ese resultado. */
async function withBatchedListingStates(deps: PostProductionDeps, jobs: AutomationJob[]): Promise<PostProductionDeps> {
  const waiting = jobs.filter((job) => job.status === "WAITING_ETSY_REVIEW" && job.etsyDraftId)
  if (!deps.getListingsBatch || waiting.length === 0) return deps
  try {
    const token = await deps.getEtsyToken()
    if (!token) return deps
    const states = await deps.getListingsBatch(token, waiting.map((job) => job.etsyDraftId!))
    return {
      ...deps,
      getListing: async (token, shopId, listingId) => states.get(listingId) ?? deps.getListing(token, shopId, listingId),
    }
  } catch {
    return deps // Si el lote falla, cada trabajo consulta el suyo.
  }
}

const EDIT_DRAFT_URL = (listingId: string) => `https://www.etsy.com/your/shops/me/listing-editor/edit/${listingId}`

/** Avisos al móvil cuando hay algo que hacer o algo terminado. */
export function notificationFor(job: AutomationJob): { title: string; body: string; url: string | null; tag: string } | null {
  // Incidencias y listings completados (publicado + pines de Pinterest). Los drafts
  // listos se avisan por tandas (alertDraftsReady).
  if (job.status === "COMPLETED") return completedNotification(job, parsePlan(job)?.boardName || "")
  if (job.status === "NEEDS_ATTENTION") {
    return {
      title: "Un listing necesita atención",
      body: `${job.productCode}: ${(job.lastError || "revisa Automation").slice(0, 200)}`,
      url: "/automation",
      tag: `attention-${job.productCode}`,
    }
  }
  return null
}

/** Una pasada: avanza cada trabajo pendiente (uno tras otro, nunca en paralelo). */
export async function runPostProductionTick(deps: PostProductionDeps, limit = 25) {
  const candidates = [
    ...deps.repository.listPostProductionJobs(POST_PRODUCTION_STATUSES, limit),
    ...deps.repository.listPostProductionJobs(["RETRY_WAIT"], limit)
      .filter((job) => job.resumeStatus && SERVER_STATUSES.has(job.resumeStatus)),
  ]
  const tickDeps = await withBatchedListingStates(deps, candidates)
  const results: Array<{ productCode: string; status: AutomationJobStatus }> = []
  for (const job of candidates) {
    const updated = await advanceJob(job, tickDeps)
    results.push({ productCode: updated.productCode, status: updated.status })
    if (updated.status !== job.status && deps.notify) {
      const notification = notificationFor(updated)
      if (notification) await deps.notify(notification).catch(() => {})
    }
  }
  // Cola de Pinterest: como mucho un pin por pasada, si ya le toca.
  try {
    await runPinterestQueue(deps)
  } catch (error) {
    console.error("[pinterest-queue] failed:", errorMessage(error))
  }
  return results
}
