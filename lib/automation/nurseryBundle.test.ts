import { afterEach, describe, expect, it } from "vitest"
import type Database from "better-sqlite3"
import { openAutomationDatabase } from "./db/database"
import { AutomationRepository } from "./repository"
import { DesignSubmissionError, parseDesignSubmission } from "./designIntake"
import { classifyAutomationOutput, validateAutomationOutputFiles } from "./outputFiles"
import { BUNDLE_SOURCE_SLOTS, getProductionProductContract, originalSlotFor, sourceSlotLetter } from "./productContracts"
import { bundleOptions } from "./bundles"
import { originalArchiveKey } from "./mediaRefresh"
import { fixedImageAltText } from "../seo/fixedImageAltTexts"
import { FIXED_ETSY_ATTRIBUTES } from "../etsy/fixedAttributes"
import { isAutomationOnlyProduct, normalizeProductType, PROMPT_LAB_PRODUCT_OPTIONS } from "../products"
import type { AutomationJobFile } from "./types"

const KITTL = (name: string) => `https://cache.kittl.com/pr:sharp/plain/api/users/team/uploads/${name}.png`
const CODE = "LBCreaStudio-ABC123"

function verified(slotKey: string): AutomationJobFile {
  return {
    id: slotKey, jobId: "job", slotKey, role: "x", position: null, relativePath: slotKey, r2Key: `key/${slotKey}`,
    contentType: null, byteSize: 1, sha256: "a".repeat(64), status: "VERIFIED", uploadedAt: null, verifiedAt: null,
    deletedAt: null, lastError: null, createdAt: "", updatedAt: "",
  }
}

describe("Nursery Bundles: product and contract", () => {
  it("is a product of its own, only through automation", () => {
    expect(normalizeProductType("nursery_bundle")).toBe("nursery_bundle")
    expect(isAutomationOnlyProduct("nursery_bundle")).toBe(true)
    expect(isAutomationOnlyProduct("nursery_wall_art")).toBe(false)
    expect(PROMPT_LAB_PRODUCT_OPTIONS.some((option) => option.value === "nursery_bundle")).toBe(false)
  })

  it("orders the Etsy photos as defined by the owner", () => {
    const contract = getProductionProductContract("nursery_bundle")
    // portada, vista previa, set, descuentos, A, B, C, qué recibes, set, guía, set, por qué elegirnos
    expect(contract.listing.etsyImageOrder).toEqual([1, 12, 3, 5, 4, 6, 7, 13, 9, 8, 10, 11])
    expect(contract.listing.seoImageSlot).toBe(12)
    expect(contract.source.slotKeys).toEqual(["source:primary", "source:b", "source:c"])
    expect(contract.label).toBe("Nursery Bundles")
  })

  it("maps source slots to letters and archive slots", () => {
    expect(BUNDLE_SOURCE_SLOTS.map(sourceSlotLetter)).toEqual(["A", "B", "C"])
    expect(originalSlotFor("source:primary")).toBe("original:primary")
    expect(originalSlotFor("source:c")).toBe("original:c")
    expect(originalArchiveKey(CODE, "Source/Design-B.png")).toBe(`deliverables/${CODE}/original-b.png`)
    expect(originalArchiveKey(CODE, "Source/Design.png")).toBe(`deliverables/${CODE}/original.png`)
  })
})

describe("Nursery Bundles: design submission", () => {
  it("takes 3 images in order and an optional shared background", () => {
    const submission = parseDesignSubmission({
      productType: "nursery_bundle",
      prompt: "Adventure animals set",
      imageUrls: [KITTL("a"), KITTL("b"), KITTL("c")],
      sharedBackground: "#f7f0e3",
    })
    expect(submission.imageUrls.map((url) => url.pathname.split("/").pop())).toEqual(["a.png", "b.png", "c.png"])
    expect(submission.imageUrl.toString()).toBe(KITTL("a"))
    expect(submission.brief.sharedBackground).toBe("#F7F0E3")
  })

  it("rejects incomplete sets, repeated images, bad colors and mixed fields", () => {
    const base = { productType: "nursery_bundle", prompt: "Set" }
    expect(() => parseDesignSubmission({ ...base, imageUrls: [KITTL("a"), KITTL("b")] })).toThrow(DesignSubmissionError)
    expect(() => parseDesignSubmission({ ...base, imageUrl: KITTL("a") })).toThrow(/imageUrls/)
    expect(() => parseDesignSubmission({ ...base, imageUrls: [KITTL("a"), KITTL("a"), KITTL("c")] })).toThrow(/different/)
    expect(() => parseDesignSubmission({ ...base, imageUrls: [KITTL("a"), "https://evil.com/x.png", KITTL("c")] })).toThrow(/kittl/)
    expect(() => parseDesignSubmission({ ...base, imageUrls: [KITTL("a"), KITTL("b"), KITTL("c")], sharedBackground: "cream" })).toThrow(/hex/)
    expect(() => parseDesignSubmission({ productType: "nursery_wall_art", prompt: "x", imageUrl: KITTL("a"), sharedBackground: "#FFFFFF" })).toThrow(/bundle/)
    expect(() => parseDesignSubmission({ productType: "nursery_wall_art", prompt: "x", imageUrls: [KITTL("a"), KITTL("b"), KITTL("c")] })).toThrow(/bundle/)
  })

  it("keeps single products unchanged", () => {
    const submission = parseDesignSubmission({ productType: "nursery_wall_art", prompt: "Fox", imageUrl: KITTL("a") })
    expect(submission.imageUrls).toHaveLength(1)
    expect(submission.brief.sharedBackground).toBeUndefined()
  })

  it("passes the shared background to Automaty", () => {
    expect(bundleOptions(JSON.stringify({ sharedBackground: "#f9ecde" }))).toEqual({ sharedBackground: "#F9ECDE" })
    expect(bundleOptions(JSON.stringify({ sharedBackground: null }))).toEqual({ sharedBackground: null })
    expect(bundleOptions("not json")).toEqual({ sharedBackground: null })
  })
})

