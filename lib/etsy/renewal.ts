// Renovación de listings (política aprobada por el propietario, 16/dic/2026).
// El propietario no usa auto-renovación: los listings cumplen sus 4 meses y pasan a expirados.
// Autolisty muestra los que vencen pronto y los expirados, los clasifica y dice si renovarlos ya,
// esperar a su temporada o dejarlos; la renovación (expirado → activo) se hace en bloque por la
// API oficial de Etsy (updateListing state=active, tarifa de renovación de Etsy) y solo con su aprobación.
//   A · Ganadores: ventas, 3+ favoritos o 50+ vistas → renovar.
//   B · Señales: 15-49 vistas o 1-2 favoritos → optimizar SEO y renovar un ciclo más; si no mejora → C.
//   C · Sin señales: <10 vistas tras 4+ meses y sin favoritos → no renovar (reutilizar en bundles).
//   D · Temporada: renovar solo dentro de su ventana (Navidad/invierno: desde noviembre).
import type Database from "better-sqlite3"
import type { EtsyTokenPayload } from "./auth"
import { etsyFetch } from "./client"

export type RenewalCategory = "A" | "B" | "C" | "D" | "NEW"
export type Recommendation = "renew" | "optimize_and_renew" | "do_not_renew" | "renew_in_season"

export type RenewalListingInput = {
  listingId: number
  title: string
  tags: string[]
  views: number
  favorites: number
  sales: number
  createdAt: number // segundos
  endingAt: number | null // segundos
  state: string
}

export type PreviousDecision = { category: string; views: number; favorites: number; sales: number; decidedAt: string }

export type Season = { name: string; words: RegExp; start: [number, number]; end: [number, number] }

// Ventanas [mes, día] en las que vale la pena tener activo (y renovar) un listing de temporada.
// El orden importa: gana la primera que encaja (un "Christmas winter" es Navidad).
export const SEASONS: Season[] = [
  { name: "Navidad", words: /\b(christmas|xmas|santa|nativity|noel|nutcracker|reindeer|gingerbread)\b/i, start: [11, 1], end: [12, 20] },
  { name: "Halloween", words: /\b(halloween|spooky|jack o lantern|witch|haunted)\b/i, start: [9, 1], end: [10, 25] },
  { name: "Acción de Gracias", words: /\b(thanksgiving)\b/i, start: [10, 1], end: [11, 20] },
  { name: "San Valentín", words: /\b(valentine|valentines)\b/i, start: [1, 1], end: [2, 10] },
  { name: "Pascua", words: /\b(easter)\b/i, start: [2, 15], end: [4, 10] },
  { name: "San Patricio", words: /\b(st\.? patrick|saint patrick|shamrock)\b/i, start: [2, 1], end: [3, 12] },
  { name: "4 de julio", words: /\b(4th of july|fourth of july|independence day)\b/i, start: [5, 20], end: [7, 1] },
  { name: "Invierno", words: /\b(winter|snowy|snowman|snowfall|snow(?! leopard))\b/i, start: [11, 1], end: [1, 31] },
  { name: "Otoño", words: /\b(fall|autumn|harvest|pumpkin)\b/i, start: [8, 20], end: [11, 15] },
  { name: "Primavera", words: /\b(spring)\b/i, start: [2, 20], end: [5, 15] },
]

export function detectSeason(title: string, tags: string[]) {
  const text = [title, ...tags].join(" ")
  return SEASONS.find((season) => season.words.test(text)) ?? null
}

function key(month: number, day: number) { return month * 100 + day }

export function isInSeason(season: Season, date: Date) {
  const today = key(date.getUTCMonth() + 1, date.getUTCDate())
  const start = key(...season.start)
  const end = key(...season.end)
  return start <= end ? today >= start && today <= end : today >= start || today <= end
}

/** Próximo inicio de la ventana de temporada a partir de `date`. */
export function nextSeasonStart(season: Season, date: Date) {
  const year = date.getUTCFullYear()
  const candidate = new Date(Date.UTC(year, season.start[0] - 1, season.start[1]))
  return candidate.getTime() >= date.getTime() ? candidate : new Date(Date.UTC(year + 1, season.start[0] - 1, season.start[1]))
}

const FOUR_MONTHS_DAYS = 120

function isoDay(date: Date) { return date.toISOString().slice(0, 10) }

/**
 * Clasifica un listing y recomienda qué hacer cuando expire. `renewNow` indica si,
 * estando expirado hoy, conviene renovarlo ya.
 */
