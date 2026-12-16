import { describe, expect, it } from "vitest"
import { repairListingVideos, type VideoRepairDeps } from "./videoRepair"

function deps(videos: Record<string, number | null>, uploads: string[] = []): VideoRepairDeps {
  const jobs = [
    { id: "j1", productCode: "LBCreaStudio-AAAAAA", etsyDraftId: "1", status: "COMPLETED" },
    { id: "j2", productCode: "LBCreaStudio-BBBBBB", etsyDraftId: "2", status: "PINTEREST_PUBLISHING" },
    { id: "j3", productCode: "LBCreaStudio-CCCCCC", etsyDraftId: "3", status: "COMPLETED" },
    { id: "j4", productCode: "LBCreaStudio-DDDDDD", etsyDraftId: "4", status: "CANCELED" },
  ]
  return {
    repository: {
      listJobs: () => jobs as never,
      getJobByProductCode: (code: string) => (jobs.find((job) => job.productCode === code) ?? null) as never,
      listJobFiles: (jobId: string) => (jobId === "j3" ? [] : [{ slotKey: "listing:2", r2Key: `v/${jobId}.mp4`, deletedAt: null }]) as never,
      recordJobEvent: () => undefined as never,
    },
    getEtsyToken: async () => ({}) as never,
    getShopId: async () => 9,
    publicUrl: (key) => `https://r2.example/${key}`,
    countVideos: (async (_token: unknown, listingId: string) => videos[listingId] ?? 0) as never,
    uploadVideo: (async (_ref: unknown, input: { url: string }) => { uploads.push(input.url) }) as never,
  }
}

describe("repairListingVideos", () => {
  it("reports listings without video in dry run", async () => {
    const report = await repairListingVideos({ dryRun: true }, deps({ "1": 1, "2": 0, "3": 0 }))
    expect(report.summary).toEqual({ has_video: 1, missing: 1, no_video_in_r2: 1 })
    expect(report.results.map((item) => [item.productCode, item.status])).toEqual([
      ["LBCreaStudio-BBBBBB", "missing"], ["LBCreaStudio-CCCCCC", "no_video_in_r2"],
    ])
  })
  it("needs owner approval to upload", async () => {
    await expect(repairListingVideos({ dryRun: false }, deps({}))).rejects.toThrow(/ownerApproved/)
  })
  it("uploads the R2 video to listings that lack it", async () => {
    const uploads: string[] = []
    const report = await repairListingVideos({ dryRun: false, ownerApproved: true }, deps({ "1": 1, "2": 0, "3": 0 }, uploads))
    expect(uploads).toEqual(["https://r2.example/v/j2.mp4"])
    expect(report.summary.uploaded).toBe(1)
  })
})
