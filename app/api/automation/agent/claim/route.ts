import { NextResponse } from "next/server"
import { requireAutomationAgent } from "@/lib/auth/automationAgent"
import { AutomationRepository } from "@/lib/automation/repository"
import { bundleOptions } from "@/lib/automation/bundles"
import { pngSelectionForJob } from "@/lib/automation/pngSelectionJob"
import { selectionForAgent } from "@/lib/automation/pngSelection"
import { isBundleProduct } from "@/lib/products"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: Request) {
  const { agent, response } = requireAutomationAgent(request)
  if (response || !agent) return response

  const body = await request.json().catch(() => null) as {
    name?: string
    capabilities?: unknown
  } | null
  const repository = new AutomationRepository()
  const savedAgent = repository.touchAgent({
    id: agent.agentId,
    name: String(body?.name || agent.agentId).trim().slice(0, 100),
    capabilities: body?.capabilities,
  })

  const assignedJob = savedAgent.currentJobId
    ? repository.getJob(savedAgent.currentJobId)
    : null
  const existingJob = assignedJob && [
    "LOCAL_CLAIMED",
    "LOCAL_BUILDING",
    "LOCAL_VALIDATING",
    "LOCAL_UPLOADING",
  ].includes(assignedJob.status)
    ? assignedJob
    : null
  const job = existingJob || (!assignedJob ? repository.claimNextQueuedJob(agent.agentId) : null)

  return NextResponse.json({
    ok: true,
    pipelineMode: repository.getPipelineMode(),
    job: job
      ? {
          ...job,
          files: repository.listJobFiles(job.id),
          sourceUrl: `/api/automation/agent/jobs/${job.id}/source`,
          ...(isBundleProduct(job.productType) ? { bundle: bundleOptions(job.briefJson) } : {}),
          ...(job.productType === "png_designs" ? { pngSelection: selectionForAgent(await pngSelectionForJob(repository, job)) } : {}),
        }
      : null,
  })
}
