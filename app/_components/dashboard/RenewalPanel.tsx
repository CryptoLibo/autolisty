"use client"

import { useEffect, useMemo, useState } from "react"
import { CalendarClock, CircleAlert, RefreshCw, RotateCcw } from "lucide-react"
import { MetricTile, SectionHeading } from "./DashboardPrimitives"

type Category = "A" | "B" | "C" | "D" | "NEW"
type Item = {
  listingId: number; title: string; views: number; favorites: number; sales: number; endingAt: number | null
  category: Category; recommendation: string; reason: string; season: string | null; renewOn: string | null; renewNow: boolean; url: string
}
type Group = { summary: Record<Category, number>; items: Item[] }
type Review = { generatedAt: string; days: number; totalActive: number; totalExpired: number; salesSource: string
  expiringSoon: Group; expired: Group & { renewNowCount: number } }

const categoryLabel: Record<Category, string> = { A: "A · Ganador", B: "B · Señales", C: "C · Sin señales", D: "D · Temporada", NEW: "Nuevo" }
const categoryTone: Record<Category, string> = {
  A: "text-emerald-300 bg-emerald-400/10", B: "text-sky-300 bg-sky-400/10", C: "text-rose-300 bg-rose-400/10",
  D: "text-amber-200 bg-amber-400/10", NEW: "text-neutral-300 bg-neutral-700/45",
}
const recommendationLabel: Record<string, string> = {
  renew: "Renovar", optimize_and_renew: "Optimizar SEO y renovar", do_not_renew: "No renovar", renew_in_season: "Renovar en temporada",
}
const filters: Array<{ id: string; label: string }> = [
  { id: "now", label: "Renovar ahora" }, { id: "season", label: "Esperan temporada" },
  { id: "no", label: "No renovar" }, { id: "all", label: "Todos" },
]

function formatDay(seconds: number | null) {
  return seconds ? new Intl.DateTimeFormat("es-ES", { dateStyle: "medium" }).format(new Date(seconds * 1000)) : "--"
}
function formatIso(day: string | null) {
  return day ? new Intl.DateTimeFormat("es-ES", { dateStyle: "medium" }).format(new Date(`${day}T12:00:00Z`)) : "--"
}

function Badge({ category }: { category: Category }) {
  return <span className={`whitespace-nowrap rounded-full px-2 py-1 text-[11px] font-medium ${categoryTone[category]}`}>{categoryLabel[category]}</span>
}

function Listing({ item }: { item: Item }) {
  return <><a href={item.url} target="_blank" rel="noreferrer" className="line-clamp-2 hover:text-[#eeba2b]">{item.title}</a>
    <span className="mt-1 block text-[11px] text-neutral-500">{item.reason}</span></>
}