export function classifyRenewal(listing: RenewalListingInput, previous: PreviousDecision | null, now = new Date()) {
  const ageDays = Math.floor((now.getTime() / 1000 - listing.createdAt) / 86_400)
  const winner = listing.sales > 0 || listing.favorites >= 3 || listing.views >= 50
  const season = detectSeason(listing.title, listing.tags)
  const stats = `${listing.views} vistas, ${listing.favorites} favoritos, ${listing.sales} ventas`

  if (season) {
    // Para un activo se mira la fecha en que vence; para un expirado, hoy.
    const when = listing.state === "active" && listing.endingAt ? new Date(listing.endingAt * 1000) : now
    if (isInSeason(season, when)) {
      return {
        category: "D" as RenewalCategory, recommendation: "renew" as Recommendation, season: season.name,
        renewOn: isoDay(when), renewNow: isInSeason(season, now),
        reason: `${season.name}: dentro de su temporada, renovar (${stats}).`,
      }
    }
    const next = nextSeasonStart(season, when)
    return {
      category: "D" as RenewalCategory, recommendation: "renew_in_season" as Recommendation, season: season.name,
      renewOn: isoDay(next), renewNow: false,
      reason: `${season.name}: dejar expirar y renovar desde el ${isoDay(next)}${winner ? " (es un ganador)" : ""} (${stats}).`,
    }
  }

  const plain = (category: RenewalCategory, recommendation: Recommendation, reason: string) => ({
    category, recommendation, season: null as string | null, reason,
    renewOn: recommendation === "do_not_renew" ? null : isoDay(listing.state === "active" && listing.endingAt ? new Date(listing.endingAt * 1000) : now),
    renewNow: recommendation !== "do_not_renew",
  })

  if (winner) return plain("A", "renew", `Ganador (${stats}): renovar, mantener en anuncios y crear variaciones.`)

  if (listing.favorites === 0 && listing.views < 10 && ageDays >= FOUR_MONTHS_DAYS) {
    return plain("C", "do_not_renew", `Sin señales en ${Math.round(ageDays / 30)} meses (${stats}): no renovar; reutilizar el diseño en bundles.`)
  }
  if (previous?.category === "B") {
    const improved = listing.sales > previous.sales || listing.favorites > previous.favorites || listing.views - previous.views >= 10
    if (!improved) {
      return plain("C", "do_not_renew", `Ya tuvo su ciclo extra como B (desde ${previous.decidedAt.slice(0, 10)}) sin mejorar (${stats}): no renovar.`)
    }
  }
  const signal = (listing.views >= 15 && listing.views < 50) || (listing.favorites >= 1 && listing.favorites <= 2)
  if (signal || ageDays >= FOUR_MONTHS_DAYS) {
    return plain("B", "optimize_and_renew", signal
      ? `Señales (${stats}): optimizar SEO con términos reales y renovar un ciclo más.`
      : `Señal débil (${stats}): optimizar SEO y renovar un ciclo más.`)
  }
  return plain("NEW", "renew", `Listing nuevo (${ageDays} días, ${stats}): aún sin datos suficientes, renovar.`)
}

type EtsyShopListing = {
  listing_id: number; title?: string; tags?: string[]; views?: number; num_favorers?: number
  created_timestamp?: number; original_creation_timestamp?: number; ending_timestamp?: number
  state?: string; url?: string
}

