import crypto from "node:crypto"
import { NextResponse } from "next/server"
import { requireAutomationAgent } from "@/lib/auth/automationAgent"
import { AutomationRepository } from "@/lib/automation/repository"
import { rememberThumbShas } from "@/lib/automation/pngSelection"
import { uploadAutomationSource } from "@/lib/r2/automationSources"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const MAX_THUMB_BYTES = 200 * 1024

// POST { thumbs: [{ sha, data (base64 JPG) }] } en lotes pequeños.
export async function POST(request: Request) {
  const { agent, response } = requireAutomationAgent(request)
  if (response || !agent) return response
  const body = await request.json().catch(() => null) as { thumbs?: Array<{ sha?: unknown; data?: unknown }> } | null
  const thumbs = Array.isArray(body?.thumbs) ? body!.thumbs.slice(0, 60) : []
  const saved: string[] = []
  for (const thumb of thumbs) {
    const sha = String(thumb.sha || "")
    const bytes = Buffer.from(String(thumb.data || ""), "base64")
    if (!/^[a-f0-9]{64}$/.test(sha) || !bytes.length || bytes.length > MAX_THUMB_BYTES) continue
    if (crypto.createHash("sha256").update(bytes).digest("hex") !== sha) continue
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) continue
    await uploadAutomationSource({ key: `png-catalog/${sha}.jpg`, body: bytes, contentType: "image/jpeg", sha256: sha })
    saved.push(sha)
  }
  rememberThumbShas(new AutomationRepository(), saved)
  return NextResponse.json({ ok: true, saved: saved.length })
}
