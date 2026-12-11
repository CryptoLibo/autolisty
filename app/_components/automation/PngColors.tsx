"use client"

import { useEffect, useMemo, useState } from "react"
import { AlertTriangle, Check, Loader2, RefreshCw, Shirt } from "lucide-react"

// Colores de camiseta de un PNG antes de producir (ver lib/automation/pngSelection.ts).

const LISTING_ROLES = ["principal", "flat-1", "model-1", "grid", "lifestyle", "flat-2", "model-2"] as const
const PIN_ROLES = ["pin-1", "pin-2", "pin-3"] as const
type RoleId = (typeof LISTING_ROLES)[number] | (typeof PIN_ROLES)[number]
const LABELS: Record<RoleId, string> = {
  principal: "Principal (1)",
  "flat-1": "Flat 1 (3)",
  "model-1": "Modelo 1 (4)",
  grid: "Grid (6)",
  lifestyle: "Lifestyle (7)",
  "flat-2": "Flat 2 (9)",
  "model-2": "Modelo 2 (10)",
  "pin-1": "Pin 1",
  "pin-2": "Pin 2",
  "pin-3": "Pin 3",
}
const LOW = 0.3
const GRID = 9

type Item = { color: string; sha: string; rgb: [number, number, number]; named?: boolean }
type Group = { id: string; name: string; category: string; items: Item[] }
type Catalog = { hash: string; syncedAt: string; groups: Group[]; roles: Record<RoleId, string[]> }
type Pick = { groupId: string; color: string }
type Selection = { roles: Record<Exclude<RoleId, "grid">, Pick> & { grid: { groupId: string; colors: string[] } } }
type Payload = { catalog: Catalog | null; selection?: Selection; hidden?: Record<string, number>; editable?: boolean; edited?: boolean }

const lower = (value: string) => value.toLowerCase()
const isPin = (role: RoleId) => role.startsWith("pin-")

function Tile({ item, designUrl, hidden, size = "md", selected, disabled, onClick }: {
  item: Item
  designUrl: string
  hidden: number
  size?: "sm" | "md"
  selected?: boolean
  disabled?: boolean
  onClick?: () => void
}) {
  const low = hidden >= LOW
  const box = size === "sm" ? "h-12 w-12" : "h-[72px] w-[72px]"
  const content = (
    <span className={`relative block ${box} overflow-hidden rounded-lg border ${selected ? "border-[#eeba2b] ring-2 ring-[#eeba2b]/60" : "border-white/10"} ${disabled ? "opacity-30" : ""}`} style={{ background: `rgb(${item.rgb.join(",")})` }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={designUrl} alt="" className="absolute inset-[14%] h-[72%] w-[72%] object-contain" loading="lazy" />
      {size === "md" ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={`/api/automation/png-catalog/thumb/${item.sha}`} alt="" className="absolute bottom-0.5 right-0.5 h-5 w-5 rounded-sm border border-black/30 object-cover" loading="lazy" />
      ) : null}
      {low ? <AlertTriangle size={12} className="absolute left-0.5 top-0.5 text-amber-400 drop-shadow" aria-label="Bajo contraste" /> : null}
    </span>
  )
  if (!onClick) return content
  return (
    <button type="button" disabled={disabled} onClick={onClick} title={`${item.color}${item.named === false ? " · color aproximado (nombre no reconocido)" : ""}${low ? " · bajo contraste" : ""}`} className="flex flex-col items-center gap-1 text-[10px] text-neutral-300 disabled:cursor-not-allowed">
      {content}
      <span className="max-w-[72px] truncate">{item.color}</span>
    </button>
  )
}

