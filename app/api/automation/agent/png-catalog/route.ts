import { NextResponse } from "next/server"
import { requireAutomationAgent } from "@/lib/auth/automationAgent"
import { AutomationRepository } from "@/lib/automation/repository"
import { getPngCatalog, PngSelectionError, savePngCatalog } from "@/lib/automation/pngSelection"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Catálogo de la biblioteca de mockups PNG de Automaty (grupos, colores, miniaturas).
// GET → { hash } del catálogo guardado (el agente solo sube si cambió).
// POST { hash, groups, roles } → { missing: sha[] } miniaturas que hay que subir.
export async function GET(request: Request) {
  const { agent, response } = requireAutomationAgent(request)
  if (response || !agent) return response
  const catalog = getPngCatalog(new AutomationRepository())
  return NextResponse.json({ ok: true, hash: catalog?.hash ?? null })
}

export async function POST(request: Request) {
  const { agent, response } = requireAutomationAgent(request)
  if (response || !agent) return response
  const body = await request.json().catch(() => null)
  try {
    const { catalog, missing } = savePngCatalog(new AutomationRepository(), body)
    return NextResponse.json({
      ok: true,
      groups: catalog.groups.length,
      colors: catalog.groups.reduce((sum, group) => sum + group.items.length, 0),
      missing,
    })
  } catch (error) {
    const message = error instanceof PngSelectionError ? error.message : "Invalid catalog."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