export function RenewalPanel() {
  const [data, setData] = useState<Review | null>(null)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [filter, setFilter] = useState("now")
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [renewing, setRenewing] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void fetch("/api/dashboard/renewals?days=31", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => { const body = await response.json(); if (!response.ok) throw new Error(body.error); return body as Review })
      .then((body) => {
        setData(body); setError("")
        setSelected(new Set(body.expired.items.filter((item) => item.renewNow).map((item) => item.listingId)))
      })
      .catch((caught) => { if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "No se pudo leer Etsy.") })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [reload])

  const expired = useMemo(() => (data?.expired.items ?? []).filter((item) =>
    filter === "all" ? true : filter === "now" ? item.renewNow
      : filter === "season" ? item.recommendation === "renew_in_season" : item.recommendation === "do_not_renew"), [data, filter])

  function toggle(id: number) {
    setSelected((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })
  }
  function toggleVisible() {
    const allOn = expired.every((item) => selected.has(item.listingId))
    setSelected((current) => {
      const next = new Set(current)
      for (const item of expired) { if (allOn) next.delete(item.listingId); else next.add(item.listingId) }
      return next
    })
  }

  async function renewSelected() {
    const items = (data?.expired.items ?? []).filter((item) => selected.has(item.listingId))
    if (!items.length) return
    if (!window.confirm(`Renovar ${items.length} listing(s) expirados en Etsy por la API oficial.\n\nEtsy cobra la tarifa de renovación (0,20 USD) por cada uno.`)) return
    setRenewing(true); setNotice("")
    try {
      const response = await fetch("/api/dashboard/renewals", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: items.map(({ listingId, category, views, favorites, sales }) => ({ listingId, category, views, favorites, sales })) }),
      })
      const body = await response.json() as { renewed?: number[]; skipped?: Array<{ listingId: number; reason: string }>; error?: string }
      if (!response.ok) throw new Error(body.error)
      setNotice(`Renovados: ${body.renewed?.length ?? 0}.${body.skipped?.length ? ` Sin renovar: ${body.skipped.length} (${body.skipped.slice(0, 3).map((item) => `${item.listingId}: ${item.reason}`).join("; ")}).` : ""}`)
      setLoading(true); setReload((value) => value + 1)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "No se pudo renovar.")
    } finally { setRenewing(false) }
  }

  const soon = data?.expiringSoon
  return <section className="space-y-8">
    <SectionHeading eyebrow="ETSY / RENOVACIÓN" title="Vencen este mes"
      description="Los listings cumplen sus 4 meses y expiran. Aquí ves cuáles vencen pronto y qué hacer cuando expiren, y renuevas en bloque los expirados que tocan (temporada incluida). Nada cambia en Etsy sin tu aprobación."
      action={<button type="button" onClick={() => { setLoading(true); setReload((value) => value + 1) }} disabled={loading}
        className="inline-flex items-center gap-2 rounded-md border border-white/15 px-3 py-2 text-xs font-medium text-neutral-200 hover:border-[#eeba2b]/50 disabled:opacity-40">
        <RefreshCw size={14} className={loading ? "animate-spin" : ""} /> Leer Etsy
      </button>} />
    {error && <div role="alert" className="flex items-center gap-2 rounded-md border border-rose-400/25 bg-rose-400/8 p-3 text-sm text-rose-200">
      <CircleAlert size={16} /> {error}</div>}
    {notice && <div role="status" className="rounded-md border border-emerald-400/25 bg-emerald-400/8 p-3 text-sm text-emerald-200">{notice}</div>}

    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <MetricTile label="Vencen en 31 días" value={soon ? soon.items.length : "--"} context={`de ${data?.totalActive ?? "--"} activos`} icon={CalendarClock} tone="gold" />
      <MetricTile label="Expirados" value={data?.totalExpired ?? "--"} context="Estado expired en Etsy" icon={CalendarClock} />
      <MetricTile label="Renovar ahora" value={data?.expired.renewNowCount ?? "--"} context="Ganadores, señales o en temporada" icon={RotateCcw} tone="green" />
      <MetricTile label="Esperan temporada" value={data ? data.expired.items.filter((item) => item.recommendation === "renew_in_season").length : "--"}
        context="Se renuevan al llegar su ventana" icon={CalendarClock} />
    </div>
    <p className="text-xs text-neutral-500">Ventas: {data?.salesSource ?? "pedidos sincronizados"}. Vistas y favoritos: totales de Etsy.</p>

    <div>
      <h3 className="text-sm font-semibold text-neutral-100">Vencen pronto</h3>
      {soon && soon.items.length === 0 && <p className="mt-2 text-sm text-neutral-400">Ningún listing vence en los próximos {data?.days} días.</p>}
      {soon && soon.items.length > 0 && <div className="mt-3 overflow-x-auto border-y border-white/10">
        <table className="w-full min-w-[760px] text-left text-xs"><thead className="text-neutral-500"><tr>
          <th className="py-3 pr-3 font-medium">Vence</th><th className="py-3 pr-3 font-medium">Listing</th>
          <th className="py-3 pr-3 font-medium">Categoría</th><th className="py-3 font-medium">Al expirar</th>
        </tr></thead><tbody className="divide-y divide-white/8 text-neutral-300">
          {soon.items.map((item) => <tr key={item.listingId} className="align-top">
            <td className="py-3 pr-3 tabular-nums">{formatDay(item.endingAt)}</td>
            <td className="max-w-md py-3 pr-3"><Listing item={item} /></td>
            <td className="py-3 pr-3"><Badge category={item.category} /></td>
            <td className="py-3">{recommendationLabel[item.recommendation]}
              {item.recommendation === "renew_in_season" && <span className="block text-[11px] text-neutral-500">desde {formatIso(item.renewOn)}</span>}</td>
          </tr>)}</tbody></table>
      </div>}
    </div>

    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-neutral-100">Expirados</h3>
        <div className="flex flex-wrap gap-1 text-xs">{filters.map((item) => <button key={item.id} type="button" onClick={() => setFilter(item.id)}
          className={`rounded-md border px-2.5 py-1.5 ${filter === item.id ? "border-[#eeba2b]/60 text-[#eeba2b]" : "border-white/10 text-neutral-300"}`}>{item.label}</button>)}</div>
      </div>
      {data && expired.length === 0 && <p className="mt-2 text-sm text-neutral-400">No hay expirados en este filtro.</p>}
      {expired.length > 0 && <div className="mt-3 overflow-x-auto border-y border-white/10">
        <table className="w-full min-w-[820px] text-left text-xs"><thead className="text-neutral-500"><tr>
          <th className="py-3 pr-3 font-medium"><input type="checkbox" aria-label="Seleccionar visibles" onChange={toggleVisible}
            checked={expired.every((item) => selected.has(item.listingId))} /></th>
          <th className="py-3 pr-3 font-medium">Listing</th><th className="py-3 pr-3 font-medium">Vistas</th>
          <th className="py-3 pr-3 font-medium">Fav.</th><th className="py-3 pr-3 font-medium">Ventas</th>
          <th className="py-3 pr-3 font-medium">Categoría</th><th className="py-3 font-medium">Recomendación</th>
        </tr></thead><tbody className="divide-y divide-white/8 text-neutral-300">
          {expired.map((item) => <tr key={item.listingId} className="align-top">
            <td className="py-3 pr-3"><input type="checkbox" aria-label={`Seleccionar ${item.title}`} checked={selected.has(item.listingId)} onChange={() => toggle(item.listingId)} /></td>
            <td className="max-w-md py-3 pr-3"><Listing item={item} /></td>
            <td className="py-3 pr-3 tabular-nums">{item.views}</td><td className="py-3 pr-3 tabular-nums">{item.favorites}</td>
            <td className="py-3 pr-3 tabular-nums">{item.sales}</td>
            <td className="py-3 pr-3"><Badge category={item.category} /></td>
            <td className="py-3">{item.renewNow ? "Renovar ahora" : recommendationLabel[item.recommendation]}
              {item.recommendation === "renew_in_season" && <span className="block text-[11px] text-neutral-500">desde {formatIso(item.renewOn)}</span>}</td>
          </tr>)}</tbody></table>
      </div>}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void renewSelected()} disabled={renewing || selected.size === 0}
          className="inline-flex items-center gap-2 rounded-md bg-[#eeba2b] px-3 py-2 text-xs font-semibold text-neutral-950 disabled:opacity-40">
          <RotateCcw size={14} className={renewing ? "animate-spin" : ""} /> Renovar seleccionados ({selected.size})
        </button>
        <span className="text-xs text-neutral-500">Tarifa de Etsy: 0,20 USD por listing renovado.</span>
      </div>
    </div>
  </section>
}
