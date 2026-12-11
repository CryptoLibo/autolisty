// Parte de servidor de pngSelection: lee el diseño de R2 para calcular su paleta.
import type { AutomationRepository } from "./repository"
import { getAutomationSource } from "../r2/automationSources"
import { ensurePngSelection } from "./pngSelection"

export async function loadPrimarySource(repository: AutomationRepository, jobId: string) {
  const source = repository.listJobFiles(jobId)
    .find((file) => file.slotKey === "source:primary" && file.r2Key && file.status !== "DELETED")
  if (!source?.r2Key) return null
  const object = await getAutomationSource(source.r2Key)
  return object.Body ? await object.Body.transformToByteArray() : null
}

/** Selección de colores de un PNG (propuesta si aún no hay). null si no aplica. */
export async function pngSelectionForJob(repository: AutomationRepository, job: { id: string; productType: string }) {
  if (job.productType !== "png_designs") return null
  try {
    return await ensurePngSelection(repository, job.id, () => loadPrimarySource(repository, job.id))
  } catch (error) {
    console.error("PNG color selection unavailable:", error)
    return null
  }
}
