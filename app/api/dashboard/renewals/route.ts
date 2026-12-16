import { requireOwnerApi } from "@/lib/auth/owner"
import { getAutomationDatabase } from "@/lib/automation/db/database"
import { getFreshToken } from "@/lib/integrations/tokenSession"
import { getPrimaryShop } from "@/lib/etsy/listings"
import { getRenewalReview, renewExpiredListings } from "@/lib/etsy/renewal"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// «Vencen este mes»: lectura (GET) y renovación en bloque de expirados aprobados por el propietario (POST).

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

export async function POST(request: Request) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const origin = request.headers.get("origin")
  if (origin && new URL(origin).host !== request.headers.get("host")) {
    return Response.json({ error: "Origen no permitido." }, { status: 403 })
  }
  const body = await request.json().catch(() => null) as { items?: unknown } | null
  const items = (Array.isArray(body?.items) ? body.items : []).map((raw) => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
    return {
      listingId: Number(item.listingId),
      category: String(item.category ?? ""),
      views: Number(item.views ?? 0) || 0,
      favorites: Number(item.favorites ?? 0) || 0,
      sales: Number(item.sales ?? 0) || 0,
    }
  })
  if (!items.length || items.length > 200) return Response.json({ error: "Envía entre 1 y 200 listings." }, { status: 400 })
  try {
    const { token, shopId } = await etsyContext()
    return Response.json(await renewExpiredListings({ database: getAutomationDatabase(), token, shopId, items }))
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "No se pudo renovar." }, { status: 502 })
  }
}
