import { NextResponse } from "next/server"
import { requireOwnerApi } from "@/lib/auth/owner"
import { AutomationRepository } from "@/lib/automation/repository"
import { deleteAutomationSource, getAutomationSource, uploadAutomationSource } from "@/lib/r2/automationSources"
import { DesignSubmissionError, reorderDesignSources, replaceDesignSource } from "@/lib/automation/claudeDesigns"
import { getProductionProductContract } from "@/lib/automation/productContracts"
import { isBundleProduct } from "@/lib/products"
import { clearPngSelection, designPalette, getStoredPngSelection, storePngSelection } from "@/lib/automation/pngSelection"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Vista previa ligera para móvil: ?w=900 devuelve un WebP de ese ancho máximo.
// Sin ?w se sirve el archivo original (para el zoom a resolución completa).
const PREVIEW_WIDTHS = new Set([480, 900, 1400])
// Miniaturas de las tarjetas (U8): se generan UNA vez y se guardan en R2 ya hechas.
const STORED_WIDTHS = new Set([480, 900])
const thumbnailKey = (jobId: string, width: number) => `thumbnails/${jobId}/${width}.webp`

function webpResponse(bytes: Uint8Array, maxAge: number) {
  const body = new Uint8Array(bytes.byteLength)
  body.set(bytes)
  return new Response(body.buffer, {
    headers: {
      "Content-Type": "image/webp",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": `private, max-age=${maxAge}`,
      "X-Content-Type-Options": "nosniff",
    },
  })
}

async function readStoredThumbnail(jobId: string, width: number) {
  try {
    const object = await getAutomationSource(thumbnailKey(jobId, width))
    return object.Body ? await object.Body.transformToByteArray() : null
  } catch {
    return null
  }
}

