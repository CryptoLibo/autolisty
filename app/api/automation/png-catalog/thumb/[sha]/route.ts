import { NextResponse } from "next/server"
import { requireOwnerApi } from "@/lib/auth/owner"
import { getAutomationSource } from "@/lib/r2/automationSources"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(_request: Request, context: { params: Promise<{ sha: string }> }) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const { sha } = await context.params
  if (!/^[a-f0-9]{64}$/.test(sha)) return NextResponse.json({ error: "Invalid thumbnail." }, { status: 400 })
  try {
    const object = await getAutomationSource(`png-catalog/${sha}.jpg`)
    const bytes = object.Body ? await object.Body.transformToByteArray() : null
    if (!bytes) return NextResponse.json({ error: "Not found." }, { status: 404 })
    const body = new Uint8Array(bytes.byteLength)
    body.set(bytes)
    return new Response(body.buffer, {
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(bytes.byteLength),
        // El nombre es el hash del contenido: nunca cambia.
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    })
  } catch {
    return NextResponse.json({ error: "Not found." }, { status: 404 })
  }
}
