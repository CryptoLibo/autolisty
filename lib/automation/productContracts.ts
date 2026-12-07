import type { ProductType } from "../products"

export type ProductionProductContract = {
  productType: ProductType
  label: string
  localFolderName: string
  source: {
    minFiles: number
    maxFiles: number
    // Slots de las fuentes en orden (A, B, C...). Los individuales usan solo "source:primary".
    slotKeys: readonly string[]
    acceptedMimeTypes: readonly string[]
    promptRequired: true
  }
  listing: {
    generatedImageSlots: readonly number[]
    fixedImageSlots: readonly number[]
    videoSlot: number
    videoRequired: boolean
    pinterestImageCount: number
    // Archivo 12.jpg = "Artwork Preview" (vista previa plana del entregable, política de Etsy).
    previewSlot: number
    // Orden de las fotos en Etsy (el video va aparte): la vista previa es la segunda foto,
    // justo después de la portada, y el resto mantiene su orden.
    etsyImageOrder: readonly number[]
    // Imagen del diseño que ve la IA del SEO. Sin valor: el primer entregable (individuales).
    seoImageSlot?: number
  }
  delivery: {
    mode: "pdf" | "direct"
    requiredFieldIds: readonly string[]
  }
}

const WALL_ART_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const
const PREVIEW_SLOT = 12
const GENERATED_IMAGE_SLOTS = [1, 3, 4, 6, 7, 9, 10, PREVIEW_SLOT] as const
const FIXED_IMAGE_SLOTS = [5, 8, 11] as const

const SINGLE_SOURCE_SLOTS = ["source:primary"] as const
// Nursery Bundles: A, B, C. El diseño A conserva "source:primary" (miniatura, duplicados).
export const BUNDLE_SOURCE_SLOTS = ["source:primary", "source:b", "source:c"] as const

/** Letra (A, B, C) de cada slot de fuente, para nombres de archivo. */
export function sourceSlotLetter(slotKey: string) {
  const index = BUNDLE_SOURCE_SLOTS.indexOf(slotKey as (typeof BUNDLE_SOURCE_SLOTS)[number])
  return index >= 0 ? String.fromCharCode(65 + index) : "A"
}

/** Slot de la copia permanente de cada fuente. */
export function originalSlotFor(sourceSlotKey: string) {
  return sourceSlotKey === "source:primary" ? "original:primary" : sourceSlotKey.replace(/^source:/, "original:")
}

// Orden en Etsy del bundle: portada, vista previa, set, descuentos, A, B, C,
// qué recibes, set, guía de tamaños, set, por qué elegirnos (+ vídeo aparte).
const NURSERY_BUNDLE_LISTING = {
  generatedImageSlots: [1, 3, 4, 6, 7, 9, 10, PREVIEW_SLOT],
  fixedImageSlots: [5, 8, 11, 13],
  videoSlot: 2,
  videoRequired: false,
  pinterestImageCount: 3,
  previewSlot: PREVIEW_SLOT,
  etsyImageOrder: [1, PREVIEW_SLOT, 3, 5, 4, 6, 7, 13, 9, 8, 10, 11],
  seoImageSlot: PREVIEW_SLOT,
} as const

const WALL_ART_LISTING = {
  generatedImageSlots: GENERATED_IMAGE_SLOTS,
  fixedImageSlots: FIXED_IMAGE_SLOTS,
  videoSlot: 2,
  videoRequired: false,
  pinterestImageCount: 3,
  previewSlot: PREVIEW_SLOT,
  etsyImageOrder: [1, PREVIEW_SLOT, 3, 4, 5, 6, 7, 8, 9, 10, 11],
} as const

export const PRODUCTION_PRODUCT_CONTRACTS: Record<
  ProductType,
  ProductionProductContract
> = {
  frame_tv_art: {
    productType: "frame_tv_art",
    label: "Frame TV Art",
    localFolderName: "Frame TV Art",
    source: {
      minFiles: 1,
      maxFiles: 1,
      slotKeys: SINGLE_SOURCE_SLOTS,
      acceptedMimeTypes: WALL_ART_IMAGE_MIME_TYPES,
      promptRequired: true,
    },
    listing: WALL_ART_LISTING,
    delivery: { mode: "pdf", requiredFieldIds: ["design", "instructions"] },
  },
  vertical_wall_art: {
    productType: "vertical_wall_art",
    label: "Vertical Wall Art",
    localFolderName: "Vertical Wall Art",
    source: {
      minFiles: 1,
      maxFiles: 1,
      slotKeys: SINGLE_SOURCE_SLOTS,
      acceptedMimeTypes: WALL_ART_IMAGE_MIME_TYPES,
      promptRequired: true,
    },
    listing: WALL_ART_LISTING,
    delivery: {
      mode: "pdf",
      requiredFieldIds: ["ratio_2_3", "ratio_3_4", "ratio_4_5", "ratio_11_14", "ratio_iso"],
    },
  },
  horizontal_wall_art: {
    productType: "horizontal_wall_art",
    label: "Horizontal Wall Art",
    localFolderName: "Horizontal Wall Art",
    source: {
      minFiles: 1,
      maxFiles: 1,
      slotKeys: SINGLE_SOURCE_SLOTS,
      acceptedMimeTypes: WALL_ART_IMAGE_MIME_TYPES,
      promptRequired: true,
    },
    listing: WALL_ART_LISTING,
    delivery: {
      mode: "pdf",
      requiredFieldIds: ["ratio_3_2", "ratio_4_3", "ratio_5_4", "ratio_14_11", "ratio_iso"],
    },
  },
  nursery_wall_art: {
    productType: "nursery_wall_art",
    label: "Nursery Wall Art",
    localFolderName: "Nursery Wall Art",
    source: {
      minFiles: 1,
      maxFiles: 1,
      slotKeys: SINGLE_SOURCE_SLOTS,
      acceptedMimeTypes: WALL_ART_IMAGE_MIME_TYPES,
      promptRequired: true,
    },
    listing: WALL_ART_LISTING,
    delivery: {
      mode: "pdf",
      requiredFieldIds: ["ratio_2_3", "ratio_3_4", "ratio_4_5", "ratio_11_14", "ratio_iso"],
    },
  },
  nursery_bundle: {
    productType: "nursery_bundle",
    label: "Nursery Bundles",
    localFolderName: "Nursery Bundles",
    source: {
      minFiles: 3,
      maxFiles: 3,
      slotKeys: BUNDLE_SOURCE_SLOTS,
      acceptedMimeTypes: WALL_ART_IMAGE_MIME_TYPES,
      promptRequired: true,
    },
    listing: NURSERY_BUNDLE_LISTING,
    delivery: {
      mode: "pdf",
      requiredFieldIds: ["design_1", "design_2", "design_3", "preview_1", "preview_2", "preview_3"],
    },
  },
  png_designs: {
    productType: "png_designs",
    label: "PNG Designs",
    localFolderName: "PNG Designs",
    source: {
      minFiles: 1,
      maxFiles: 1,
      slotKeys: SINGLE_SOURCE_SLOTS,
      acceptedMimeTypes: ["image/png"],
      promptRequired: true,
    },
    listing: {
      ...WALL_ART_LISTING,
      videoRequired: false,
    },
    delivery: { mode: "direct", requiredFieldIds: ["design"] },
  },
}

export function getProductionProductContract(productType: ProductType) {
  return PRODUCTION_PRODUCT_CONTRACTS[productType]
}
