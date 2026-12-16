"use client"

import { useEffect, useState } from "react"
import { CalendarClock, CircleAlert, RefreshCw, Trophy, Snowflake, TrendingUp } from "lucide-react"
import { MetricTile, SectionHeading } from "./DashboardPrimitives"

type Item = {
  listingId: number; title: string; views: number; favorites: number; sales: number; endingAt: number | null
  autoRenew: boolean; category: "A" | "B" | "C" | "D" | "NEW"; action: string; reason: string; season: string | null; url: string
}
type Review = { generatedAt: string; days: number; totalActive: number; summary: Record<string, number>; items: Item[] }

const categoryLabel: Record<Item["category"], string> = {
  A: "A · Ganador", B: "B · Señales", C: "C · Sin señales", D: "D · Temporada", NEW: "Nuevo",
}
const categoryTone: Record<Item["category"], string> = {
  A: "text-emerald-300 bg-emerald-400/10", B: "text-sky-300 bg-sky-400/10", C: "text-rose-300 bg-rose-400/10",
  D: "text-amber-200 bg-amber-400/10", NEW: "text-neutral-300 bg-neutral-700/45",
}
// Lo que se aplica en Etsy al aprobar (o solo se registra, en A y B).
const approveAction: Record<string, { action: string; label: string }> = {
  renew: { action: "renew", label: "Aprobar: renovar" },
  optimize: { action: "optimize", label: "Aprobar: optimizar y renovar" },
  wait: { action: "renew", label: "Aprobar: renovar" },
  auto_renew_off: { action: "auto_renew_off", label: "Aprobar: quitar auto-renovación" },
  deactivate: { action: "deactivate", label: "Aprobar: desactivar" },
}

function formatDay(seconds: number | null) {
  return seconds ? new Intl.DateTimeFormat("es-ES", { dateStyle: "medium" }).format(new Date(seconds * 1000)) : "--"
}

export function RenewalPanel() {
  const [data, setData] = useState<Review | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [done, setDone] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState<number | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void fetch("/api/dashboard/renewals?days=31", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => { const body = await response.json(); if (!response.ok) throw new Error(body.error); return body as Review })
      .then((body) => { setData(body); setError("") })
      .catch((caught) => { if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "No se pudo leer Etsy.") })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [reload])

  async function approve(item: Item) {
    const plan = approveAction[item.action]
    if (!plan) return
    if ((plan.action === "deactivate" || plan.action === "auto_renew_off") &&
      !window.confirm(`${plan.label}\n\n${item.title}\n\nEl cambio se hace en Etsy por la API oficial.`)) return
    setBusy(item.listingId)
    try {
      const response = await fetch("/api/dashboard/renewals", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ listingId: item.listingId, action: plan.action, category: item.category,
          views: item.views, favorites: item.favorites, sales: item.sales }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error)
      setDone((current) => ({ ...current, [item.listingId]: body.etsyChanged ? "Aplicado en Etsy" : "Decisión registrada" }))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "No se pudo aplicar.")
    } finally { setBusy(null) }
  }

  const summary = data?.summary
  return <section className="space-y-6">
    <SectionHeading eyebrow="ETSY / RENOVACIÓN" title="Vencen este mes"
      description="Listings activos que vencen en los próximos 31 días y listings de temporada fuera de su ventana, clasificados con la política A-D. Nada cambia en Etsy sin tu aprobación."
      action={<button type="button" onClick={() => { setLoading(true); setReload((value) => value + 1) }} disabled={loading}
        className="inline-flex items-center gap-2 rounded-md border border-white/15 px-3 py-2 text-xs font-medium text-neutral-200 hover:border-[#eeba2b]/50 disabled:opacity-40">
        <RefreshCw size={14} className={loading ? "animate-spin" : ""} /> Leer Etsy
      </button>} />
    {error && <div role="alert" className="flex items-center gap-2 rounded-md border border-rose-400/25 bg-rose-400/8 p-3 text-sm text-rose-200">
      <CircleAlert size={16} /> {error}</div>}
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <MetricTile label="A · Ganadores" value={summary?.A ?? "--"} context="Renovar y anunciar" icon={Trophy} tone="green" />
      <MetricTile label="B · Señales" value={summary ? summary.B + (summary.NEW ?? 0) : "--"} context="Optimizar SEO (incluye nuevos)" icon={TrendingUp} />
      <MetricTile label="C · Sin señales" value={summary?.C ?? "--"} context="Dejar vencer" icon={CalendarClock} tone="red" />
      <MetricTile label="D · Temporada" value={summary?.D ?? "--"} context="Activar solo en su ventana" icon={Snowflake} tone="gold" />
    </div>
    <p className="text-xs text-neutral-500">Ventas según los pedidos sincronizados en el Dashboard (Ventas). Vistas y favoritos: totales de Etsy.</p>
    {data && data.items.length === 0 && <p className="text-sm text-neutral-400">Ningún listing vence en los próximos {data.days} días.</p>}
    {data && data.items.length > 0 && <div className="overflow-x-auto border-y border-white/10">
      <table className="w-full min-w-[760px] text-left text-xs"><thead className="text-neutral-500"><tr>
        <th className="py-3 pr-3 font-medium">Vence</th><th className="py-3 pr-3 font-medium">Listing</th>
        <th className="py-3 pr-3 font-medium">Vistas</th><th className="py-3 pr-3 font-medium">Fav.</th><th className="py-3 pr-3 font-medium">Ventas</th>
        <th className="py-3 pr-3 font-medium">Categoría</th><th className="py-3 font-medium">Decisión</th>
      </tr></thead><tbody className="divide-y divide-white/8 text-neutral-300">
        {data.items.map((item) => <tr key={item.listingId} className="align-top">
          <td className="py-3 pr-3 tabular-nums">{formatDay(item.endingAt)}{!item.autoRenew && <span className="block text-[11px] text-neutral-500">auto-renovación off</span>}</td>
          <td className="max-w-xs py-3 pr-3"><a href={item.url} target="_blank" rel="noreferrer" className="line-clamp-2 hover:text-[#eeba2b]">{item.title}</a>
            <span className="mt-1 block text-[11px] text-neutral-500">{item.reason}</span></td>
          <td className="py-3 pr-3 tabular-nums">{item.views}</td><td className="py-3 pr-3 tabular-nums">{item.favorites}</td>
          <td className="py-3 pr-3 tabular-nums">{item.sales}</td>
          <td className="py-3 pr-3"><span className={`rounded-full px-2 py-1 text-[11px] font-medium ${categoryTone[item.category]}`}>{categoryLabel[item.category]}</span></td>
          <td className="py-3">{done[item.listingId] ? <span className="text-emerald-300">{done[item.listingId]}</span>
            : approveAction[item.action] ? <button type="button" disabled={busy === item.listingId} onClick={() => void approve(item)}
              className="rounded-md border border-white/15 px-2.5 py-1.5 text-[11px] font-medium text-neutral-200 hover:border-[#eeba2b]/50 disabled:opacity-40">
              {approveAction[item.action].label}</button> : <span className="text-neutral-500">Mantener</span>}</td>
        </tr>)}</tbody></table>
    </div>}
  </section>
}
