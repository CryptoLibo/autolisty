import { fetchAllowed } from "../http/safeFetch"
import crypto from "node:crypto"
import {
  assertPngDesignReady,
  assertSourceAcceptedForProduct,
  DesignSubmissionError,
  isAllowedDesignImageUrl,
  MAX_DESIGN_SOURCE_BYTES,
  parseDesignSubmission,
  sniffImageMimeType,
} from "./designIntake"
import { AutomationRepository } from "./repository"
import { getProductionProductContract, sourceSlotLetter } from "./productContracts"
import { isBundleProduct } from "../products"
import sharp from "sharp"
import { submissionWarnings } from "./designIntake"
import { ReviewReportStore } from "./reviewReports"
import { AUTOMATION_JOB_STATUSES, type AutomationJob, type AutomationJobStatus } from "./types"
import { deleteAutomationSource, uploadAutomationSource } from "../r2/automationSources"
import { deleteListingAssets } from "../r2/deleteListingAssets"

// Lógica compartida por la API REST (/api/claude/designs) y el conector MCP (/api/mcp).

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }

export type ClaudeDesignView = ReturnType<typeof toClaudeDesignView>

export function toClaudeDesignView(job: AutomationJob) {
  let brief: unknown = null
  try {
    brief = job.briefJson ? JSON.parse(job.briefJson) : null
  } catch {
    brief = null
  }
  return {
    id: job.id,
    productCode: job.productCode,
    productType: job.productType,
    status: job.status,
    prompt: job.sourcePrompt,
    brief,
    reviewNote: job.reviewNote,
    reviewedAt: job.reviewedAt,
    lastError: job.lastError,
    etsyUrl: job.etsyUrl,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  }
}

async function downloadDesign(url: URL) {
  const response = await fetchAllowed(url, isAllowedDesignImageUrl, { signal: AbortSignal.timeout(60_000) })
    .catch((error: unknown) => {
      if (error instanceof Error && /not allowed/.test(error.message)) {
        throw new DesignSubmissionError("The image URL redirected outside kittl.com.")
      }
      throw error
    })
  if (!response.ok) throw new DesignSubmissionError(`Could not download the image (HTTP ${response.status}).`)
  const declaredLength = Number(response.headers.get("content-length") || 0)
  if (declaredLength > MAX_DESIGN_SOURCE_BYTES) throw new DesignSubmissionError("The image exceeds 100 MB.")
  const body = Buffer.from(await response.arrayBuffer())
  if (body.length === 0) throw new DesignSubmissionError("The image is empty.")
  if (body.length > MAX_DESIGN_SOURCE_BYTES) throw new DesignSubmissionError("The image exceeds 100 MB.")
  return body
}

export function listClaudeDesigns(options: ListDesignsOptions = {}) {
  const status = options.status || undefined
  if (status && !AUTOMATION_JOB_STATUSES.includes(status as AutomationJobStatus)) {
    throw new DesignSubmissionError(`Unknown status filter "${status}".`)
  }
  if (options.since && Number.isNaN(Date.parse(options.since))) throw new DesignSubmissionError('"since" must be an ISO date.')
  const repository = new AutomationRepository()
  const jobs = repository.listJobsByOrigin("claude", {
    status: status as AutomationJobStatus | undefined,
    limit: options.limit ?? 50,
    offset: options.offset ?? 0,
    since: options.since ? new Date(options.since).toISOString() : null,
  })
  if (options.detail === "full") return jobs.map(toClaudeDesignView)
  const reviewed = new ReviewReportStore().lastReviewedAt(jobs.map((job) => job.productCode))
  // Resumen (M5): sin el brief completo.
  return jobs.map((job) => {
    const view = toClaudeDesignView(job)
    const brief = view.brief as { primaryKeyword?: { keyword?: string } | null; collection?: string | null } | null
    return {
      productCode: view.productCode,
      productType: view.productType,
      status: view.status,
      primaryKeyword: brief?.primaryKeyword?.keyword ?? null,
      collection: brief?.collection ?? null,
      reviewNote: view.reviewNote,
      lastError: view.lastError,
      etsyUrl: view.etsyUrl,
      etsyDraftId: job.etsyDraftId,
      lastScheduledReviewAt: reviewed.get(job.productCode) ?? null,
      createdAt: view.createdAt,
    }
  })
}

export type ListDesignsOptions = { status?: string | null; limit?: number; offset?: number; since?: string | null; detail?: "summary" | "full" }

