import { afterEach, describe, expect, it, vi } from "vitest"
import type Database from "better-sqlite3"
import sharp from "sharp"

const uploads = vi.hoisted(() => ({ upload: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) }))
vi.mock("../r2/automationSources", () => ({
  uploadAutomationSource: uploads.upload,
  deleteAutomationSource: uploads.remove,
  getAutomationSource: vi.fn(),
}))
vi.mock("../r2/deleteListingAssets", () => ({ deleteListingAssets: vi.fn() }))

import { openAutomationDatabase } from "./db/database"
import { AutomationRepository } from "./repository"
import { BUNDLE_SOURCE_SLOTS } from "./productContracts"
import { replaceDesignSource } from "./claudeDesigns"

const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 246, g: 240, b: 230 } } }).png().toBuffer()

function pendingBundle(repository: AutomationRepository) {
  const job = repository.createJob({ productType: "nursery_bundle", sourcePrompt: "Set", origin: "claude" })
  for (const [index, slotKey] of BUNDLE_SOURCE_SLOTS.entries()) {
    const letter = "ABC"[index]
    repository.registerTemporarySource(job.id, {
      relativePath: `Source/Design-${letter}.webp`,
      r2Key: `production-staging/${job.productCode}/source/Design-${letter}.webp`,
      contentType: "image/webp",
      byteSize: 10,
      sha256: String(index).repeat(64),
    }, slotKey)
  }
  repository.transitionJob(job.id, "SOURCE_READY", { message: "test" })
  return repository.transitionJob(job.id, "PENDING_APPROVAL", { message: "test" })
}

describe("Replacing a design image before approval", () => {
  let database: Database.Database | null = null
  afterEach(() => {
    database?.close()
    database = null
    uploads.upload.mockClear()
    uploads.remove.mockClear()
  })

  it("stores the owner's file byte for byte in the chosen set slot", async () => {
    database = openAutomationDatabase(":memory:")
    const repository = new AutomationRepository(database)
    const job = pendingBundle(repository)
    const body = await png(1600, 2000)

    const result = await replaceDesignSource(job.id, "c", body, { repository })

    expect(result).toMatchObject({ slot: "C", width: 1600, height: 2000, byteSize: body.length, contentType: "image/png" })
    expect(uploads.upload).toHaveBeenCalledWith(expect.objectContaining({
      key: `production-staging/${job.productCode}/source/Design-C.png`,
      body,
      contentType: "image/png",
    }))
    const source = repository.listJobFiles(job.id).find((file) => file.slotKey === "source:c")
    expect(source).toMatchObject({ r2Key: `production-staging/${job.productCode}/source/Design-C.png`, byteSize: body.length, status: "UPLOADED" })
    expect(uploads.remove).toHaveBeenCalledWith(`production-staging/${job.productCode}/source/Design-C.webp`)
    expect(repository.listJobEvents(job.id).some((event) => event.eventType === "SOURCE_REPLACED")).toBe(true)
    // Las otras imágenes no se tocan.
    expect(repository.listJobFiles(job.id).find((file) => file.slotKey === "source:b")?.r2Key).toMatch(/Design-B\.webp$/)
  })

  it("applies the same checks as the Kittl intake", async () => {
    database = openAutomationDatabase(":memory:")
    const repository = new AutomationRepository(database)
    const job = pendingBundle(repository)
    await expect(replaceDesignSource(job.id, "a", await png(2000, 2000), { repository })).rejects.toThrow(/4:5/)
    await expect(replaceDesignSource(job.id, "b", await png(1200, 1500), { repository })).rejects.toThrow(/wide/)
    await expect(replaceDesignSource(job.id, "d", await png(1600, 2000), { repository })).rejects.toThrow(/no image D/)
    expect(uploads.upload).not.toHaveBeenCalled()
  })

  it("only works while the design waits for approval", async () => {
    database = openAutomationDatabase(":memory:")
    const repository = new AutomationRepository(database)
    const job = pendingBundle(repository)
    repository.reviewJob(job.id, "approve")
    await expect(replaceDesignSource(job.id, "a", await png(1600, 2000), { repository })).rejects.toThrow(/waiting for approval/)
  })
})
