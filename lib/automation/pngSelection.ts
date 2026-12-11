// Colores de camiseta para PNG Designs, elegidos ANTES de producir.
//
// Autobuildy (en Automaty) sube el catálogo de su biblioteca de mockups PNG
// (grupos Flat / Model / Pines, colores, miniatura y color medio de cada camiseta).
// Autolisty propone una selección por contraste con el diseño, el propietario la
// corrige en la tarjeta de aprobación y Automaty produce con esa selección en vez
// de elegir colores al azar.
//
// Reglas (iguales que en Autobuildy, png-designs.js):
// - Listing: principal, flat-1, model-1, grid (9 colores), lifestyle, flat-2, model-2.
//   Cada rol usa un grupo distinto y ningún color se repite en todo el listing
//   (los 9 del grid incluidos). El grupo del grid no puede ser el de flat-1/flat-2.
// - Pines: pin-1..3, grupos y colores distintos entre ellos (independientes del listing).

import type { AutomationRepository } from "./repository"
import { shirtColorFromName } from "./shirtColors"

export const PNG_LISTING_ROLES = ["principal", "flat-1", "model-1", "grid", "lifestyle", "flat-2", "model-2"] as const
export const PNG_PIN_ROLES = ["pin-1", "pin-2", "pin-3"] as const
export const PNG_ALL_ROLES = [...PNG_LISTING_ROLES, ...PNG_PIN_ROLES] as const
export type PngRoleId = (typeof PNG_ALL_ROLES)[number]
export const GRID_COLOR_COUNT = 9

export const PNG_ROLE_LABELS: Record<PngRoleId, string> = {
  principal: "Principal (1)",
  "flat-1": "Flat 1 (3)",
  "model-1": "Modelo 1 (4)",
  grid: "Grid de colores (6)",
  lifestyle: "Lifestyle (7)",
  "flat-2": "Flat 2 (9)",
  "model-2": "Modelo 2 (10)",
  "pin-1": "Pin 1",
  "pin-2": "Pin 2",
  "pin-3": "Pin 3",
}

export type PngCatalogItem = {
  color: string
  /** sha256 de la miniatura JPG (clave en R2: png-catalog/<sha>.jpg). */
  sha: string
  /** Color de la camiseta: por su nombre si se reconoce; si no, el medido en la miniatura. */
  rgb: [number, number, number]
  /** false = color medido en la foto (aproximado). */
  named?: boolean
}

export type PngCatalogGroup = {
  id: string
  name: string
  category: string
  items: PngCatalogItem[]
}

export type PngCatalog = {
  version: 1
  hash: string
  syncedAt: string
  groups: PngCatalogGroup[]
  roles: Record<PngRoleId, string[]>
}

export type PngRolePick = { groupId: string; color: string }
export type PngGridPick = { groupId: string; colors: string[] }
export type PngSelection = {
  roles: Record<Exclude<PngRoleId, "grid">, PngRolePick> & { grid: PngGridPick }
}

/** Colores del diseño: [r, g, b, peso] (peso por alfa, suma 1). */
export type DesignPalette = Array<[number, number, number, number]>

export type StoredPngSelection = {
  selection: PngSelection
  palette: DesignPalette
  catalogHash: string
  edited: boolean
  updatedAt: string
  /** Versión del cálculo de colores con que se hizo la propuesta. */
  colorModel?: number
}

/** 2 = colores por nombre (antes: medidos en la miniatura, poco fiables). */
const COLOR_MODEL = 2

const CATALOG_KEY = "png_mockup_catalog"
const THUMBS_KEY = "png_mockup_catalog_thumbs"
const selectionKey = (jobId: string) => `png_selection:${jobId}`

export class PngSelectionError extends Error {}

// ---------------------------------------------------------------------------
// Contraste
// ---------------------------------------------------------------------------

