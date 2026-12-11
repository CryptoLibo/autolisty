// Color real de una camiseta a partir de su nombre (Gildan, Bella+Canvas,
// Comfort Colors, Next Level…). La miniatura del mockup lleva diseño y fondo,
// así que el color medido en la foto puede salir muy lejos del real; el nombre
// es más fiel. Solo si el nombre no se reconoce se usa el color medido.

type Rgb = [number, number, number]

const hex = (value: string): Rgb => [
  parseInt(value.slice(1, 3), 16),
  parseInt(value.slice(3, 5), 16),
  parseInt(value.slice(5, 7), 16),
]

const SHIRT_COLORS: Record<string, string> = {
  // Básicos
  white: "#F7F7F5", black: "#1A1A1A", navy: "#1F2A44", red: "#B8202E", royal: "#2B4DA0",
  royalblue: "#2B4DA0", blue: "#2E5FA8", green: "#2E7D32", yellow: "#F2D33C", orange: "#E8682A",
  purple: "#5B2C83", pink: "#F2A7C0", brown: "#5A3B2A", grey: "#9A9A9A", gray: "#9A9A9A",
  // Grises y neutros
  ash: "#D9D9D6", ashgrey: "#D9D9D6", sportgrey: "#9E9EA0", athleticheather: "#A7A9AC",
  heathergrey: "#A7A9AC", heathergray: "#A7A9AC", lightgrey: "#C8C8C8", lightgray: "#C8C8C8",
  darkgrey: "#555555", darkgray: "#555555", charcoal: "#4A4A4C", darkheather: "#4B4D52",
  darkgreyheather: "#4B4D52", asphalt: "#4F5154", graphite: "#5A5A5C", graphiteheather: "#6B6C6E",
  pepper: "#5B5A57", granite: "#7D7E7F", smoke: "#6E6F71", silver: "#C9CACB", stone: "#BDB6A8",
  steel: "#7F8A93", steelblue: "#4D6A85", deepheather: "#8E8F91", heatherdeep: "#8E8F91",
  greyheather: "#A7A9AC", grayheather: "#A7A9AC", lightheather: "#C9C9C9", oxford: "#8C8C8C",
  // Blancos y cremas
  natural: "#EFE8D8", cream: "#F1E7CF", ivory: "#F3ECD9", vintagewhite: "#F2EEE3", offwhite: "#F2EEE3",
  bone: "#E8DFCC", heatherdust: "#E3D6C3", dust: "#E3D6C3", oat: "#E2D5BE", oatmeal: "#E2D5BE",
  sand: "#D9C7A3", tan: "#C9AE85", khaki: "#B7A57A", beige: "#D8C7A9", butter: "#F4E3A1",
  // Azules
  lightblue: "#A9C6E3", babyblue: "#B5D1EC", carolinablue: "#82B1DE", skyblue: "#8EC5E8",
  sky: "#8EC5E8", indigo: "#3A4D7A", denim: "#4B6789", bluejean: "#6683A3", chambray: "#A8BBD0",
  icedblue: "#BFD7E8", lagoonblue: "#7FC4CF", flo: "#5FB3D9", heathernavy: "#3A4560",
  heatherroyal: "#4A68B0", trueroyal: "#2B4DA0", heatherblue: "#6C8EBF", heathertrueroyal: "#4A68B0",
  midnight: "#1E2537", midnightnavy: "#1E2537", truenavy: "#1F2A44", teal: "#1F7A80", aqua: "#5FC6C9",
  turquoise: "#3DB7C1", sapphire: "#1F6FA6", cobalt: "#2C4C9E", periwinkle: "#9CA7D9", slate: "#6F7F8F",
  bluespruce: "#3E5D5A", ocean: "#2F6F8F", oceanblue: "#2F6F8F", mysticblue: "#8FA8C4",
  // Verdes
  forest: "#24402E", forestgreen: "#24402E", kellygreen: "#1E8C4A", kelly: "#1E8C4A",
  irishgreen: "#1E9A50", military: "#4B5320", militarygreen: "#4B5320", olive: "#5E6B3A",
  armygreen: "#4F5A35", army: "#4F5A35", sage: "#A9B79A", mint: "#B8E2CC", seafoam: "#9FD3C1",
  lime: "#9CCB3B", limegreen: "#9CCB3B", hunter: "#2D4A33", huntergreen: "#2D4A33", moss: "#6B7A45",
  emerald: "#1F7A55", jade: "#3F9C7A", heathergreen: "#5E8C6A", heatherforest: "#3A5444",
  heatherkelly: "#3F9C62", heathermint: "#B9DCC9", lightgreen: "#A6D8A0", darkgreen: "#1E3A28",
  hemp: "#8C8A60", grass: "#5E8C3A", eucalyptus: "#8FAF9C", spruce: "#2F4A42",
  // Rojos, rosas y morados
  cardinal: "#8A1F2D", cardinalred: "#8A1F2D", maroon: "#5A1E2A", burgundy: "#5E1E2C",
  cherryred: "#B5172F", cherry: "#B5172F", crimson: "#A51C30", brick: "#9C3B2E", rust: "#A2482B",
  terracotta: "#B8613F", coral: "#F27E6A", watermelon: "#E05A6B", berry: "#9C2C5A", raspberry: "#B33A6A",
  heliconia: "#E0428E", azalea: "#F07DB4", lightpink: "#F6C9D6", babypink: "#F6C9D6", blossom: "#F4B7C9",
  peony: "#E58AA8", heatherpink: "#E7A8BF", dustyrose: "#C9928F", mauve: "#B28A96", blush: "#EFC3BF",
  heathermauve: "#B9939C", lavender: "#C3B1DD", lilac: "#C8A9D6", orchid: "#B57EC0", violet: "#7A4FA0",
  heatherpurple: "#7A5C99", eggplant: "#3F2A44", wine: "#5A1F33", heatherred: "#C0444E", heathermaroon: "#6B3240",
  heathercardinal: "#94394A", redheather: "#C0444E",
  // Amarillos, naranjas y marrones
  gold: "#E5A823", gold2: "#E5A823", daisy: "#F7D84E", mustard: "#D4A72C", mustardyellow: "#D4A72C",
  banana: "#F5E08E", lemon: "#F6E26A", lightyellow: "#F6E8A0", sunset: "#F08A3A", tangerine: "#F07A2A",
  burntorange: "#C25A28", peach: "#F6C3A1", apricot: "#F2B48C", camel: "#B88A5A", chocolate: "#4A2F25",
  darkchocolate: "#3E2A22", espresso: "#3B2A24", mocha: "#7A5A47", toast: "#B9814E", yam: "#C46A3A",
  pumpkin: "#D6672A", heathermustard: "#D1A94A", heatherorange: "#E58A4E", brownsavana: "#7A6650",
  // Comfort Colors y garment dyed
  bay: "#B9C1A9", blueagave: "#7FA0A2", bluejeanCC: "#6683A3", chalkymint: "#A7D8C7", crunchberry: "#E77AA0",
  granitecc: "#7D7E7F", grape: "#5D4A7A", graphitecc: "#5A5A5C", ice: "#D7E5EA", islandgreen: "#3FA89A",
  islandreed: "#9DA77F", lagoon: "#7FC4CF", lightgreencc: "#A9C79E", melon: "#F2A07B", neonpink: "#FF5FA2",
  orchidcc: "#C8A1C9", paprika: "#B6452F", seafoamcc: "#9FD3C1", terracottacc: "#B8613F", violetcc: "#8E7BB5",
  washeddenim: "#7E95AE", watermeloncc: "#E05A6B", yellowcc: "#F2D46A", butterbcc: "#F4E3A1", bluespruceCC: "#3E5D5A",
}