/** Sets: cada diseño debe ser 4:5 (el objeto inteligente de los mockups) y de buen tamaño. */
async function assertBundleDesignShape(source: Buffer, letter: string) {
  const { width, height } = await sharp(source).metadata()
  if (!width || !height) throw new DesignSubmissionError(`Design ${letter}: could not read the image size.`)
  if (Math.abs(width / height - 0.8) > 0.02) {
    throw new DesignSubmissionError(`Design ${letter} is ${width} x ${height} px; bundle designs must be 4:5 (portrait).`)
  }
  if (width < 1500) {
    throw new DesignSubmissionError(`Design ${letter} is only ${width} px wide; generate it at 4K (Nano Banana 2.1 4K).`)
  }
}

// Descarga la(s) imagen(es) de Kittl, las guarda en R2 y deja el job en PENDING_APPROVAL.
// Un set (Nursery Bundles) trae 3 imágenes: A → source:primary, B → source:b, C → source:c.
export async function submitClaudeDesign(body: unknown, options: { replacesJobId?: string } = {}) {
  const submission = parseDesignSubmission(body)
  const slotKeys = getProductionProductContract(submission.productType).source.slotKeys
  const sources: Array<{ slotKey: string; body: Buffer; contentType: string; sha256: string }> = []
  for (const [index, url] of submission.imageUrls.entries()) {
    const body = await downloadDesign(url)
    const contentType = assertSourceAcceptedForProduct(submission.productType, sniffImageMimeType(body))
    assertPngDesignReady(submission.productType, body)
    if (isBundleProduct(submission.productType)) await assertBundleDesignShape(body, sourceSlotLetter(slotKeys[index]))
    sources.push({
      slotKey: slotKeys[index],
      body,
      contentType,
      sha256: crypto.createHash("sha256").update(body).digest("hex"),
    })
  }

  const repository = new AutomationRepository()
  // Misma imagen ya enviada (p. ej. un reintento tras un corte): se devuelve la existente.
  const existing = repository.findActiveJobBySourceHash(sources[0].sha256, options.replacesJobId ?? null)
  if (existing) return { ...toClaudeDesignView(existing), duplicate: true as const }

  const job = repository.createJob({
    productType: submission.productType,
    sourcePrompt: submission.prompt,
    origin: "claude",
    briefJson: JSON.stringify({
      ...submission.brief,
      imageUrl: submission.imageUrl.toString(),
      ...(submission.imageUrls.length > 1 ? { imageUrls: submission.imageUrls.map((url) => url.toString()) } : {}),
    }),
  })

  const uploadedKeys: string[] = []
  try {
    for (const source of sources) {
      const extension = EXTENSIONS[source.contentType]
      // Individuales: Source/Design.<ext> (como siempre). Sets: Source/Design-A.<ext>...
      const name = sources.length > 1 ? `Design-${sourceSlotLetter(source.slotKey)}.${extension}` : `Design.${extension}`
      const key = `production-staging/${job.productCode}/source/${name}`
      await uploadAutomationSource({ key, body: source.body, contentType: source.contentType, sha256: source.sha256 })
      uploadedKeys.push(key)
      repository.registerTemporarySource(job.id, {
        relativePath: `Source/${name}`,
        r2Key: key,
        contentType: source.contentType,
        byteSize: source.body.length,
        sha256: source.sha256,
      }, source.slotKey)
    }
    repository.transitionJob(job.id, "SOURCE_READY", { message: `Source received from Claude and stored (${sources.length} image${sources.length > 1 ? "s" : ""}).` })
    const pending = repository.transitionJob(job.id, "PENDING_APPROVAL", {
      message: "Design submitted by Claude; waiting for owner approval.",
    })
    const warnings = submissionWarnings(submission.brief)
    return { ...toClaudeDesignView(pending), ...(warnings.length ? { warnings } : {}) }
  } catch (error) {
    for (const key of uploadedKeys) {
      await deleteAutomationSource(key).catch((cleanupError) =>
        console.error("Failed to clean Claude design source after intake error:", cleanupError)
      )
    }
    try {
      repository.transitionJob(job.id, "CANCELED", {
        message: "Claude design intake failed before approval.",
        error: error instanceof Error ? error.message : "Design intake failed.",
      })
    } catch (transitionError) {
      console.error("Failed to cancel incomplete Claude design:", transitionError)
    }
    throw error
  }
}

const DISCARDABLE_STATUSES = new Set<AutomationJobStatus>(["NEEDS_ATTENTION", "RETRY_WAIT"])

/**
 * Descarta un trabajo con incidencias: lo cancela, devuelve su draft de Etsy al
 * pool y borra de R2 todo lo que se generó con su código (mockups, pines,
 * entregables, PDF y fuente). Automaty borra su carpeta local al sincronizar.
 * Nunca se aplica a un listing ya publicado: sus entregables los usan los compradores.
 */
