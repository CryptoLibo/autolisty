import { NextResponse } from "next/server"
import { requireOwnerApi } from "@/lib/auth/owner"
import { AutomationRepository } from "@/lib/automation/repository"
import {
  getPngCatalog,
  hiddenShare,
  parsePngSelection,
  PngSelectionError,
  proposePngSelection,
  storePngSelection,
  validatePngSelection,
} from "@/lib/automation/pngSelection"
import { pngSelectionForJob } from "@/lib/automation/pngSelectionJob"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const EDITABLE = new Set(["PENDING_APPROVAL", "QUEUED_LOCAL"])

async function load(jobId: string) {
  const repository = new AutomationRepository()
  const job = repository.getJob(jobId)
  if (!job || job.productType !== "png_designs") return { repository, job: null }
  return { repository, job }
}

// GET → catálogo + selección actual (propuesta por contraste si aún no hay) +
// parte oculta del diseño (0–1) sobre cada color.
export async function GET(_request: Request, context: { params: Promise<{ jobId: string }> }) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const { jobId } = await context.params
  const { repository, job } = await load(jobId)
  if (!job) return NextResponse.json({ error: "PNG design not found." }, { status: 404 })
  const catalog = getPngCatalog(repository)
  if (!catalog) return NextResponse.json({ ok: true, catalog: null })
  const stored = await pngSelectionForJob(repository, job)
  if (!stored) return NextResponse.json({ error: "No se pudo proponer una selección." }, { status: 409 })
  const hidden: Record<string, number> = {}
  for (const group of catalog.groups) {
    for (const item of group.items) hidden[`${group.id}::${item.color}`] = Math.round(hiddenShare(stored.palette, item.rgb) * 100) / 100
  }
  return NextResponse.json({
    ok: true,
    editable: EDITABLE.has(job.status),
    catalog: { hash: catalog.hash, syncedAt: catalog.syncedAt, groups: catalog.groups, roles: catalog.roles },
    selection: stored.selection,
    edited: stored.edited,
    hidden,
  })
}

// PUT { selection } guarda la selección corregida. PUT { propose: true } genera otra propuesta.
export async function PUT(request: Request, context: { params: Promise<{ jobId: string }> }) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const { jobId } = await context.params
  const { repository, job } = await load(jobId)
  if (!job) return NextResponse.json({ error: "PNG design not found." }, { status: 404 })
  if (!EDITABLE.has(job.status)) {
    return NextResponse.json({ error: "Este listing ya está en producción; los colores no se pueden cambiar." }, { status: 409 })
  }
  const catalog = getPngCatalog(repository)
  const stored = await pngSelectionForJob(repository, job)
  if (!catalog || !stored) return NextResponse.json({ error: "Catálogo de mockups no disponible." }, { status: 409 })
  const body = await request.json().catch(() => null) as { selection?: unknown; propose?: unknown } | null
  try {
    const selection = body?.propose === true
      ? proposePngSelection(catalog, stored.palette)
      : parsePngSelection(body?.selection)
    const problems = validatePngSelection(catalog, selection)
    if (problems.length) return NextResponse.json({ error: problems[0], problems }, { status: 400 })
    storePngSelection(repository, jobId, {
      ...stored,
      selection,
      catalogHash: catalog.hash,
      edited: body?.propose !== true,
      updatedAt: new Date().toISOString(),
      colorModel: 2,
    })
    return NextResponse.json({ ok: true, selection })
  } catch (error) {
    const message = error instanceof PngSelectionError ? error.message : "Selección no válida."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
