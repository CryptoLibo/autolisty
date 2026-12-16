// «Vencen este mes»: política de renovación de listings aprobada por el propietario (16/dic/2026).
//   A · Ganadores: ventas, 3+ favoritos o 50+ vistas → renovar siempre, anuncios y variaciones.
//   B · Señales: 15-49 vistas o 1-2 favoritos → optimizar SEO y un ciclo más; si no mejora → C.
//   C · Evergreen muerto: <10 vistas tras 4+ meses y sin favoritos → auto-renovación off.
//   D · Temporada: activo solo en su ventana; fuera de ella se desactiva y se reactiva 6-8 semanas antes.
// Nada se cambia sin la aprobación del propietario; los cambios van por la API oficial de Etsy.
import type Database from "better-sqlite3"
import type { EtsyTokenPayload } from "./auth"
import { etsyFetch } from "./client"

export type RenewalCategory = "A" | "B" | "C" | "D" | "NEW"
export type RenewalAction = "renew" | "optimize" | "auto_renew_off" | "deactivate" | "keep_in_season" | "wait"

export type RenewalListingInput = {
  listingId: number
  title: string
  tags: string[]
  views: number
  favorites: number
  sales: number
  createdAt: number // segundos
  endingAt: number | null // segundos
  autoRenew: boolean
  state: string
}

export type PreviousDecision = { category: string; views: number; favorites: number; sales: number; decidedAt: string }

type Season = { name: string; words: RegExp; start: [number, number]; end: [number, number] }

// Ventanas [mes, día] en las que el listing debe estar activo (incluye las 6-8 semanas previas).
export const SEASONS: Season[] = [
  { name: "Christmas", words: /\b(christmas|xmas|santa|nativity|noel|holiday village|nutcracker)\b/i, start: [10, 1], end: [12, 26] },
  { name: "Halloween", words: /\b(halloween|spooky|jack o lantern|witch)\b/i, start: [8, 15], end: [10, 31] },
  { name: "Thanksgiving", words: /\b(thanksgiving)\b/i, start: [9, 15], end: [11, 28] },
  { name: "Valentine's Day", words: /\b(valentine|valentines)\b/i, start: [12, 20], end: [2, 14] },
  { name: "Easter", words: /\b(easter)\b/i, start: [2, 1], end: [4, 25] },
  { name: "St. Patrick's Day", words: /\b(st\.? patrick|saint patrick|shamrock)\b/i, start: [2, 1], end: [3, 17] },
  { name: "Fourth of July", words: /\b(4th of july|fourth of july|independence day)\b/i, start: [5, 15], end: [7, 5] },
]

export function detectSeason(title: string, tags: string[]) {
  const text = [title, ...tags].join(" ")
  return SEASONS.find((season) => season.words.test(text)) ?? null
}

function dayOfYearKey(month: number, day: number) { return month * 100 + day }

export function isInSeason(season: Season, now: Date) {
  const today = dayOfYearKey(now.getUTCMonth() + 1, now.getUTCDate())
  const start = dayOfYearKey(...season.start)
  const end = dayOfYearKey(...season.end)
  return start <= end ? today >= start && today <= end : today >= start || today <= end
}

/** Próxima fecha de reactivación (inicio de la ventana) para un listing de temporada. */
export function nextSeasonStart(season: Season, now: Date) {
  const year = now.getUTCFullYear()
  const candidate = new Date(Date.UTC(year, season.start[0] - 1, season.start[1]))
  return candidate.getTime() > now.getTime() ? candidate : new Date(Date.UTC(year + 1, season.start[0] - 1, season.start[1]))
}

const FOUR_MONTHS_DAYS = 120

