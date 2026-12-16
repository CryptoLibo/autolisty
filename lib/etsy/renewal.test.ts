import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { runAutomationMigrations } from "../automation/db/migrations"
import { applyRenewalDecision, classifyRenewal, getRenewalReview, type RenewalListingInput } from "./renewal"

const now = new Date("2026-12-16T12:00:00Z")
const day = 86_400
const base: RenewalListingInput = {
  listingId: 1, title: "Vintage Heron Print, Antique Bird Wall Art", tags: ["heron print"], views: 5, favorites: 0, sales: 0,
  createdAt: now.getTime() / 1000 - 130 * day, endingAt: now.getTime() / 1000 + 5 * day, autoRenew: true, state: "active",
}

describe("classifyRenewal", () => {
  it("A: sales, 3+ favorites or 50+ views", () => {
    expect(classifyRenewal({ ...base, sales: 1 }, null, now).category).toBe("A")
    expect(classifyRenewal({ ...base, favorites: 3 }, null, now).category).toBe("A")
    expect(classifyRenewal({ ...base, views: 50 }, null, now).action).toBe("renew")
  })
  it("B: 15-49 views or 1-2 favorites", () => {
    expect(classifyRenewal({ ...base, views: 20 }, null, now).action).toBe("optimize")
    expect(classifyRenewal({ ...base, favorites: 1 }, null, now).category).toBe("B")
  })
  it("C: under 10 views after 4 months with no favorites", () => {
    expect(classifyRenewal(base, null, now).action).toBe("auto_renew_off")
  })
  it("B that did not improve in its extra cycle becomes C", () => {
    const previous = { category: "B", views: 18, favorites: 0, sales: 0, decidedAt: "2026-08-10T00:00:00Z" }
    expect(classifyRenewal({ ...base, views: 22 }, previous, now).category).toBe("C")
    expect(classifyRenewal({ ...base, views: 40 }, previous, now).category).toBe("B")
  })
  it("young listings wait", () => {
    expect(classifyRenewal({ ...base, createdAt: now.getTime() / 1000 - 30 * day }, null, now).category).toBe("NEW")
  })
  it("D: seasonal listings only in their window", () => {
    const xmas = { ...base, title: "Vintage Santa Claus Print", sales: 2 }
    expect(classifyRenewal(xmas, null, now).action).toBe("keep_in_season")
    const after = classifyRenewal(xmas, null, new Date("2027-01-05T00:00:00Z"))
    expect(after.action).toBe("deactivate")
    expect(after.reason).toContain("2027-10-01")
    expect(classifyRenewal({ ...base, title: "Valentine Heart Print" }, null, new Date("2027-01-20T00:00:00Z")).action).toBe("keep_in_season")
  })
})

function database() {
  const db = new Database(":memory:")
  runAutomationMigrations(db)
  return db
}

describe("getRenewalReview", () => {
  it("lists listings expiring soon and seasonal ones out of window", async () => {
    const db = database()
    const listing = (id: number, title: string, endDays: number, views = 3) => ({
      listing_id: id, title, tags: [], views, num_favorers: 0, created_timestamp: now.getTime() / 1000 - 200 * day,
      ending_timestamp: now.getTime() / 1000 + endDays * day, should_auto_renew: true, state: "active",
    })
    const fetchPage = async () => new Response(JSON.stringify({ count: 3, results: [
      listing(1, "Heron Print", 10), listing(2, "Cardinal Print", 90, 120), listing(3, "Easter Bunny Print", 90),
    ] }))
    const review = await getRenewalReview({ database: db, token: {} as never, shopId: 9, now, fetchPage: fetchPage as never })
    expect(review.items.map((item) => [item.listingId, item.category])).toEqual([[1, "C"], [3, "D"]])
  })
})

describe("applyRenewalDecision", () => {
  it("sends the official PATCH and records the decision", async () => {
    const db = database()
    const calls: Array<{ path: string; body: string }> = []
    const fetchPage = async (path: string, _token: unknown, init?: RequestInit) => {
      calls.push({ path, body: String(init?.body) })
      return new Response("{}")
    }
    await applyRenewalDecision({ database: db, token: {} as never, shopId: 9, now, fetchPage: fetchPage as never,
      input: { listingId: 5, action: "auto_renew_off", category: "C", views: 3, favorites: 0, sales: 0 } })
    expect(calls).toEqual([{ path: "/application/shops/9/listings/5", body: "should_auto_renew=false" }])
    expect(db.prepare("SELECT category, action FROM listing_renewal_decisions").get()).toEqual({ category: "C", action: "auto_renew_off" })
  })
})