const COLOR_INDEX = new Map(Object.entries(SHIRT_COLORS).map(([name, value]) => [name.toLowerCase(), hex(value)]))

const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "")

/** Color de la camiseta por su nombre; null si no se reconoce. */
export function shirtColorFromName(name: string): Rgb | null {
  const key = normalize(name)
  if (!key) return null
  const direct = COLOR_INDEX.get(key)
  if (direct) return direct
  // «Heather X», «Vintage X», «Garment Dyed X», «Solid X Triblend»…: se busca el
  // color base y, si era «heather», se mezcla un poco con gris.
  const words = name.toLowerCase().split(/[^a-z]+/).filter(Boolean)
  const filler = new Set(["vintage", "garment", "dyed", "solid", "triblend", "tri", "blend", "cvc", "premium", "soft", "washed", "classic", "the", "tee", "shirt", "t"])
  const heather = words.includes("heather") || words.includes("htr")
  const core = words.filter((word) => !filler.has(word) && word !== "heather" && word !== "htr")
  for (let size = core.length; size >= 1; size -= 1) {
    for (let start = 0; start + size <= core.length; start += 1) {
      const candidate = COLOR_INDEX.get(core.slice(start, start + size).join(""))
      if (candidate) {
        return heather
          ? candidate.map((channel) => Math.round(channel * 0.8 + 160 * 0.2)) as Rgb
          : candidate
      }
    }
  }
  return null
}
