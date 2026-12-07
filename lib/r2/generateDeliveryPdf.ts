import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFString, rgb } from "pdf-lib"
import { signedDownloadUrl } from "./downloadSignature"
import fs from "fs"
import path from "path"
import { ProductType } from "@/lib/products"

function createLinkAnnotation(
  pdfDoc: PDFDocument,
  rect: [number, number, number, number],
  url: string
) {
  return pdfDoc.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Link"),
    Rect: PDFArray.withContext(pdfDoc.context),
    Border: pdfDoc.context.obj([0, 0, 0]),
    F: PDFNumber.of(4),
    H: PDFName.of("I"),
    A: pdfDoc.context.obj({
      Type: PDFName.of("Action"),
      S: PDFName.of("URI"),
      URI: PDFString.of(url),
    }),
  })
}

function setAnnotationRect(annotation: any, rect: [number, number, number, number], pdfDoc: PDFDocument) {
  const rectArray = PDFArray.withContext(pdfDoc.context)

  for (const value of rect) {
    rectArray.push(PDFNumber.of(value))
  }

  annotation.set(PDFName.of("Rect"), rectArray)
}

type DeliveryLayout = {
  templateFile: string
  links: Array<{
    rect: [number, number, number, number]
    url: (listingId: string) => string
  }>
  // Sets: miniatura de cada diseño encima de su botón (x, y = esquina inferior izquierda, en pt).
  thumbnails?: Array<{ x: number; y: number; width: number; height: number; url: (listingId: string) => string }>
}

export type DeliveryPdfAssets = {
  /** JPG de cada diseño, en el orden de las miniaturas del layout (Nursery Bundles). */
  thumbnails?: Uint8Array[]
}

// Nursery Bundles (plantilla de Canva A4, 595.5 × 842.25 pt): 3 botones en V y, encima
// de cada uno, la miniatura 4:5 del diseño con borde negro de 1.5 pt y sombra dorada.
const bundleZipUrl = (design: number) => (listingId: string) =>
  `https://download.autolisty.com/bundle/${design}/${listingId}`
const NURSERY_BUNDLE_THUMB = { width: 136, height: 170 }
const THUMBNAIL_BORDER = 1.5
const THUMBNAIL_SHADOW_OFFSET = 4
const THUMBNAIL_SHADOW_COLOR = rgb(216 / 255, 169 / 255, 58 / 255)

const verticalWallArtLinks: DeliveryLayout["links"] = [
  {
    rect: [42, 350, 196, 392],
    url: (listingId) => `https://download.autolisty.com/printable/2-3/${listingId}`,
  },
  {
    rect: [362, 350, 516, 392],
    url: (listingId) => `https://download.autolisty.com/printable/3-4/${listingId}`,
  },
  {
    rect: [160, 257, 389, 301],
    url: (listingId) => `https://download.autolisty.com/printable/4-5/${listingId}`,
  },
  {
    rect: [41, 151, 198, 194],
    url: (listingId) => `https://download.autolisty.com/printable/11-14/${listingId}`,
  },
  {
    rect: [377, 151, 534, 194],
    url: (listingId) => `https://download.autolisty.com/printable/iso/${listingId}`,
  },
]

const horizontalWallArtLinks: DeliveryLayout["links"] = [
  {
    rect: [42, 350, 196, 392],
    url: (listingId) => `https://download.autolisty.com/printable/3-2/${listingId}`,
  },
  {
    rect: [362, 350, 516, 392],
    url: (listingId) => `https://download.autolisty.com/printable/4-3/${listingId}`,
  },
  {
    rect: [160, 257, 389, 301],
    url: (listingId) => `https://download.autolisty.com/printable/5-4/${listingId}`,
  },
  {
    rect: [41, 151, 198, 194],
    url: (listingId) => `https://download.autolisty.com/printable/14-11/${listingId}`,
  },
  {
    rect: [377, 151, 534, 194],
    url: (listingId) => `https://download.autolisty.com/printable/7-5-iso/${listingId}`,
  },
]

