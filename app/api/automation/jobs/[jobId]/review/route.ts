import { NextResponse } from "next/server"
import { requireOwnerApi } from "@/lib/auth/owner"
import { AutomationRepository } from "@/lib/automation/repository"
import { deleteAutomationSource } from "@/lib/r2/automationSources"
import { pngSelectionForJob } from "@/lib/automation/pngSelectionJob"
import { clearPngSelection } from "@/lib/automation/pngSelection"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Aprobar o rechazar un diseño en PENDING_APPROVAL.
// Body: { decision: "approve" | "reject", note?: string }
export async function POST(request: Request, context: { params: Promise<{ jobId: string }> }) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const { jobId } = await context.params

  const body = (await request.json().catch(() => null)) as { decision?: unknown; note?: unknown } | null
  const decision = body?.decision
  if (decision !== "approve" && decision !== "reject") {
    return NextResponse.json({ error: 'decision must be "approve" or "reject".' }, { status: 400 })
  }
  const note = typeof body?.note === "string" ? body.note : null

  const repository = new AutomationRepository()
  if (!repository.getJob(jobId)) {
    return NextResponse.json({ error: "Automation job not found." }, { status: 404 })
  }

  try {
    const job = repository.reviewJob(jobId, decision, note)
    // PNG: deja fijada la selección de colores (la propuesta si no se tocó).
    if (decision === "approve") await pngSelectionForJob(repository, job)
    else clearPngSelection(repository, jobId)
    if (decision === "reject") {
      for (const source of repository.listJobFiles(jobId).filter((file) => file.slotKey.startsWith("source:"))) {
        if (!source.r2Key || source.deletedAt) continue
        try {
          await deleteAutomationSource(source.r2Key)
          repository.markTemporarySourceDeleted(jobId, source.slotKey)
        } catch (error) {
          console.error("Failed to delete rejected design source:", error)
        }
      }
    }
    return NextResponse.json({ ok: true, job })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to review the design."
    return NextResponse.json({ error: message }, { status: 409 })
  }
}