describe("Nursery Bundles: outputs", () => {
  const key = (relativePath: string) =>
    classifyAutomationOutput({ productType: "nursery_bundle", productCode: CODE, relativePath }).r2Key

  it("classifies the 13th image, the ZIPs and the PDF thumbnails", () => {
    expect(key("13.png")).toBe(`mockups/${CODE}/mockup-13.png`)
    expect(key("Diseños Finales/Nursery-Print-2.zip")).toBe(`deliverables/${CODE}/Nursery-Print-2.zip`)
    expect(key("Diseños Finales/preview-3.jpg")).toBe(`deliverables/${CODE}/preview-3.jpg`)
    expect(() => key("Diseños Finales/2x3.jpg")).toThrow(/Unsupported deliverable/)
    expect(() => key("14.jpg")).toThrow(/Unsupported listing media/)
    // Los individuales siguen sin admitir una imagen 13.
    expect(() => classifyAutomationOutput({ productType: "nursery_wall_art", productCode: CODE, relativePath: "13.png" }))
      .toThrow(/Unsupported listing media/)
  })

  it("requires every bundle slot", () => {
    const files = [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((slot) => verified(`listing:${slot}`))
    files.push(verified("pinterest:1"), verified("pinterest:2"), verified("pinterest:3"))
    files.push(...["design_1", "design_2", "design_3", "preview_1", "preview_2", "preview_3"].map((id) => verified(`deliverable:${id}`)))
    expect(() => validateAutomationOutputFiles("nursery_bundle", files)).toThrow("listing:13")
    files.push(verified("listing:13"))
    expect(validateAutomationOutputFiles("nursery_bundle", files).optionalVideoPresent).toBe(false)
  })
})

describe("Nursery Bundles: Etsy fixed data", () => {
  it("has 3 pieces and hand-written alt text for 5, 8, 11 and 13", () => {
    expect(FIXED_ETSY_ATTRIBUTES.nursery_bundle["Number of pieces included"]).toEqual(["3"])
    for (const slot of [5, 8, 11, 13]) expect(fixedImageAltText("nursery_bundle", slot)).toBeTruthy()
    expect(fixedImageAltText("nursery_bundle", 4)).toBeNull()
  })
})

describe("Nursery Bundles: sources in the repository", () => {
  let database: Database.Database | null = null
  afterEach(() => {
    database?.close()
    database = null
  })

  it("stores, verifies, archives and deletes each source separately", () => {
    database = openAutomationDatabase(":memory:")
    const repository = new AutomationRepository(database)
    const job = repository.createJob({ productType: "nursery_bundle", sourcePrompt: "Set" })
    for (const [index, slotKey] of BUNDLE_SOURCE_SLOTS.entries()) {
      repository.registerTemporarySource(job.id, {
        relativePath: `Source/Design-${"ABC"[index]}.png`,
        r2Key: `production-staging/${job.productCode}/source/Design-${"ABC"[index]}.png`,
        contentType: "image/png",
        byteSize: 10,
        sha256: String(index).repeat(64),
      }, slotKey)
    }
    const sources = () => repository.listJobFiles(job.id).filter((file) => file.slotKey.startsWith("source:"))
    expect(sources().map((file) => file.slotKey).sort()).toEqual(["source:b", "source:c", "source:primary"])

    repository.verifyTemporarySource(job.id, "source:b")
    expect(sources().find((file) => file.slotKey === "source:b")?.status).toBe("VERIFIED")
    expect(sources().find((file) => file.slotKey === "source:c")?.status).toBe("UPLOADED")

    repository.registerArchivedOriginal(job.id, { relativePath: "Source/Design-B.png", r2Key: "k", contentType: null, byteSize: null, sha256: null }, "original:b")
    repository.markTemporarySourceDeleted(job.id, "source:b")
    expect(sources().find((file) => file.slotKey === "source:b")?.status).toBe("DELETED")
    expect(sources().find((file) => file.slotKey === "source:primary")?.status).toBe("UPLOADED")
    expect(repository.listJobFiles(job.id).some((file) => file.slotKey === "original:b")).toBe(true)
    expect(() => repository.registerTemporarySource(job.id, {
      relativePath: "x", r2Key: "x", contentType: "image/png", byteSize: 1, sha256: "x",
    }, "listing:1")).toThrow(/Invalid source slot/)
  })
})
