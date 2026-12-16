import { requireOwnerApi } from "@/lib/auth/owner"
import { getAutomationDatabase } from "@/lib/automation/db/database"
import { getFreshToken } from "@/lib/integrations/tokenSession"
import { getPrimaryShop } from "@/lib/etsy/listings"
import { applyRenewalDecision, getRenewalReview, recordRenewalDecision } from "@/lib/etsy/renewal"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// «Vencen este mes»: lectura (GET) y decisiones aprobadas por el propietario (POST).

async function etsyContext() {
  const token = await getFreshToken("etsy")
  if (!token) throw new Error("Conecta Etsy primero.")
  const shop = await getPrimaryShop(token)
  return { token, shopId: Number(shop.shop_id) }
}

export async function GET(request: Request) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const days = Math.max(7, Math.min(62, Number(new URL(request.url).searchParams.get("days") ?? 31) || 31))
  try {
    const { token, shopId } = await etsyContext()
    const review = await getRenewalReview({ database: getAutomationDatabase(), token, shopId, days })
    return Response.json(review, { headers: { "Cache-Control": "private, no-store" } })
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "No se pudo leer Etsy." }, { status: 502 })
  }
}

const ETSY_ACTIONS = new Set(["auto_renew_off", "auto_renew_on", "deactivate"])
const RECORD_ONLY = new Set(["renew", "optimize"])

export async function POST(request: Request) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const origin = request.headers.get("origin")
  if (origin && new URL(origin).host !== request.headers.get("host")) {
    return Response.json({ error: "Origen no permitido." }, { status: 403 })
  }
  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  const input = {
    listingId: Number(body?.listingId),
    action: String(body?.action ?? ""),
    category: String(body?.category ?? "").slice(0, 8),
    views: Number(body?.views ?? 0) || 0,
    favorites: Number(body?.favorites ?? 0) || 0,
    sales: Number(body?.sales ?? 0) || 0,
  }
  if (!Number.isSafeInteger(input.listingId) || input.listingId <= 0) return Response.json({ error: "listingId inválido." }, { status: 400 })
  const database = getAutomationDatabase()
  try {
    if (RECORD_ONLY.has(input.action)) {
      recordRenewalDecision(database, input)
      return Response.json({ listingId: input.listingId, action: input.action, etsyChanged: false })
    }
    if (!ETSY_ACTIONS.has(input.action)) return Response.json({ error: "Acción no válida." }, { status: 400 })
    const { token, shopId } = await etsyContext()
    const result = await applyRenewalDecision({
      database, token, shopId,
      input: { ...input, action: input.action as "auto_renew_off" | "auto_renew_on" | "deactivate" },
    })
    return Response.json({ ...result, etsyChanged: true })
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "No se pudo aplicar el cambio." }, { status: 502 })
  }
}
