import { describe, expect, it } from "vitest"
import {
  hiddenShare,
  withNamedColors,
  parsePngCatalog,
  proposePngSelection,
  validatePngSelection,
  type PngCatalog,
} from "./pngSelection"

const sha = (n: number) => n.toString(16).padStart(64, "0")
const COLORS: Array<[string, [number, number, number]]> = [
  ["Black", [20, 20, 20]], ["White", [245, 245, 245]], ["Navy", [30, 40, 80]], ["Red", [190, 30, 40]],
  ["Sand", [220, 200, 160]], ["Forest", [30, 70, 40]], ["Pink", [240, 180, 200]], ["Ash", [200, 200, 200]],
  ["Maroon", [90, 20, 30]], ["Royal", [40, 70, 170]], ["Gold", [230, 170, 40]], ["Charcoal", [60, 60, 60]],
  ["Mint", [170, 230, 200]], ["Orange", [230, 110, 30]], ["Purple", [90, 50, 130]],
]
let counter = 0
const group = (id: string, category: string) => ({
  id, name: id.split("/")[1], category,
  items: COLORS.map(([color, rgb]) => ({ color, sha: sha(++counter), rgb })),
})

function catalog(): PngCatalog {
  const groups = [
    group("Flat/Principal", "Flat"), group("Flat/A", "Flat"), group("Flat/B", "Flat"), group("Flat/Grid", "Flat"),
    group("Model/A", "Model"), group("Model/B", "Model"), group("Model/Lifestyle", "Model"),
    group("Pines/A", "Pines"), group("Pines/B", "Pines"), group("Pines/C", "Pines"),
  ]
  const parsed = parsePngCatalog({
    hash: sha(999),
    groups,
    roles: {
      principal: ["Flat/Principal"],
      "flat-1": ["Flat/A", "Flat/B"], "flat-2": ["Flat/A", "Flat/B"],
      "model-1": ["Model/A", "Model/B"], "model-2": ["Model/A", "Model/B"],
      lifestyle: ["Model/Lifestyle"], grid: ["Flat/Grid"],
      "pin-1": ["Pines/A", "Pines/B", "Pines/C"], "pin-2": ["Pines/A", "Pines/B", "Pines/C"], "pin-3": ["Pines/A", "Pines/B", "Pines/C"],
    },
  })
  return { ...parsed, syncedAt: "2026-12-11T00:00:00.000Z" }
}

describe("PNG shirt colors", () => {
  it("measures how much of a design disappears on a shirt", () => {
    const blackDesign: Array<[number, number, number, number]> = [[15, 15, 15, 1]]
    expect(hiddenShare(blackDesign, [20, 20, 20])).toBe(1)
    expect(hiddenShare(blackDesign, [245, 245, 245])).toBe(0)
  })

  it("proposes a valid selection that avoids low-contrast colors", () => {
    const data = catalog()
    const blackDesign: Array<[number, number, number, number]> = [[15, 15, 15, 1]]
    for (let run = 0; run < 25; run += 1) {
      const selection = proposePngSelection(data, blackDesign)
      expect(validatePngSelection(data, selection)).toEqual([])
      // El grid toma 9 de los colores que quedan (con 15 colores de prueba no hay margen).
      const picked = Object.entries(selection.roles).flatMap(([role, value]) => role === "grid" ? [] : ["color" in value ? value.color : ""])
      expect(picked).not.toContain("Black")
      expect(picked).not.toContain("Charcoal")
    }
  })

  it("rejects repeated colors, wrong grid size and grid sharing a flat group", () => {
    const data = catalog()
    const selection = proposePngSelection(data, [])
    const repeated = structuredClone(selection)
    repeated.roles["model-1"].color = repeated.roles.principal.color
    expect(validatePngSelection(data, repeated).join(" ")).toMatch(/ya se usa/)

    const shortGrid = structuredClone(selection)
    shortGrid.roles.grid.colors = shortGrid.roles.grid.colors.slice(0, 8)
    expect(validatePngSelection(data, shortGrid).join(" ")).toMatch(/exactamente 9/)

    const unknown = structuredClone(selection)
    unknown.roles["pin-2"] = { groupId: "Pines/A", color: "Neon" }
    expect(validatePngSelection(data, unknown).join(" ")).toMatch(/Pin 2/)
  })

  it("lets pins reuse listing colors but not each other's", () => {
    const data = catalog()
    const selection = proposePngSelection(data, [])
    const ok = structuredClone(selection)
    ok.roles["pin-1"].color = ok.roles.principal.color
    ok.roles["pin-2"].color = ok.roles["pin-1"].color === "White" ? "Navy" : "White"
    ok.roles["pin-3"].color = ok.roles["pin-1"].color === "Gold" || ok.roles["pin-2"].color === "Gold" ? "Mint" : "Gold"
    expect(validatePngSelection(data, ok)).toEqual([])
    const clash = structuredClone(ok)
    clash.roles["pin-3"].color = clash.roles["pin-1"].color
    expect(validatePngSelection(data, clash).join(" ")).toMatch(/Pin 3/)
  })

  it("uses the color name instead of the measured photo color", () => {
    const data = catalog()
    const greenWhite = { ...data, groups: [{ ...data.groups[0], items: [{ color: "White", sha: sha(1), rgb: [120, 160, 90] as [number, number, number] }, { color: "Heather Navy", sha: sha(2), rgb: [90, 160, 90] as [number, number, number] }, { color: "Zorblax", sha: sha(3), rgb: [1, 2, 3] as [number, number, number] }] }] }
    const [white, heatherNavy, unknown] = withNamedColors(greenWhite).groups[0].items
    expect(white.rgb[0]).toBeGreaterThan(240)
    expect(white.named).toBe(true)
    expect(heatherNavy.rgb[2]).toBeGreaterThan(heatherNavy.rgb[0])
    expect(unknown).toMatchObject({ rgb: [1, 2, 3], named: false })
  })
})