async function fetchListings(token: EtsyTokenPayload, shopId: number, state: "active" | "expired", fetchPage = etsyFetch) {
  const listings: EtsyShopListing[] = []
  for (let page = 0; page < 20; page++) {
    const response = await fetchPage(`/application/shops/${shopId}/listings?state=${state}&limit=100&offset=${page * 100}`, token)
    if (!response.ok) throw new Error(`Etsy respondió ${response.status} al leer los listings (${state}).`)
    const body = await response.json() as { count?: number; results?: EtsyShopListing[] }
    const results = Array.isArray(body.results) ? body.results : []
    listings.push(...results.map((item) => ({ ...item, state })))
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

function toInput(listing: EtsyShopListing, sales: Map<number, number>, now: Date): RenewalListingInput {
  return {
    listingId: listing.listing_id,
    title: listing.title ?? "",
    tags: Array.isArray(listing.tags) ? listing.tags : [],
    views: Number(listing.views ?? 0),
    favorites: Number(listing.num_favorers ?? 0),
    sales: sales.get(listing.listing_id) ?? 0,
    createdAt: Number(listing.original_creation_timestamp ?? listing.created_timestamp ?? now.getTime() / 1000),
    endingAt: listing.ending_timestamp ? Number(listing.ending_timestamp) : null,
    state: listing.state ?? "active",
  }
}

/**
 * Vencen pronto (activos que expiran en `days` días) y expirados, clasificados.
 * Los expirados llevan renewNow: true cuando toca renovarlos hoy.
 */
export async function getRenewalReview(
  { database, token, shopId, days = 31, now = new Date(), fetchPage = etsyFetch }:
  { database: Database.Database; token: EtsyTokenPayload; shopId: number; days?: number; now?: Date; fetchPage?: typeof etsyFetch }
) {
  const [active, expired] = [await fetchListings(token, shopId, "active", fetchPage), await fetchListings(token, shopId, "expired", fetchPage)]
  const sales = lifetimeSales(database)
  const decisions = previousDecisions(database)
  const horizon = now.getTime() / 1000 + days * 86_400
  const build = (listing: EtsyShopListing) => {
    const input = toInput(listing, sales, now)
    return { ...input, ...classifyRenewal(input, decisions.get(input.listingId) ?? null, now),
      url: listing.url ?? `https://www.etsy.com/listing/${input.listingId}` }
  }
  const expiringSoon = active
    .filter((listing) => listing.ending_timestamp && Number(listing.ending_timestamp) <= horizon)
    .map(build)
    .sort((a, b) => (a.endingAt ?? Infinity) - (b.endingAt ?? Infinity))
  const expiredItems = expired.map(build)
    .sort((a, b) => Number(b.renewNow) - Number(a.renewNow) || a.category.localeCompare(b.category) || b.views - a.views)
  const count = (items: Array<{ category: RenewalCategory }>) => {
    const summary = { A: 0, B: 0, C: 0, D: 0, NEW: 0 } as Record<RenewalCategory, number>
    for (const item of items) summary[item.category] += 1
    return summary
  }
  return {
    generatedAt: now.toISOString(), days, totalActive: active.length, totalExpired: expired.length,
    salesSource: "Pedidos sincronizados en el Dashboard",
    expiringSoon: { summary: count(expiringSoon), items: expiringSoon },
    expired: { summary: count(expiredItems), renewNowCount: expiredItems.filter((item) => item.renewNow).length, items: expiredItems },
  }
}

export type RenewalRequestItem = { listingId: number; category: string; views: number; favorites: number; sales: number }

/**
 * Renueva en bloque listings EXPIRADOS (aprobados por el propietario) por la API oficial de
 * Etsy. Solo toca los que Etsy confirma como expirados; cada renovación genera la tarifa de Etsy.
 */
export async function renewExpiredListings(
  { database, token, shopId, items, now = new Date(), fetchPage = etsyFetch }:
  { database: Database.Database; token: EtsyTokenPayload; shopId: number; items: RenewalRequestItem[]; now?: Date; fetchPage?: typeof etsyFetch }
) {
  const wanted = items.filter((item) => Number.isSafeInteger(item.listingId) && item.listingId > 0).slice(0, 200)
  if (!wanted.length) throw new Error("No hay listings válidos para renovar.")
  const expiredIds = new Set((await fetchListings(token, shopId, "expired", fetchPage)).map((listing) => listing.listing_id))
  const renewed: number[] = []
  const skipped: Array<{ listingId: number; reason: string }> = []
  const record = database.prepare(`INSERT INTO listing_renewal_decisions (listing_id, category, action, views, favorites, sales, decided_at)
    VALUES (?, ?, 'renew', ?, ?, ?, ?)`)
  for (const item of wanted) {
    if (!expiredIds.has(item.listingId)) { skipped.push({ listingId: item.listingId, reason: "No está expirado en Etsy." }); continue }
    const response = await fetchPage(`/application/shops/${shopId}/listings/${item.listingId}`, token, {
      method: "PATCH",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ state: "active" }),
    })
    if (!response.ok) {
      skipped.push({ listingId: item.listingId, reason: `Etsy respondió ${response.status}.` })
      continue
    }
    record.run(item.listingId, String(item.category).slice(0, 8), item.views || 0, item.favorites || 0, item.sales || 0, now.toISOString())
    renewed.push(item.listingId)
  }
  return { renewed, skipped }
}
