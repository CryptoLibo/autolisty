import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { runAutomationMigrations } from "../automation/db/migrations"
import { classifyRenewal, getRenewalReview, renewExpiredListings, type RenewalListingInput } from "./renewal"

const now = new Date("2026-12-16T12:00:00Z")
const day = 86_400
const sec = now.getTime() / 1000
const base: RenewalListingInput = {
  listingId: 1, title: "Vintage Heron Print, Antique Bird Wall Art", tags: ["heron print"], views: 5, favorites: 0, sales: 0,
  createdAt: sec - 130 * day, endingAt: null, state: "expired",
}

describe("classifyRenewal", () => {
  it("A: sales, 3+ favorites or 50+ views → renew now", () => {
    expect(classifyRenewal({ ...base, sales: 1 }, null, now)).toMatchObject({ category: "A", recommendation: "renew", renewNow: true })
    expect(classifyRenewal({ ...base, favorites: 3 }, null, now).category).toBe("A")
    expect(classifyRenewal({ ...base, views: 50 }, null, now).category).toBe("A")
  })
  it("B: signals → optimize and renew", () => {
    expect(classifyRenewal({ ...base, views: 20 }, null, now)).toMatchObject({ category: "B", recommendation: "optimize_and_renew" })
  })
  it("C: no signals after 4 months → do not renew", () => {
    expect(classifyRenewal(base, null, now)).toMatchObject({ category: "C", recommendation: "do_not_renew", renewNow: false })
  })
  it("B that did not improve in its extra cycle becomes C", () => {
    const previous = { category: "B", views: 18, favorites: 0, sales: 0, decidedAt: "2026-08-10T00:00:00Z" }
    expect(classifyRenewal({ ...base, views: 22 }, previous, now).category).toBe("C")
    expect(classifyRenewal({ ...base, views: 40 }, previous, now).category).toBe("B")
  })
  it("D: Christmas/winter expire and wait until November", () => {
    const xmas = { ...base, title: "Vintage Santa Claus Print", sales: 2 }
    expect(classifyRenewal(xmas, null, now)).toMatchObject({ category: "D", recommendation: "renew", renewNow: true })
    expect(classifyRenewal(xmas, null, new Date("2027-01-05T00:00:00Z")))
      .toMatchObject({ recommendation: "renew_in_season", renewOn: "2027-11-01", renewNow: false })
    const winter = { ...base, title: "Winter Cardinal Print", tags: ["snowy bird"] }
    expect(classifyRenewal(winter, null, new Date("2027-03-02T00:00:00Z"))).toMatchObject({ season: "Invierno", renewOn: "2027-11-01" })
  })
  it("D active: decided by the expiry date", () => {
    const active = { ...base, title: "Santa Print", state: "active", endingAt: sec + 40 * day }
    expect(classifyRenewal(active, null, now)).toMatchObject({ recommendation: "renew_in_season", renewOn: "2027-11-01" })
  })
})

function database() {
  const db = new Database(":memory:")
  runAutomationMigrations(db)
  return db
}

const etsyListing = (id: number, title: string, extra: Record<string, unknown> = {}) => ({
  listing_id: id, title, tags: [], views: 3, num_favorers: 0, created_timestamp: sec - 200 * day, ...extra,
})

function fakeEtsy(active: unknown[], expired: unknown[], calls: Array<{ path: string; body: string }> = []) {
  return (async (path: string, _token: unknown, init?: RequestInit) => {
    calls.push({ path, body: String(init?.body ?? "") })
    if (path.includes("state=active")) return new Response(JSON.stringify({ count: active.length, results: active }))
    if (path.includes("state=expired")) return new Response(JSON.stringify({ count: expired.length, results: expired }))
    return new Response("{}")
  }) as never
}

describe("getRenewalReview", () => {
  it("lists listings expiring soon and expired ones with renewNow", async () => {
    const review = await getRenewalReview({
      database: database(), token: {} as never, shopId: 9, now,
      fetchPage: fakeEtsy(
        [etsyListing(1, "Heron Print", { ending_timestamp: sec + 10 * day }), etsyListing(2, "Owl Print", { ending_timestamp: sec + 90 * day })],
        [etsyListing(3, "Santa Print"), etsyListing(4, "Duck Print"), etsyListing(5, "Fox Print", { views: 80 })],
      ),
    })
    expect(review.expiringSoon.items.map((item) => item.listingId)).toEqual([1])
    expect(review.expired.items.map((item) => [item.listingId, item.category, item.renewNow])).toEqual([[5, "A", true], [3, "D", true], [4, "C", false]])
    expect(review.expired.renewNowCount).toBe(2)
  })
})

describe("renewExpiredListings", () => {
  it("renews only expired listings through the official PATCH and records them", async () => {
    const db = database()
    const calls: Array<{ path: string; body: string }> = []
    const result = await renewExpiredListings({
      database: db, token: {} as never, shopId: 9, now,
      fetchPage: fakeEtsy([], [etsyListing(5, "Fox Print")], calls),
      items: [{ listingId: 5, category: "A", views: 80, favorites: 0, sales: 0 }, { listingId: 6, category: "A", views: 1, favorites: 0, sales: 0 }],
    })
    expect(result).toEqual({ renewed: [5], skipped: [{ listingId: 6, reason: "No está expirado en Etsy." }] })
    expect(calls.filter((call) => call.body)).toEqual([{ path: "/application/shops/9/listings/5", body: "state=active" }])
    expect(db.prepare("SELECT listing_id AS id, action FROM listing_renewal_decisions").all()).toEqual([{ id: 5, action: "renew" }])
  })
})