export async function discardJob(jobId: string, reason: string) {
  const repository = new AutomationRepository()
  const job = repository.getJob(jobId)
  if (!job) throw new DesignSubmissionError("Automation job not found.")
  if (!DISCARDABLE_STATUSES.has(job.status)) {
    throw new DesignSubmissionError("Only designs with an incident can be discarded.")
  }
  if (job.etsyState === "active" || job.etsyUrl) {
    throw new DesignSubmissionError("This listing is already published on Etsy; its files cannot be deleted from here.")
  }
  const canceled = repository.cancelQueuedJob(jobId, reason)
  for (const source of repository.listJobFiles(jobId).filter((file) => file.slotKey.startsWith("source:"))) {
    if (source.r2Key && source.status !== "DELETED") {
      await deleteAutomationSource(source.r2Key).catch((error) => console.error("Failed to delete source:", error))
    }
  }
  await deleteListingAssets(job.productCode)
  repository.markAllFilesDeleted(jobId)
  repository.recordJobEvent(jobId, "FILES_DELETED", "Archivos del listing borrados de R2.")
  return canceled
}

/**
 * Vuelve a empezar un diseño de Claude con incidencias: crea uno nuevo (código
 * nuevo) desde la misma imagen de Kittl y la misma investigación, ya aprobado,
 * y después descarta el anterior. Si la imagen ya no se puede descargar, no se
 * toca el trabajo anterior.
 */
export async function restartClaudeDesignJob(jobId: string) {
  const repository = new AutomationRepository()
  const job = repository.getJob(jobId)
  if (!job) throw new DesignSubmissionError("Automation job not found.")
  if (!DISCARDABLE_STATUSES.has(job.status)) {
    throw new DesignSubmissionError("Only designs with an incident can be restarted.")
  }
  const brief = job.briefJson ? JSON.parse(job.briefJson) as Record<string, unknown> & { kittl?: Record<string, unknown> } : null
  if (!brief?.imageUrl) throw new DesignSubmissionError("This design has no original Kittl image to start again from.")
  const bundle = isBundleProduct(job.productType)
  if (bundle && !Array.isArray(brief.imageUrls)) throw new DesignSubmissionError("This set has no original Kittl images to start again from.")
  if (repository.listJobEvents(jobId).some((event) => event.eventType === SOURCE_REPLACED_EVENT || event.eventType === SOURCES_REORDERED_EVENT)) {
    throw new DesignSubmissionError("This design has images replaced or reordered by the owner; restarting would bring back the Kittl versions and order. Discard it and submit it again.")
  }

  const restarted = await submitClaudeDesign({
    productType: job.productType,
    prompt: job.sourcePrompt,
    ...(bundle ? { imageUrls: brief.imageUrls, sharedBackground: brief.sharedBackground ?? undefined } : { imageUrl: brief.imageUrl }),
    primaryKeyword: brief.primaryKeyword ?? undefined,
    secondaryKeywords: brief.secondaryKeywords ?? undefined,
    collection: brief.collection ?? undefined,
    cropAnchor: brief.cropAnchor ?? undefined,
    rationale: brief.rationale ?? undefined,
    tagCandidates: brief.tagCandidates ?? undefined,
    competitorListings: brief.competitorListings ?? undefined,
    kittl: brief.kittl ?? undefined,
    researchSource: brief.researchSource ?? undefined,
  }, { replacesJobId: job.id })
  await discardJob(jobId, `Restarted as ${restarted.productCode}.`)
  const approved = repository.reviewJob(restarted.id, "approve", `Restart of ${job.productCode}.`)
  return { previous: job.productCode, job: approved }
}

const SOURCE_REPLACED_EVENT = "SOURCE_REPLACED"
const SOURCES_REORDERED_EVENT = "SOURCES_REORDERED"

/**
 * Sets: cambia el orden de las imágenes (A, B, C = posición en los mockups).
 * order: letras actuales en el nuevo orden, p. ej. ["c", "a", "b"] → la C pasa a ser A.
 */