export function classifyRenewal(listing: RenewalListingInput, previous: PreviousDecision | null, now = new Date()) {
  const ageDays = Math.floor((now.getTime() / 1000 - listing.createdAt) / 86_400)
  const winner = listing.sales > 0 || listing.favorites >= 3 || listing.views >= 50
  const season = detectSeason(listing.title, listing.tags)

  if (season) {
    if (!isInSeason(season, now)) {
      return {
        category: "D" as RenewalCategory, action: "deactivate" as RenewalAction, season: season.name,
        reason: `Temporada ${season.name} fuera de ventana: desactivar y reactivar el ${nextSeasonStart(season, now).toISOString().slice(0, 10)}.${winner ? " Es un ganador: reactivarlo sí o sí." : ""}`,
      }
    }
    return {
      category: "D" as RenewalCategory, action: "keep_in_season" as RenewalAction, season: season.name,
      reason: `Temporada ${season.name} en curso: mantener activo hasta el fin de la ventana.`,
    }
  }

  if (winner) {
    const why = listing.sales > 0 ? `${listing.sales} venta(s)` : listing.favorites >= 3 ? `${listing.favorites} favoritos` : `${listing.views} vistas`
    return { category: "A" as RenewalCategory, action: "renew" as RenewalAction, season: null,
      reason: `Ganador (${why}): renovar, mantener en anuncios y crear variaciones.` }
  }

  if (listing.favorites === 0 && listing.views < 10 && ageDays >= FOUR_MONTHS_DAYS) {
    return { category: "C" as RenewalCategory, action: "auto_renew_off" as RenewalAction, season: null,
      reason: `Sin señales (${listing.views} vistas, 0 favoritos en ${Math.round(ageDays / 30)} meses): dejar vencer y reutilizar el diseño en bundles.` }
  }

  const signal = (listing.views >= 15 && listing.views < 50) || (listing.favorites >= 1 && listing.favorites <= 2)
  if (previous?.category === "B") {
    const improved = listing.sales > previous.sales || listing.favorites > previous.favorites || listing.views - previous.views >= 10
    if (!improved) {
      return { category: "C" as RenewalCategory, action: "auto_renew_off" as RenewalAction, season: null,
        reason: `Ya tuvo su ciclo extra como B (desde ${previous.decidedAt.slice(0, 10)}) sin mejorar: dejar vencer.` }
    }
  }
  if (signal || ageDays >= FOUR_MONTHS_DAYS) {
    return { category: "B" as RenewalCategory, action: "optimize" as RenewalAction, season: null,
      reason: signal
        ? `Señales (${listing.views} vistas, ${listing.favorites} favoritos): optimizar SEO con términos reales y renovar un ciclo más.`
        : `Señal débil (${listing.views} vistas): optimizar SEO y renovar un ciclo más.` }
  }
  return { category: "NEW" as RenewalCategory, action: "wait" as RenewalAction, season: null,
    reason: `Listing nuevo (${ageDays} días): aún sin datos suficientes, renovar.` }
}

type EtsyShopListing = {
  listing_id: number; title?: string; tags?: string[]; views?: number; num_favorers?: number
  created_timestamp?: number; original_creation_timestamp?: number; ending_timestamp?: number
  should_auto_renew?: boolean; state?: string; url?: string
}

async function fetchActiveListings(token: EtsyTokenPayload, shopId: number, fetchPage = etsyFetch) {
  const listings: EtsyShopListing[] = []
  for (let page = 0; page < 10; page++) {
    const response = await fetchPage(`/application/shops/${shopId}/listings?state=active&limit=100&offset=${page * 100}`, token)
    if (!response.ok) throw new Error(`Etsy respondió ${response.status} al leer los listings activos.`)
    const body = await response.json() as { count?: number; results?: EtsyShopListing[] }
    const results = Array.isArray(body.results) ? body.results : []
    listings.push(...results)
    if ((page + 1) * 100 >= Number(body.count ?? 0) || results.length === 0) break
  }
  return listings
}

function lifetimeSales(database: Database.Database) {
  const rows = database.prepare(`SELECT listing_id AS listingId, SUM(quantity) AS units
    FROM dashboard_etsy_transactions WHERE listing_id IS NOT NULL GROUP BY listing_id`).all() as Array<{ listingId: number; units: number }>
  return new Map(rows.map((row) => [Number(row.listingId), Number(row.units)]))
}