const DELIVERY_LAYOUTS: Partial<Record<ProductType, DeliveryLayout>> = {
  frame_tv_art: {
    templateFile: "frame_tv_delivery.pdf",
    links: [
      {
        rect: [140, 330, 460, 430],
        url: (listingId) => `https://download.autolisty.com/artwork/${listingId}`,
      },
      {
        rect: [140, 135, 460, 240],
        url: (listingId) => `https://download.autolisty.com/instructions/${listingId}`,
      },
    ],
  },
  vertical_wall_art: {
    templateFile: "print_art_delivery.pdf",
    links: verticalWallArtLinks,
  },
  horizontal_wall_art: {
    templateFile: "horizontal_art_delivery.pdf",
    links: horizontalWallArtLinks,
  },
  nursery_wall_art: {
    templateFile: "print_art_delivery.pdf",
    links: verticalWallArtLinks,
  },
  nursery_bundle: {
    templateFile: "nursery_bundle_delivery.pdf",
    links: [
      { rect: [21.6, 198.3, 186.5, 245.4], url: bundleZipUrl(1) },
      { rect: [214.7, 119.8, 379.6, 166.9], url: bundleZipUrl(2) },
      { rect: [412.9, 198.3, 577.9, 245.4], url: bundleZipUrl(3) },
    ],
    thumbnails: [
      { x: 31, y: 259.4, ...NURSERY_BUNDLE_THUMB, url: bundleZipUrl(1) },
      { x: 224.2, y: 181, ...NURSERY_BUNDLE_THUMB, url: bundleZipUrl(2) },
      { x: 422.4, y: 259.4, ...NURSERY_BUNDLE_THUMB, url: bundleZipUrl(3) },
    ],
  },
}

/** El PDF de este producto lleva miniaturas de los diseños (hay que pasarlas). */
export function deliveryPdfThumbnailCount(productType: ProductType) {
  return DELIVERY_LAYOUTS[productType]?.thumbnails?.length ?? 0
}

export async function generateDeliveryPdf(productType: ProductType, listingId: string, assets: DeliveryPdfAssets = {}) {
  const delivery = DELIVERY_LAYOUTS[productType]
  if (!delivery) {
    throw new Error(`Unsupported product type for delivery PDF: ${productType}`)
  }

  const templatePath = path.join(process.cwd(), "templates", delivery.templateFile)
  const templateBytes = fs.readFileSync(templatePath)

  const pdfDoc = await PDFDocument.load(templateBytes)
  const page = pdfDoc.getPages()[0]

  const thumbnailLinks: DeliveryLayout["links"] = []
  if (delivery.thumbnails?.length) {
    const images = assets.thumbnails || []
    if (images.length !== delivery.thumbnails.length) {
      throw new Error(`The ${productType} delivery PDF needs ${delivery.thumbnails.length} design thumbnails (got ${images.length}).`)
    }
    for (const [index, slot] of delivery.thumbnails.entries()) {
      const image = await pdfDoc.embedJpg(images[index])
      page.drawRectangle({
        x: slot.x + THUMBNAIL_SHADOW_OFFSET,
        y: slot.y - THUMBNAIL_SHADOW_OFFSET,
        width: slot.width,
        height: slot.height,
        color: THUMBNAIL_SHADOW_COLOR,
      })
      page.drawImage(image, { x: slot.x, y: slot.y, width: slot.width, height: slot.height })
      page.drawRectangle({
        x: slot.x,
        y: slot.y,
        width: slot.width,
        height: slot.height,
        borderColor: rgb(0, 0, 0),
        borderWidth: THUMBNAIL_BORDER,
      })
      // La miniatura también descarga su diseño.
      thumbnailLinks.push({ rect: [slot.x, slot.y, slot.x + slot.width, slot.y + slot.height], url: slot.url })
    }
  }

  const existingAnnots = page.node.Annots()
  const annotationRefs = [...delivery.links, ...thumbnailLinks].map((link) => {
    const annotation = createLinkAnnotation(pdfDoc, link.rect, signedDownloadUrl(link.url(listingId), listingId))
    setAnnotationRect(annotation, link.rect, pdfDoc)
    return pdfDoc.context.register(annotation)
  })

  if (existingAnnots) {
    for (const annotationRef of annotationRefs) {
      existingAnnots.push(annotationRef)
    }
  } else {
    const annots = pdfDoc.context.obj(annotationRefs)
    page.node.set(PDFName.of("Annots"), annots)
  }

  return await pdfDoc.save()
}

/**
 * Miniaturas de los diseños guardadas en R2 por Automaty (deliverables/<código>/preview-N.jpg).
 * Vacío si el producto no las usa.
 */
export async function loadDeliveryPdfAssets(
  productType: ProductType,
  listingId: string,
  readObject: (key: string) => Promise<{ fileBuffer: Buffer }>
): Promise<DeliveryPdfAssets> {
  const count = deliveryPdfThumbnailCount(productType)
  if (!count) return {}
  const thumbnails = await Promise.all(
    Array.from({ length: count }, async (_item, index) =>
      new Uint8Array((await readObject(`deliverables/${listingId}/preview-${index + 1}.jpg`)).fileBuffer)
    )
  )
  return { thumbnails }
}
