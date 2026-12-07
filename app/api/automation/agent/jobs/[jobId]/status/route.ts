import { NextResponse } from "next/server"
import { notificationFor } from "@/lib/automation/postProduction"
import { notifyOwner } from "@/lib/notifications/webPush"
import { requireAutomationAgent } from "@/lib/auth/automationAgent"
import { AutomationRepository } from "@/lib/automation/repository"
import { validateAutomationOutputFiles } from "@/lib/automation/outputFiles"
import { archiveAutomationSource, deleteAutomationSource } from "@/lib/r2/automationSources"
import { originalArchiveKey } from "@/lib/automation/mediaRefresh"
import { originalSlotFor } from "@/lib/automation/productContracts"
import type { AutomationJobStatus } from "@/lib/automation/types"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const ALLOWED_AGENT_STATUSES = new Set<AutomationJobStatus>([
  "LOCAL_BUILDING",
  "LOCAL_VALIDATING",
  "LOCAL_UPLOADING",
  "LOCAL_COMPLETE",
  "RETRY_WAIT",
  "NEEDS_ATTENTION",
])

export async function PATCH(
  request: Request,
  context: { params: Promise<{ jobId: string }> }
) {
  const { agent, response } = requireAutomationAgent(request)
  if (response || !agent) return response

  const { jobId } = await context.params
  const body = await request.json().catch(() => null) as {
    status?: AutomationJobStatus
    message?: string
    error?: string
  } | null
  const nextStatus = body?.status
  if (!nextStatus || !ALLOWED_AGENT_STATUSES.has(nextStatus)) {
    return NextResponse.json({ error: "Invalid local production status." }, { status: 400 })
  }

  const repository = new AutomationRepository()
  const current = repository.getJob(jobId)
  if (!current || current.localAgentId !== agent.agentId) {
    return NextResponse.json({ error: "This job is not assigned to the agent." }, { status: 403 })
  }

  try {
    // Fuentes del trabajo: una en los individuales, A/B/C en un set.
    const sources = () => repository.listJobFiles(jobId).filter((file) => file.slotKey.startsWith("source:"))

    if (nextStatus === "LOCAL_BUILDING") {
      for (const source of sources()) {
        if (source.status === "UPLOADED") repository.verifyTemporarySource(jobId, source.slotKey)
      }
    }

    if (nextStatus === "LOCAL_COMPLETE") {
      validateAutomationOutputFiles(current.productType, repository.listJobFiles(jobId))
      for (const source of sources()) {
        if (!source.r2Key || source.status === "DELETED") continue
        // La original de Kittl se conserva (privada) antes de borrar la copia temporal.
        let archived = false
        try {
          const archiveKey = originalArchiveKey(current.productCode, source.relativePath)
          await archiveAutomationSource(source.r2Key, archiveKey)
          repository.registerArchivedOriginal(jobId, {
            relativePath: source.relativePath,
            r2Key: archiveKey,
            contentType: source.contentType,
            byteSize: source.byteSize,
            sha256: source.sha256,
          }, originalSlotFor(source.slotKey))
          archived = true
        } catch (error) {
          console.error("Unable to archive the original source:", error)
          repository.recordJobEvent(jobId, "WARNING", "No se pudo guardar la imagen original en R2; se conserva la copia temporal.")
        }
        if (archived) {
          await deleteAutomationSource(source.r2Key)
          repository.markTemporarySourceDeleted(jobId, source.slotKey)
        }
      }
    }

    const isFailure = nextStatus === "RETRY_WAIT" || nextStatus === "NEEDS_ATTENTION"
    const updated = repository.transitionJob(jobId, nextStatus, {
      message: String(body?.message || "").trim().slice(0, 500) || undefined,
      error: isFailure
        ? String(body?.error || "Local production failed.").trim().slice(0, 2000)
        : null,
      resumeStatus: isFailure ? current.status : undefined,
    })

    if (nextStatus === "LOCAL_COMPLETE" || isFailure) {
      repository.setAgentCurrentJob(agent.agentId, null)
    } else {
      if (nextStatus === "LOCAL_BUILDING") repository.setAgentCurrentJob(agent.agentId, jobId)
      repository.renewAgentLease(agent.agentId)
    }

    if (nextStatus === "NEEDS_ATTENTION") {
      const notification = notificationFor(updated)
      if (notification) {
        const paused = repository.getPipelineMode() === "PAUSED"
        await notifyOwner({
          ...notification,
          title: paused ? "Automaty en pausa: varios fallos seguidos" : "Un diseño falló; Automaty sigue con el resto",
          body: paused
            ? `${notification.body} Revisa las incidencias y pulsa «Reanudar producción» en Automation.`
            : notification.body,
        })
      }
    }

    return NextResponse.json({ ok: true, job: updated })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update job status."
    return NextResponse.json({ error: message }, { status: 409 })
  }
}