async function resizePreview(bytes: Uint8Array, width: number) {
  try {
    const sharp = (await import("sharp")).default
    return await sharp(bytes).resize({ width, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer()
  } catch (error) {
    console.error("Preview resize unavailable; serving original:", error)
    return null
  }
}

/**
 * Sets (Nursery Bundles): las fuentes A, B y C una al lado de otra, para ver el
 * set completo al aprobarlo. null si falta alguna (ya producido: se usa el mockup).
 */
async function composeBundlePreview(files: ReturnType<AutomationRepository["listJobFiles"]>, slotKeys: readonly string[], width: number) {
  const sources = slotKeys.map((slotKey) => files.find((file) => file.slotKey === slotKey && file.r2Key && file.status !== "DELETED"))
  if (sources.some((file) => !file)) return null
  const sharp = (await import("sharp")).default
  const gap = Math.max(8, Math.round(width * 0.012))
  const tileWidth = Math.floor((width - gap * (sources.length + 1)) / sources.length)
  const tileHeight = Math.round(tileWidth * 1.25)
  const tiles = await Promise.all(sources.map(async (file) => {
    const object = await getAutomationSource(file!.r2Key!)
    if (!object.Body) throw new Error("Source design is empty.")
    const bytes = await object.Body.transformToByteArray()
    return sharp(bytes).resize({ width: tileWidth, height: tileHeight, fit: "cover" }).toBuffer()
  }))
  return sharp({
    create: { width, height: tileHeight + gap * 2, channels: 3, background: { r: 20, g: 20, b: 22 } },
  })
    .composite(tiles.map((input, index) => ({ input, left: gap + index * (tileWidth + gap), top: gap })))
    .webp({ quality: 84 })
    .toBuffer()
}

export async function GET(
  request: Request,
  context: { params: Promise<{ jobId: string }> }
) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized

  const { jobId } = await context.params
  const requestedWidth = Number(new URL(request.url).searchParams.get("w") || 0)
  if (!/^[A-Za-z0-9-]{8,64}$/.test(jobId)) return NextResponse.json({ error: "Invalid design." }, { status: 400 })
  if (STORED_WIDTHS.has(requestedWidth)) {
    const stored = await readStoredThumbnail(jobId, requestedWidth)
    if (stored) return webpResponse(stored, 86_400)
  }
  const repository = new AutomationRepository()
  const files = repository.listJobFiles(jobId)
  const job = repository.getJob(jobId)
  if (job && isBundleProduct(job.productType)) {
    try {
      const width = PREVIEW_WIDTHS.has(requestedWidth) ? requestedWidth : 2400
      const composite = await composeBundlePreview(files, getProductionProductContract(job.productType).source.slotKeys, width)
      if (composite) {
        if (STORED_WIDTHS.has(requestedWidth)) {
          await uploadAutomationSource({
            key: thumbnailKey(jobId, requestedWidth),
            body: composite,
            contentType: "image/webp",
            sha256: "thumbnail",
          }).catch((error) => console.error("Could not store thumbnail:", error))
        }
        return webpResponse(composite, 3600)
      }
    } catch (error) {
      console.error("Bundle preview unavailable:", error)
    }
  }
  const original = files.find((file) => file.slotKey === "source:primary")
  // Cuando Automaty termina, el original se borra: la miniatura pasa a ser el primer mockup.
  const source = original?.r2Key && original.status !== "DELETED"
    ? original
    : files.find((file) => file.slotKey === "listing:1" && file.r2Key && file.status !== "DELETED")

  if (!source?.r2Key) {
    return NextResponse.json({ error: "Source design is not available." }, { status: 404 })
  }

  try {
    const object = await getAutomationSource(source.r2Key)
    if (!object.Body) {
      return NextResponse.json({ error: "Source design is empty." }, { status: 404 })
    }

    const bytes = await object.Body.transformToByteArray()
    if (PREVIEW_WIDTHS.has(requestedWidth)) {
      const preview = await resizePreview(bytes, requestedWidth)
      if (preview) {
        if (STORED_WIDTHS.has(requestedWidth)) {
          await uploadAutomationSource({
            key: thumbnailKey(jobId, requestedWidth),
            body: preview,
            contentType: "image/webp",
            sha256: "thumbnail",
          }).catch((error) => console.error("Could not store thumbnail:", error))
        }
        return webpResponse(preview, 3600)
      }
    }
    const responseBody = new Uint8Array(bytes.byteLength)
    responseBody.set(bytes)
    return new Response(responseBody.buffer, {
      headers: {
        "Content-Type": source.contentType || object.ContentType || "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    })
  } catch (error) {
    console.error("Unable to read automation source:", error)
    return NextResponse.json({ error: "Unable to load the source design." }, { status: 502 })
  }
}

/**
 * Reemplaza una imagen (A, B o C en sets) de un diseño pendiente de aprobar por
 * un archivo subido por el dueño. Multipart: campo `file`; ?slot=a|b|c.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string }> }
) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized

  const { jobId } = await context.params
  if (!/^[A-Za-z0-9-]{8,64}$/.test(jobId)) return NextResponse.json({ error: "Invalid design." }, { status: 400 })
  const slot = (new URL(request.url).searchParams.get("slot") || "a").toLowerCase()
  if (!/^[abc]$/.test(slot)) return NextResponse.json({ error: "Invalid image slot." }, { status: 400 })

  try {
    const formData = await request.formData()
    const file = formData.get("file")
    if (!(file instanceof File) || file.size === 0) {
      return NextResponse.json({ error: "Select the edited design file." }, { status: 400 })
    }
    const body = Buffer.from(await file.arrayBuffer())
    const result = await replaceDesignSource(jobId, slot, body)
    // Las miniaturas guardadas son de la imagen anterior: se rehacen en la próxima visita.
    await Promise.all([...STORED_WIDTHS].map((width) =>
      deleteAutomationSource(thumbnailKey(jobId, width)).catch(() => undefined)
    ))
    // PNG: la paleta del diseño cambió. Sin cambios del dueño → nueva propuesta;
    // con cambios → se conservan sus colores y solo se recalcula la paleta.
    const repository = new AutomationRepository()
    if (repository.getJob(jobId)?.productType === "png_designs") {
      const stored = getStoredPngSelection(repository, jobId)
      if (stored?.edited) {
        const palette = await designPalette(body).catch(() => stored.palette)
        storePngSelection(repository, jobId, { ...stored, palette, updatedAt: new Date().toISOString() })
      } else {
        clearPngSelection(repository, jobId)
      }
    }
    return NextResponse.json({ ok: true, ...result })
  } catch (error) {
    if (error instanceof DesignSubmissionError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    console.error("Source replacement failed:", error)
    return NextResponse.json({ error: error instanceof Error ? error.message : "Replacement failed." }, { status: 500 })
  }
}

// Sets: PUT { order: ["c", "a", "b"] } cambia qué imagen va en cada posición de los mockups.
export async function PUT(request: Request, context: { params: Promise<{ jobId: string }> }) {
  const unauthorized = await requireOwnerApi()
  if (unauthorized) return unauthorized
  const { jobId } = await context.params
  const body = await request.json().catch(() => null) as { order?: unknown } | null
  try {
    const result = reorderDesignSources(jobId, body?.order)
    // La vista previa (A | B | C) cambió: se regenera en la próxima visita.
    await Promise.all([...STORED_WIDTHS].map((width) => deleteAutomationSource(thumbnailKey(jobId, width)).catch(() => {})))
    return NextResponse.json({ ok: true, ...result })
  } catch (error) {
    if (error instanceof DesignSubmissionError) return NextResponse.json({ error: error.message }, { status: 400 })
    const message = error instanceof Error ? error.message : "Could not reorder the images."
    return NextResponse.json({ error: message }, { status: 409 })
  }
}
