import { NextResponse } from "next/server"
import { requireOwnerApi } from "@/lib/auth/owner"
import { generateDeliveryPdf, loadDeliveryPdfAssets } from "@/lib/r2/generateDeliveryPdf"
import { readR2Object } from "@/lib/r2/readObject"
import { uploadDeliveryPdf } from "@/lib/r2/uploadDeliveryPdf"
import { normalizeProductType } from "@/lib/products"

export async function POST(req: Request) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized

  const { listingId, productType: rawProductType } = (await req.json()) as {
    listingId: string
    productType: string
  }
  const productType = normalizeProductType(rawProductType)

  if (!/^[A-Za-z0-9_-]{3,64}$/.test(String(listingId || ""))) {
    return NextResponse.json({ error: "Invalid listing code." }, { status: 400 })
  }
  const assets = await loadDeliveryPdfAssets(productType, listingId, readR2Object)
  const pdfBytes = await generateDeliveryPdf(productType, listingId, assets)

  const upload = await uploadDeliveryPdf({
    fileBuffer: Buffer.from(pdfBytes),
    filename: `${listingId}.pdf`
  })

  return NextResponse.json({
    url: upload.url
  })
}
