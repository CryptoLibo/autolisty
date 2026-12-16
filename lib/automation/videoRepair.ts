// Revisión y reparación de videos: listings de la automatización que quedaron sin video en Etsy
// (la subida se cortaba por tiempo). El video ya está en R2 (slot listing:2), así que se
// vuelve a subir desde ahí, sin pasar por Automaty. Solo con la aprobación del propietario.
import type { EtsyTokenPayload } from "../etsy/auth"
import { countListingVideos, syncDraftVideo } from "../etsy/draftSync"
import type { AutomationRepository } from "./repository"

const WITH_LISTING = new Set(["WAITING_ETSY_REVIEW", "PINTEREST_PUBLISHING", "COMPLETED"])

export type VideoRepairDeps = {
  repository: Pick<AutomationRepository, "listJobs" | "getJobByProductCode" | "listJobFiles" | "recordJobEvent">
  getEtsyToken: () => Promise<EtsyTokenPayload | null>
  getShopId: (token: EtsyTokenPayload) => Promise<number>
  publicUrl: (key: string) => string
  countVideos?: typeof countListingVideos
  uploadVideo?: typeof syncDraftVideo
}

export type VideoRepairResult = {
  productCode: string
  listingId: string
  status: "has_video" | "missing" | "uploaded" | "no_video_in_r2" | "failed" | "unknown"
  detail?: string
}

export async function repairListingVideos(
  input: { productCodes?: string[]; dryRun: boolean; ownerApproved?: boolean },
  deps: VideoRepairDeps
) {
  if (!input.dryRun && input.ownerApproved !== true) {
    throw new Error("Uploading videos needs the owner's explicit approval (ownerApproved=true); use dryRun to check first.")
  }
  const countVideos = deps.countVideos ?? countListingVideos
  const uploadVideo = deps.uploadVideo ?? syncDraftVideo
  const token = await deps.getEtsyToken()
  if (!token) throw new Error("Etsy is not connected in Autolisty.")
  const shopId = await deps.getShopId(token)

  const jobs = input.productCodes?.length
    ? input.productCodes.map((code) => deps.repository.getJobByProductCode(code)).filter((job) => job !== null)
    : deps.repository.listJobs(1000)
  const results: VideoRepairResult[] = []
  for (const job of jobs) {
    if (!job.etsyDraftId || !WITH_LISTING.has(job.status)) continue
    const base = { productCode: job.productCode, listingId: job.etsyDraftId }
    const count = await countVideos(token, job.etsyDraftId)
    if (count === null) { results.push({ ...base, status: "unknown", detail: "Etsy no devolvió los videos." }); continue }
    if (count > 0) { results.push({ ...base, status: "has_video" }); continue }
    const video = deps.repository.listJobFiles(job.id).find((file) => file.slotKey === "listing:2")
    if (!video?.r2Key || video.deletedAt) { results.push({ ...base, status: "no_video_in_r2" }); continue }
    if (input.dryRun) { results.push({ ...base, status: "missing" }); continue }
    try {
      await uploadVideo({ token, shopId, listingId: job.etsyDraftId }, { url: deps.publicUrl(video.r2Key), name: `${job.productCode}.mp4` })
      deps.repository.recordJobEvent(job.id, "VIDEO_REPAIRED", "Video subido a Etsy desde R2 (reparación aprobada por el propietario).")
      results.push({ ...base, status: "uploaded" })
    } catch (error) {
      results.push({ ...base, status: "failed", detail: error instanceof Error ? error.message.slice(0, 300) : "Error" })
    }
  }
  const summary: Record<string, number> = {}
  for (const result of results) summary[result.status] = (summary[result.status] ?? 0) + 1
  return {
    dryRun: input.dryRun,
    checked: results.length,
    summary,
    results: results.filter((result) => result.status !== "has_video"),
  }
}