function channel(value: number) {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function relativeLuminance([r, g, b]: readonly number[]) {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

export function contrastRatio(a: readonly number[], b: readonly number[]) {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/**
 * Parte del diseño (0–1) que «desaparece» sobre esa camiseta: colores con poco
 * contraste de luminancia Y parecidos en tono.
 */
export function hiddenShare(palette: DesignPalette, shirt: readonly number[]) {
  let hidden = 0
  for (const [r, g, b, weight] of palette) {
    const distance = Math.hypot(r - shirt[0], g - shirt[1], b - shirt[2])
    if (contrastRatio([r, g, b], shirt) < 2 && distance < 150) hidden += weight
  }
  return Math.min(1, hidden)
}

export const LOW_CONTRAST_SHARE = 0.3

/** Paleta del diseño (PNG con transparencia): 4 niveles por canal, ponderado por alfa. */
export async function designPalette(bytes: Uint8Array): Promise<DesignPalette> {
  const sharp = (await import("sharp")).default
  const { data, info } = await sharp(bytes)
    .resize({ width: 256, height: 256, fit: "inside" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const bins = new Map<number, { r: number; g: number; b: number; w: number }>()
  let total = 0
  for (let index = 0; index < data.length; index += info.channels) {
    const alpha = data[index + 3] / 255
    if (alpha < 0.2) continue
    const r = data[index]
    const g = data[index + 1]
    const b = data[index + 2]
    const key = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6)
    const bin = bins.get(key) || { r: 0, g: 0, b: 0, w: 0 }
    bin.r += r * alpha
    bin.g += g * alpha
    bin.b += b * alpha
    bin.w += alpha
    bins.set(key, bin)
    total += alpha
  }
  if (!total) return []
  return [...bins.values()]
    .map((bin) => [Math.round(bin.r / bin.w), Math.round(bin.g / bin.w), Math.round(bin.b / bin.w), bin.w / total] as [number, number, number, number])
    .filter((entry) => entry[3] >= 0.004)
    .sort((a, b) => b[3] - a[3])
}

// ---------------------------------------------------------------------------
// Propuesta y validación
// ---------------------------------------------------------------------------

function shuffle<T>(items: readonly T[], random: () => number) {
  const next = [...items]
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    ;[next[index], next[swap]] = [next[swap], next[index]]
  }
  return next
}

const lower = (value: string) => value.toLowerCase()

function groupsForRole(catalog: PngCatalog, role: PngRoleId) {
  const ids = new Set(catalog.roles[role] || [])
  return catalog.groups.filter((group) => ids.has(group.id))
}

/**
 * Propuesta por contraste: para cada rol, un grupo libre al azar y, dentro de él,
 * uno de los 3 colores con menos diseño oculto (variedad sin perder legibilidad).
 */
export function proposePngSelection(catalog: PngCatalog, palette: DesignPalette, random: () => number = Math.random): PngSelection {
  const score = (item: PngCatalogItem) => hiddenShare(palette, item.rgb)
  const ranked = (items: PngCatalogItem[]) =>
    shuffle(items, random).sort((a, b) => score(a) - score(b))

  function pick(role: PngRoleId, usedGroups: Set<string>, usedColors: Set<string>): PngRolePick {
    for (const group of shuffle(groupsForRole(catalog, role), random)) {
      if (usedGroups.has(group.id)) continue
      const candidates = ranked(group.items.filter((item) => !usedColors.has(lower(item.color))))
      if (!candidates.length) continue
      const good = candidates.filter((item) => score(item) < LOW_CONTRAST_SHARE)
      const pool = (good.length ? good : candidates).slice(0, 3)
      const item = pool[Math.floor(random() * pool.length)]
      usedGroups.add(group.id)
      usedColors.add(lower(item.color))
      return { groupId: group.id, color: item.color }
    }
    throw new PngSelectionError(`No hay grupos o colores libres para ${PNG_ROLE_LABELS[role]}.`)
  }

  const usedGroups = new Set<string>()
  const usedColors = new Set<string>()
  const listing: Partial<PngSelection["roles"]> = {}
  // Igual que Autobuildy: primero lifestyle (pocos colores), luego el resto.
  for (const role of ["lifestyle", "principal", "flat-1", "flat-2", "model-1", "model-2"] as const) {
    listing[role] = pick(role, usedGroups, usedColors)
  }
  const flatGroups = new Set([listing["flat-1"]!.groupId, listing["flat-2"]!.groupId])
  const gridGroup = shuffle(groupsForRole(catalog, "grid"), random)
    .filter((group) => !flatGroups.has(group.id) && !usedGroups.has(group.id))
    .find((group) => group.items.filter((item) => !usedColors.has(lower(item.color))).length >= GRID_COLOR_COUNT)
  if (!gridGroup) throw new PngSelectionError("Ningún grupo de grid tiene 9 colores libres.")
  const gridColors = ranked(gridGroup.items.filter((item) => !usedColors.has(lower(item.color))))
    .slice(0, GRID_COLOR_COUNT)
    .map((item) => item.color)
  listing.grid = { groupId: gridGroup.id, colors: gridColors }

  const pinGroups = new Set<string>()
  const pinColors = new Set<string>()
  for (const role of PNG_PIN_ROLES) listing[role] = pick(role, pinGroups, pinColors)

  return { roles: listing as PngSelection["roles"] }
}

function findItem(catalog: PngCatalog, role: PngRoleId, groupId: string, color: string) {
  const group = groupsForRole(catalog, role).find((entry) => entry.id === groupId)
  if (!group) return null
  return group.items.find((item) => lower(item.color) === lower(color)) || null
}

/** Lista de problemas (vacía = válida). */
export function validatePngSelection(catalog: PngCatalog, selection: PngSelection): string[] {
  const problems: string[] = []
  const roles = selection?.roles
  if (!roles || typeof roles !== "object") return ["Selección vacía."]

  const listingGroups = new Map<string, string>()
  const listingColors = new Map<string, string>()
  const claim = (map: Map<string, string>, key: string, role: PngRoleId, what: string) => {
    const owner = map.get(lower(key))
    if (owner && owner !== role) problems.push(`${PNG_ROLE_LABELS[role]}: ${what} «${key}» ya se usa en ${PNG_ROLE_LABELS[owner as PngRoleId]}.`)
    else map.set(lower(key), role)
  }

  for (const role of PNG_LISTING_ROLES) {
    if (role === "grid") {
      const grid = roles.grid
      if (!grid || !Array.isArray(grid.colors)) { problems.push("Falta el grid."); continue }
      if (grid.colors.length !== GRID_COLOR_COUNT) problems.push(`El grid necesita exactamente ${GRID_COLOR_COUNT} colores.`)
      if (new Set(grid.colors.map(lower)).size !== grid.colors.length) problems.push("El grid repite colores.")
      for (const color of grid.colors) {
        if (!findItem(catalog, "grid", grid.groupId, color)) problems.push(`Grid: el color «${color}» no existe en ${grid.groupId}.`)
        else claim(listingColors, color, "grid", "el color")
      }
      claim(listingGroups, grid.groupId, "grid", "el grupo")
      continue
    }
    const value = roles[role]
    if (!value || !findItem(catalog, role, value.groupId, value.color)) {
      problems.push(`${PNG_ROLE_LABELS[role]}: grupo o color no válido.`)
      continue
    }
    claim(listingGroups, value.groupId, role, "el grupo")
    claim(listingColors, value.color, role, "el color")
  }
  const grid = roles.grid
  if (grid && [roles["flat-1"]?.groupId, roles["flat-2"]?.groupId].includes(grid.groupId)) {
    problems.push("El grid no puede usar el mismo grupo que Flat 1 o Flat 2.")
  }

  const pinGroups = new Map<string, string>()
  const pinColors = new Map<string, string>()
  for (const role of PNG_PIN_ROLES) {
    const value = roles[role]
    if (!value || !findItem(catalog, role, value.groupId, value.color)) {
      problems.push(`${PNG_ROLE_LABELS[role]}: grupo o color no válido.`)
      continue
    }
    claim(pinGroups, value.groupId, role, "el grupo")
    claim(pinColors, value.color, role, "el color")
  }
  return [...new Set(problems)]
}

/** Normaliza lo que llega del navegador al formato guardado. */
export function parsePngSelection(input: unknown): PngSelection {
  const roles = (input as { roles?: Record<string, unknown> } | null)?.roles
  if (!roles || typeof roles !== "object") throw new PngSelectionError("Selección vacía.")
  const output: Record<string, unknown> = {}
  for (const role of PNG_ALL_ROLES) {
    const value = roles[role] as Record<string, unknown> | undefined
    if (!value || typeof value !== "object") throw new PngSelectionError(`Falta ${PNG_ROLE_LABELS[role]}.`)
    const groupId = String(value.groupId || "").slice(0, 200)
    if (role === "grid") {
      const colors = Array.isArray(value.colors) ? value.colors.map((color) => String(color).slice(0, 100)) : []
      output[role] = { groupId, colors }
    } else {
      output[role] = { groupId, color: String(value.color || "").slice(0, 100) }
    }
  }
  return { roles: output as PngSelection["roles"] }
}

// ---------------------------------------------------------------------------
// Catálogo (lo sube el agente de Automaty)
// ---------------------------------------------------------------------------

const SHA = /^[a-f0-9]{64}$/

export function parsePngCatalog(input: unknown): Omit<PngCatalog, "syncedAt"> {
  const body = input as { hash?: unknown; groups?: unknown; roles?: unknown } | null
  const hash = String(body?.hash || "")
  if (!SHA.test(hash)) throw new PngSelectionError("Catálogo sin hash válido.")
  if (!Array.isArray(body?.groups) || body!.groups.length > 500) throw new PngSelectionError("Catálogo sin grupos.")
  const groups: PngCatalogGroup[] = body!.groups.map((raw) => {
    const group = raw as Record<string, unknown>
    const items = Array.isArray(group.items) ? group.items : []
    if (items.length > 300) throw new PngSelectionError("Grupo con demasiados colores.")
    return {
      id: String(group.id || "").slice(0, 200),
      name: String(group.name || "").slice(0, 200),
      category: String(group.category || "").slice(0, 40),
      items: items.map((rawItem) => {
        const item = rawItem as Record<string, unknown>
        const rgb = Array.isArray(item.rgb) ? item.rgb.slice(0, 3).map((value) => Math.max(0, Math.min(255, Math.round(Number(value) || 0)))) : [128, 128, 128]
        const sha = String(item.sha || "")
        if (!SHA.test(sha)) throw new PngSelectionError("Miniatura sin sha válido.")
        return { color: String(item.color || "").slice(0, 100), sha, rgb: rgb as [number, number, number] }
      }),
    }
  })
  const rawRoles = (body?.roles || {}) as Record<string, unknown>
  const groupIds = new Set(groups.map((group) => group.id))
  const roles = Object.fromEntries(PNG_ALL_ROLES.map((role) => [
    role,
    (Array.isArray(rawRoles[role]) ? rawRoles[role] as unknown[] : []).map(String).filter((id) => groupIds.has(id)),
  ])) as Record<PngRoleId, string[]>
  return { version: 1, hash, groups, roles }
}

export function getPngCatalog(repository: AutomationRepository): PngCatalog | null {
  const raw = repository.getSettingValue(CATALOG_KEY)
  if (!raw) return null
  try {
    return withNamedColors(JSON.parse(raw) as PngCatalog)
  } catch {
    return null
  }
}

/** La miniatura lleva diseño y fondo: el nombre del color es más fiel que la medida. */
export function withNamedColors(catalog: PngCatalog): PngCatalog {
  return {
    ...catalog,
    groups: catalog.groups.map((group) => ({
      ...group,
      items: group.items.map((item) => {
        const named = shirtColorFromName(item.color)
        return named ? { ...item, rgb: named, named: true } : { ...item, named: false }
      }),
    })),
  }
}

export function storedThumbShas(repository: AutomationRepository) {
  try {
    return new Set(JSON.parse(repository.getSettingValue(THUMBS_KEY) || "[]") as string[])
  } catch {
    return new Set<string>()
  }
}

export function rememberThumbShas(repository: AutomationRepository, shas: string[]) {
  const stored = storedThumbShas(repository)
  for (const sha of shas) stored.add(sha)
  repository.setSettingValue(THUMBS_KEY, JSON.stringify([...stored]))
}

/** Guarda el catálogo y devuelve los sha de miniaturas que aún faltan en R2. */
export function savePngCatalog(repository: AutomationRepository, input: unknown) {
  const catalog = { ...parsePngCatalog(input), syncedAt: new Date().toISOString() }
  repository.setSettingValue(CATALOG_KEY, JSON.stringify(catalog))
  const stored = storedThumbShas(repository)
  const missing = [...new Set(catalog.groups.flatMap((group) => group.items.map((item) => item.sha)))]
    .filter((sha) => !stored.has(sha))
  return { catalog, missing }
}

// ---------------------------------------------------------------------------
// Selección por listing
// ---------------------------------------------------------------------------

export function getStoredPngSelection(repository: AutomationRepository, jobId: string): StoredPngSelection | null {
  const raw = repository.getSettingValue(selectionKey(jobId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as StoredPngSelection
  } catch {
    return null
  }
}

export function storePngSelection(repository: AutomationRepository, jobId: string, value: StoredPngSelection) {
  repository.setSettingValue(selectionKey(jobId), JSON.stringify(value))
}

export function clearPngSelection(repository: AutomationRepository, jobId: string) {
  repository.setSettingValue(selectionKey(jobId), null)
}

/**
 * Devuelve la selección guardada si sigue siendo válida con el catálogo actual;
 * si no hay (o el catálogo cambió y ya no vale), crea y guarda una propuesta.
 * null cuando todavía no hay catálogo (Automaty elegirá al azar, como antes).
 */
export async function ensurePngSelection(
  repository: AutomationRepository,
  jobId: string,
  loadDesign: () => Promise<Uint8Array | null>
): Promise<StoredPngSelection | null> {
  const catalog = getPngCatalog(repository)
  if (!catalog) return null
  const stored = getStoredPngSelection(repository, jobId)
  // Propuestas hechas con el cálculo de colores anterior y no tocadas: se rehacen.
  const outdated = stored && !stored.edited && stored.colorModel !== COLOR_MODEL
  if (stored && !outdated && (stored.catalogHash === catalog.hash || validatePngSelection(catalog, stored.selection).length === 0)) {
    if (stored.catalogHash !== catalog.hash) {
      const refreshed = { ...stored, catalogHash: catalog.hash }
      storePngSelection(repository, jobId, refreshed)
      return refreshed
    }
    return stored
  }
  let palette = stored?.palette || null
  if (!palette) {
    const bytes = await loadDesign().catch(() => null)
    palette = bytes ? await designPalette(bytes).catch(() => []) : []
  }
  const value: StoredPngSelection = {
    selection: proposePngSelection(catalog, palette),
    palette,
    catalogHash: catalog.hash,
    edited: false,
    updatedAt: new Date().toISOString(),
    colorModel: COLOR_MODEL,
  }
  storePngSelection(repository, jobId, value)
  return value
}

/** Formato que recibe Autobuildy en la petición de producción. */
export function selectionForAgent(stored: StoredPngSelection | null) {
  return stored ? stored.selection : null
}