function previousDecisions(database: Database.Database) {
  const rows = database.prepare(`SELECT listing_id AS listingId, category, views, favorites, sales, decided_at AS decidedAt
    FROM listing_renewal_decisions ORDER BY decided_at ASC`).all() as Array<PreviousDecision & { listingId: number }>
  return new Map(rows.map((row) => [Number(row.listingId), row]))
}

/** Listings activos que vencen en los próximos `days` días, más los de temporada fuera de ventana. */
export async function getRenewalReview(
  { database, token, shopId, days = 31, now = new Date(), fetchPage = etsyFetch }:
  { database: Database.Database; token: EtsyTokenPayload; shopId: number; days?: number; now?: Date; fetchPage?: typeof etsyFetch }
) {
  const listings = await fetchActiveListings(token, shopId, fetchPage)
  const sales = lifetimeSales(database)
  const decisions = previousDecisions(database)
  const horizon = now.getTime() / 1000 + days * 86_400
  const items = []
  for (const listing of listings) {
    const input: RenewalListingInput = {
      listingId: listing.listing_id,
      title: listing.title ?? "",
      tags: Array.isArray(listing.tags) ? listing.tags : [],
      views: Number(listing.views ?? 0),
      favorites: Number(listing.num_favorers ?? 0),
      sales: sales.get(listing.listing_id) ?? 0,
      createdAt: Number(listing.original_creation_timestamp ?? listing.created_timestamp ?? now.getTime() / 1000),
      endingAt: listing.ending_timestamp ? Number(listing.ending_timestamp) : null,
      autoRenew: Boolean(listing.should_auto_renew),
      state: listing.state ?? "active",
    }
    const verdict = classifyRenewal(input, decisions.get(input.listingId) ?? null, now)
    const expiresSoon = input.endingAt != null && input.endingAt <= horizon
    const outOfSeason = verdict.category === "D" && verdict.action === "deactivate"
    if (!expiresSoon && !outOfSeason) continue
    items.push({ ...input, ...verdict, expiresSoon, url: listing.url ?? `https://www.etsy.com/listing/${input.listingId}` })
  }
  items.sort((a, b) => (a.endingAt ?? Infinity) - (b.endingAt ?? Infinity))
  const summary = { A: 0, B: 0, C: 0, D: 0, NEW: 0 } as Record<RenewalCategory, number>
  for (const item of items) summary[item.category] += 1
  return { generatedAt: now.toISOString(), days, totalActive: listings.length, salesSource: "dashboard_orders", summary, items }
}

export type ApplyRenewalInput = {
  listingId: number
  action: "auto_renew_off" | "auto_renew_on" | "deactivate"
  category: string
  views: number
  favorites: number
  sales: number
}

/** Aplica la decisión aprobada por el propietario (API oficial de Etsy) y la registra. */
export async function applyRenewalDecision(
  { database, token, shopId, input, now = new Date(), fetchPage = etsyFetch }:
  { database: Database.Database; token: EtsyTokenPayload; shopId: number; input: ApplyRenewalInput; now?: Date; fetchPage?: typeof etsyFetch }
) {
  if (!Number.isSafeInteger(input.listingId) || input.listingId <= 0) throw new Error("listingId inválido.")
  const body = input.action === "deactivate"
    ? new URLSearchParams({ state: "inactive" })
    : new URLSearchParams({ should_auto_renew: input.action === "auto_renew_on" ? "true" : "false" })
  const response = await fetchPage(`/application/shops/${shopId}/listings/${input.listingId}`, token, {
    method: "PATCH",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  })
  if (!response.ok) throw new Error(`Etsy rechazó el cambio (${response.status}).`)
  recordRenewalDecision(database, input, now)
  return { listingId: input.listingId, action: input.action }
}

/** Registra una decisión sin cambiar nada en Etsy (A renovar / B optimizar). */
export function recordRenewalDecision(database: Database.Database, input: Omit<ApplyRenewalInput, "action"> & { action: string }, now = new Date()) {
  database.prepare(`INSERT INTO listing_renewal_decisions (listing_id, category, action, views, favorites, sales, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(input.listingId, input.category, input.action, input.views, input.favorites, input.sales, now.toISOString())
}