export function reorderDesignSources(jobId: string, order: unknown, options: { repository?: AutomationRepository } = {}) {
  const repository = options.repository ?? new AutomationRepository()
  const job = repository.getJob(jobId)
  if (!job) throw new DesignSubmissionError("Automation job not found.")
  if (!isBundleProduct(job.productType)) throw new DesignSubmissionError("Only sets have images to reorder.")
  if (job.status !== "PENDING_APPROVAL") throw new DesignSubmissionError("Only designs pending approval can be reordered.")
  const slotKeys = getProductionProductContract(job.productType).source.slotKeys
  const letters = slotKeys.map((slotKey) => sourceSlotLetter(slotKey).toLowerCase())
  const requested = Array.isArray(order) ? order.map((item) => String(item).toLowerCase()) : []
  if (requested.length !== letters.length || [...requested].sort().join() !== [...letters].sort().join()) {
    throw new DesignSubmissionError(`The order must list ${letters.map((letter) => letter.toUpperCase()).join(", ")} once each.`)
  }
  if (requested.join() === letters.join()) return { order: letters.map((letter) => letter.toUpperCase()) }
  const files = repository.listJobFiles(jobId)
  for (const slotKey of slotKeys) {
    if (!files.some((file) => file.slotKey === slotKey && file.r2Key && file.status !== "DELETED")) {
      throw new DesignSubmissionError(`Image ${sourceSlotLetter(slotKey).toUpperCase()} is missing.`)
    }
  }
  // La imagen que estaba en requested[i] pasa al slot i.
  const mapping = Object.fromEntries(requested.map((letter, index) => [slotKeys[letters.indexOf(letter)], slotKeys[index]]))
  repository.reassignSourceSlots(jobId, mapping)
  repository.recordJobEvent(jobId, SOURCES_REORDERED_EVENT, `Owner reordered the set images: ${requested.join("").toUpperCase()} → ABC.`, { order: requested })
  return { order: requested.map((letter) => letter.toUpperCase()) }
}

/**
 * El dueño sustituye una imagen de un diseño pendiente de aprobar por un archivo
 * editado en su PC (p. ej. retocado en Photoshop). Se guarda byte a byte, sin
 * recomprimir, con las mismas comprobaciones que la entrada desde Kittl.
 * `slot`: "a" para individuales; "a" | "b" | "c" en sets.
 */
export async function replaceDesignSource(
  jobId: string,
  slot: string,
  body: Buffer,
  options: { repository?: AutomationRepository } = {}
) {
  const repository = options.repository ?? new AutomationRepository()
  const job = repository.getJob(jobId)
  if (!job) throw new DesignSubmissionError("Automation job not found.")
  if (job.status !== "PENDING_APPROVAL") {
    throw new DesignSubmissionError("Only designs waiting for approval can have an image replaced.")
  }
  const slotKeys = getProductionProductContract(job.productType).source.slotKeys
  const letter = slot.trim().toUpperCase()
  const slotKey = slotKeys.find((key) => sourceSlotLetter(key) === letter)
  if (!slotKey) throw new DesignSubmissionError(`This design has no image ${letter}.`)
  if (!body.length) throw new DesignSubmissionError("The file is empty.")
  if (body.length > MAX_DESIGN_SOURCE_BYTES) throw new DesignSubmissionError("The file exceeds the 100 MB limit.")

  const contentType = assertSourceAcceptedForProduct(job.productType, sniffImageMimeType(body))
  assertPngDesignReady(job.productType, body)
  const bundle = isBundleProduct(job.productType)
  if (bundle) await assertBundleDesignShape(body, letter)
  const { width, height } = await sharp(body).metadata()

  const previous = repository.listJobFiles(jobId).find((file) => file.slotKey === slotKey)
  const extension = EXTENSIONS[contentType]
  const sha256 = crypto.createHash("sha256").update(body).digest("hex")
  // Nombre único: tras reordenar un set, «Design-A» puede ser el archivo de otro slot.
  const name = `${bundle ? `Design-${letter}` : "Design"}-${sha256.slice(0, 10)}.${extension}`
  const key = `production-staging/${job.productCode}/source/${name}`
  await uploadAutomationSource({ key, body, contentType, sha256 })
  repository.registerTemporarySource(jobId, {
    relativePath: `Source/${name}`,
    r2Key: key,
    contentType,
    byteSize: body.length,
    sha256,
  }, slotKey)
  if (previous?.r2Key && previous.r2Key !== key) {
    await deleteAutomationSource(previous.r2Key).catch((error) =>
      console.error("Could not delete the replaced source:", error)
    )
  }
  const megabytes = (body.length / 1024 / 1024).toFixed(1)
  repository.recordJobEvent(
    jobId,
    SOURCE_REPLACED_EVENT,
    `Owner replaced image ${letter} with an edited file (${width} x ${height} px, ${megabytes} MB).`,
    { slotKey, sha256, byteSize: body.length, width, height, contentType }
  )
  return { productCode: job.productCode, slot: letter, width, height, byteSize: body.length, contentType }
}

export { DesignSubmissionError }
