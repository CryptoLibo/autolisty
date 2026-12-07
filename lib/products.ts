export type ProductType =
  | "frame_tv_art"
  | "vertical_wall_art"
  | "horizontal_wall_art"
  | "nursery_wall_art"
  | "png_designs"
  | "nursery_bundle"

export type DeliveryField = {
  id: string
  label: string
  accept: string
  filenameBase: string
  fallbackExtension?: string
}

export const VERTICAL_WALL_ART_FIELDS: DeliveryField[] = [
  {
    id: "ratio_2_3",
    label: "2:3 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-2-3",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_3_4",
    label: "3:4 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-3-4",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_4_5",
    label: "4:5 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-4-5",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_11_14",
    label: "11:14 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-11-14",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_iso",
    label: "ISO size file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-iso",
    fallbackExtension: "jpg",
  },
]

export const HORIZONTAL_WALL_ART_FIELDS: DeliveryField[] = [
  {
    id: "ratio_3_2",
    label: "3:2 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-3-2",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_4_3",
    label: "4:3 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-4-3",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_5_4",
    label: "5:4 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-5-4",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_14_11",
    label: "14:11 ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-14-11",
    fallbackExtension: "jpg",
  },
  {
    id: "ratio_iso",
    label: "7:5 ISO ratio file",
    accept: "image/png,image/jpeg,image/webp",
    filenameBase: "ratio-7-5-iso",
    fallbackExtension: "jpg",
  },
]

// Nursery Bundles: un ZIP por diseño (los 5 tamaños) y una miniatura de cada diseño
// que Autolisty dibuja sobre su botón en el PDF de entrega.
export const NURSERY_BUNDLE_SIZE = 3

export const NURSERY_BUNDLE_FIELDS: DeliveryField[] = [
  ...Array.from({ length: NURSERY_BUNDLE_SIZE }, (_item, index): DeliveryField => ({
    id: `design_${index + 1}`,
    label: `Design ${index + 1} ZIP (5 sizes)`,
    accept: "application/zip",
    filenameBase: `Nursery-Print-${index + 1}.zip`,
  })),
  ...Array.from({ length: NURSERY_BUNDLE_SIZE }, (_item, index): DeliveryField => ({
    id: `preview_${index + 1}`,
    label: `Design ${index + 1} thumbnail`,
    accept: "image/jpeg",
    filenameBase: `preview-${index + 1}`,
    fallbackExtension: "jpg",
  })),
]

export const PRODUCT_OPTIONS: Array<{
  value: ProductType
  label: string
  delivery: {
    mode: "pdf" | "direct"
    summary: string
    buttonLabel: string
    templateFile: string
    fields: DeliveryField[]
  }
}> = [
  {
    value: "frame_tv_art",
    label: "Frame TV Art (Digital)",
    delivery: {
      mode: "pdf",
      summary: "Upload the final artwork and instructions PDF to generate the customer delivery PDF.",
      buttonLabel: "Generate Delivery PDF",
      templateFile: "frame_tv_delivery.pdf",
      fields: [
        {
          id: "design",
          label: "Final design file",
          accept: "image/png,image/jpeg,image/webp",
          filenameBase: "design",
          fallbackExtension: "jpg",
        },
        {
          id: "instructions",
          label: "Instructions PDF",
          accept: "application/pdf",
          filenameBase: "instructions.pdf",
        },
      ],
    },
  },
  {
    value: "vertical_wall_art",
    label: "Vertical Wall Art",
    delivery: {
      mode: "pdf",
      summary:
        "Upload the 5 vertical ratio files. The final PDF will link each button to the matching ratio download.",
      buttonLabel: "Generate Vertical Delivery PDF",
      templateFile: "print_art_delivery.pdf",
      fields: VERTICAL_WALL_ART_FIELDS,
    },
  },
  {
    value: "horizontal_wall_art",
    label: "Horizontal Wall Art",
    delivery: {
      mode: "pdf",
      summary:
        "Upload the 5 horizontal ratio files. The final PDF will link each button to the matching ratio download.",
      buttonLabel: "Generate Horizontal Delivery PDF",
      templateFile: "horizontal_art_delivery.pdf",
      fields: HORIZONTAL_WALL_ART_FIELDS,
    },
  },
  {
    value: "nursery_wall_art",
    label: "Nursery Wall Art",
    delivery: {
      mode: "pdf",
      summary:
        "Upload the 5 nursery ratio files. Nursery uses the same vertical delivery structure with nursery-focused artwork and mockups.",
      buttonLabel: "Generate Nursery Delivery PDF",
      templateFile: "print_art_delivery.pdf",
      fields: VERTICAL_WALL_ART_FIELDS,
    },
  },
  {
    value: "nursery_bundle",
    label: "Nursery Bundles",
    delivery: {
      mode: "pdf",
      summary:
        "Set of 3 nursery designs. Each PDF button downloads one design as a ZIP with its 5 sizes; the design thumbnail is drawn above its button.",
      buttonLabel: "Generate Nursery Bundle PDF",
      templateFile: "nursery_bundle_delivery.pdf",
      fields: NURSERY_BUNDLE_FIELDS,
    },
  },
  {
    value: "png_designs",
    label: "PNG Designs",
    delivery: {
      mode: "direct",
      summary:
        "Upload the final transparent PNG. Autolisty stores it in R2 and sends the same file directly to Etsy.",
      buttonLabel: "Prepare PNG Delivery",
      templateFile: "",
      fields: [
        {
          id: "design",
          label: "Final transparent PNG",
          accept: "image/png",
          filenameBase: "Design",
          fallbackExtension: "png",
        },
      ],
    },
  },
]

// Prompt Lab genera diseños sueltos: los sets (bundles) no aparecen aquí.
export const PROMPT_LAB_PRODUCT_OPTIONS: Array<{
  value: ProductType
  label: string
}> = [
  ...PRODUCT_OPTIONS.filter(({ value }) => value !== "nursery_bundle").map(({ value, label }) => ({ value, label })),
]

export function normalizeProductType(value: unknown): ProductType {
  if (value === "printable_wall_art") return "vertical_wall_art"
  if (
    value === "frame_tv_art" ||
    value === "vertical_wall_art" ||
    value === "horizontal_wall_art" ||
    value === "nursery_wall_art" ||
    value === "png_designs" ||
    value === "nursery_bundle"
  ) {
    return value
  }

  return "frame_tv_art"
}

export function isRatioWallArtProduct(productType: ProductType) {
  return (
    productType === "vertical_wall_art" ||
    productType === "horizontal_wall_art" ||
    productType === "nursery_wall_art"
  )
}

export function isHorizontalWallArtProduct(productType: ProductType) {
  return productType === "horizontal_wall_art"
}

/** Productos de varios diseños por listing (sets). */
export function isBundleProduct(productType: ProductType) {
  return productType === "nursery_bundle"
}

/** Productos que solo entran por la cola automática (no por Listing/Scale manual). */
export function isAutomationOnlyProduct(productType: ProductType) {
  return isBundleProduct(productType)
}

export function usesDirectDelivery(productType: ProductType) {
  return getProductOption(productType).delivery.mode === "direct"
}

export function getProductOption(productType: ProductType) {
  return PRODUCT_OPTIONS.find((product) => product.value === productType) || PRODUCT_OPTIONS[0]
}
