// Sets (Nursery Bundles): opciones que Automaty pasa a Autobuildy con cada trabajo.

/** Color de fondo común del set (#RRGGBB), guardado en el brief al enviarlo; null si no lo hay. */
export function bundleOptions(briefJson: string | null) {
  try {
    const brief = briefJson ? JSON.parse(briefJson) as { sharedBackground?: unknown } : null
    const color = typeof brief?.sharedBackground === "string" && /^#[0-9a-f]{6}$/i.test(brief.sharedBackground)
      ? brief.sharedBackground.toUpperCase()
      : null
    return { sharedBackground: color }
  } catch {
    return { sharedBackground: null }
  }
}