export function PngColors({ jobId, designUrl }: { jobId: string; designUrl: string }) {
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<RoleId | null>(null)
  const [gridDraft, setGridDraft] = useState<{ groupId: string; colors: string[] } | null>(null)

  useEffect(() => {
    let alive = true
    fetch(`/api/automation/jobs/${jobId}/png-selection`, { cache: "no-store" })
      .then(async (response) => ({ ok: response.ok, body: await response.json().catch(() => null) }))
      .then(({ ok, body }) => {
        if (!alive) return
        if (!ok) setError(body?.error || "No se pudo cargar la selección de colores.")
        else setData(body)
      })
      .catch(() => { if (alive) setError("No se pudo cargar la selección de colores.") })
    return () => { alive = false }
  }, [jobId])

  const groupsById = useMemo(() => new Map((data?.catalog?.groups || []).map((group) => [group.id, group])), [data])
  const hiddenOf = (groupId: string, color: string) => data?.hidden?.[`${groupId}::${color}`] ?? 0
  const itemOf = (groupId: string, color: string) =>
    groupsById.get(groupId)?.items.find((item) => lower(item.color) === lower(color)) || null

  async function save(next: Selection | null, propose = false) {
    setBusy(true)
    setError(null)
    const response = await fetch(`/api/automation/jobs/${jobId}/png-selection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(propose ? { propose: true } : { selection: next }),
    })
    const body = await response.json().catch(() => null)
    setBusy(false)
    if (!response.ok) {
      setError(body?.error || "No se pudo guardar.")
      return false
    }
    setData((current) => current ? { ...current, selection: body.selection, edited: !propose } : current)
    return true
  }

  if (error && !data) return <p className="text-xs text-red-300">{error}</p>
  if (!data) {
    return <div className="flex items-center gap-2 text-xs text-neutral-400"><Loader2 size={13} className="animate-spin" /> Colores de camiseta…</div>
  }
  if (!data.catalog || !data.selection) {
    return <p className="text-xs text-neutral-400">Colores de camiseta: Automaty aún no ha subido el catálogo de mockups; se elegirán al azar.</p>
  }

  const selection = data.selection
  const catalog = data.catalog
  const editable = data.editable !== false

  // Colores y grupos ocupados por OTROS roles del mismo ámbito (listing o pines).
  function taken(role: RoleId) {
    const scope = isPin(role) ? PIN_ROLES : LISTING_ROLES
    const colors = new Set<string>()
    const groups = new Set<string>()
    for (const other of scope) {
      if (other === role) continue
      if (other === "grid") {
        groups.add(selection.roles.grid.groupId)
        selection.roles.grid.colors.forEach((color) => colors.add(lower(color)))
      } else {
        const pick = selection.roles[other]
        groups.add(pick.groupId)
        colors.add(lower(pick.color))
      }
    }
    if (role === "grid") {
      groups.add(selection.roles["flat-1"].groupId)
      groups.add(selection.roles["flat-2"].groupId)
    }
    return { colors, groups }
  }

  function bestColors(role: RoleId, groupId: string, count: number) {
    const { colors } = taken(role)
    return (groupsById.get(groupId)?.items || [])
      .filter((item) => !colors.has(lower(item.color)))
      .sort((a, b) => hiddenOf(groupId, a.color) - hiddenOf(groupId, b.color))
      .slice(0, count)
      .map((item) => item.color)
  }

  async function choose(role: Exclude<RoleId, "grid">, groupId: string, color: string) {
    const next: Selection = { roles: { ...selection.roles, [role]: { groupId, color } } }
    if (await save(next)) setOpen(null)
  }

  async function saveGrid() {
    if (!gridDraft || gridDraft.colors.length !== GRID) return
    const next: Selection = { roles: { ...selection.roles, grid: gridDraft } }
    if (await save(next)) {
      setOpen(null)
      setGridDraft(null)
    }
  }

  const lowCount = [...LISTING_ROLES, ...PIN_ROLES].filter((role) =>
    role === "grid"
      ? selection.roles.grid.colors.some((color) => hiddenOf(selection.roles.grid.groupId, color) >= LOW)
      : hiddenOf(selection.roles[role].groupId, selection.roles[role].color) >= LOW
  ).length

  function editor(role: RoleId) {
    const { colors, groups } = taken(role)
    const currentGroupId = role === "grid" ? (gridDraft?.groupId || selection.roles.grid.groupId) : selection.roles[role].groupId
    const [viewGroupId, setViewGroupId] = [currentGroupId, (groupId: string) => {
      if (role === "grid") setGridDraft({ groupId, colors: bestColors("grid", groupId, GRID) })
      else {
        const best = bestColors(role, groupId, 1)[0]
        if (best) void choose(role, groupId, best)
      }
    }]
    const group = groupsById.get(viewGroupId)
    const eligible = (catalog.roles[role] || []).map((id) => groupsById.get(id)).filter(Boolean) as Group[]
    const draftColors = new Set((gridDraft?.colors || []).map(lower))
    return (
      <div className="mt-2 flex flex-col gap-2 rounded-lg border border-white/10 bg-black/30 p-2">
        <select
          value={viewGroupId}
          disabled={busy}
          onChange={(event) => setViewGroupId(event.target.value)}
          className="h-9 rounded-md border border-white/15 bg-[#141416] px-2 text-sm text-neutral-100"
        >
          {eligible.map((entry) => (
            <option key={entry.id} value={entry.id} disabled={entry.id !== viewGroupId && groups.has(entry.id)}>
              {entry.category} · {entry.name}{entry.id !== viewGroupId && groups.has(entry.id) ? " (en uso)" : ""}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-2">
          {(group?.items || []).map((item) => {
            const used = colors.has(lower(item.color))
            if (role === "grid") {
              const on = draftColors.has(lower(item.color))
              return (
                <Tile key={item.color} item={item} designUrl={designUrl} hidden={hiddenOf(viewGroupId, item.color)} selected={on} disabled={busy || used}
                  onClick={() => setGridDraft((draft) => {
                    const base = draft || { groupId: viewGroupId, colors: [] }
                    const has = base.colors.some((color) => lower(color) === lower(item.color))
                    if (has) return { ...base, colors: base.colors.filter((color) => lower(color) !== lower(item.color)) }
                    if (base.colors.length >= GRID) return base
                    return { ...base, colors: [...base.colors, item.color] }
                  })} />
              )
            }
            const current = selection.roles[role]
            const isCurrent = current.groupId === viewGroupId && lower(current.color) === lower(item.color)
            return (
              <Tile key={item.color} item={item} designUrl={designUrl} hidden={hiddenOf(viewGroupId, item.color)} selected={isCurrent} disabled={busy || used}
                onClick={() => { if (!isCurrent) void choose(role, viewGroupId, item.color) }} />
            )
          })}
        </div>
        {role === "grid" ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-neutral-400">{gridDraft?.colors.length ?? 0} de {GRID} colores</span>
            <button type="button" disabled={busy || gridDraft?.colors.length !== GRID} onClick={() => void saveGrid()}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-[#eeba2b] px-3 text-xs font-semibold text-neutral-950 disabled:opacity-40">
              <Check size={13} /> Guardar grid
            </button>
          </div>
        ) : null}
        <p className="text-[10px] text-neutral-500">Atenuados: ya usados en otro rol. <AlertTriangle size={10} className="inline text-amber-400" /> parte del diseño se pierde sobre ese color.</p>
      </div>
    )
  }

  function row(role: RoleId) {
    const isOpen = open === role
    const toggle = () => {
      if (!editable) return
      setOpen(isOpen ? null : role)
      setGridDraft(role === "grid" && !isOpen ? { ...selection.roles.grid } : null)
    }
    if (role === "grid") {
      const grid = selection.roles.grid
      return (
        <div key={role}>
          <button type="button" onClick={toggle} className="flex w-full items-center gap-2 text-left">
            <span className="w-24 shrink-0 text-xs text-neutral-300">{LABELS[role]}</span>
            <span className="grid grid-cols-9 gap-0.5">
              {grid.colors.map((color) => {
                const item = itemOf(grid.groupId, color)
                return item ? <span key={color} title={color} className={`h-5 w-5 rounded-sm border ${hiddenOf(grid.groupId, color) >= LOW ? "border-amber-400" : "border-white/15"}`} style={{ background: `rgb(${item.rgb.join(",")})` }} /> : null
              })}
            </span>
          </button>
          {isOpen ? editor(role) : null}
        </div>
      )
    }
    const pick = selection.roles[role]
    const item = itemOf(pick.groupId, pick.color)
    const hidden = hiddenOf(pick.groupId, pick.color)
    return (
      <div key={role}>
        <button type="button" onClick={toggle} className="flex w-full items-center gap-2 text-left">
          <span className="w-24 shrink-0 text-xs text-neutral-300">{LABELS[role]}</span>
          {item ? <Tile item={item} designUrl={designUrl} hidden={hidden} size="sm" /> : null}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs text-neutral-100">{pick.color}{item?.named === false ? <span className="text-neutral-500" title="Color aproximado: nombre no reconocido"> ≈</span> : null}</span>
            <span className="block truncate text-[10px] text-neutral-500">{groupsById.get(pick.groupId)?.name || pick.groupId}</span>
          </span>
          {hidden >= LOW ? <span className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-300">bajo contraste</span> : null}
        </button>
        {isOpen ? editor(role) : null}
      </div>
    )
  }

  return (
    <details className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
      <summary className="flex cursor-pointer items-center gap-2 text-sm text-neutral-100">
        <Shirt size={15} className="text-[#eeba2b]" />
        Colores de camiseta
        {lowCount > 0 ? <span className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-300">{lowCount} con bajo contraste</span> : null}
        {data.edited ? <span className="rounded bg-emerald-400/15 px-1.5 py-0.5 text-[10px] text-emerald-300">corregido</span> : null}
      </summary>
      <div className="mt-3 flex flex-col gap-2">
        {editable ? null : <p className="text-xs text-neutral-400">Ya en producción: solo lectura.</p>}
        <div className="text-[10px] uppercase tracking-wide text-neutral-500">Listing</div>
        {LISTING_ROLES.map(row)}
        <div className="mt-1 text-[10px] uppercase tracking-wide text-neutral-500">Pinterest</div>
        {PIN_ROLES.map(row)}
        {editable ? (
          <button type="button" disabled={busy} onClick={() => { setOpen(null); void save(null, true) }}
            className="mt-1 inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-white/15 text-xs text-neutral-200 disabled:opacity-40">
            {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Otra propuesta
          </button>
        ) : null}
        {error ? <p className="text-xs text-red-300">{error}</p> : null}
      </div>
    </details>
  )
}
