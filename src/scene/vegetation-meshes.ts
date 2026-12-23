/**
 * World-space vegetation geometry: tube-meshed wood, foliage cards from the botanical atlas,
 * and procedural undergrowth (leaflet-cut fern fronds after Voxen's ADR 0112, small flowers;
 * the grass clumps live in `grass.ts`). Everything is baked once in the world worker and
 * merged per material, so the whole forest costs three draws.
 */
import { sortFrontToBack } from './draw-order'
import { atlasRect } from './foliage-atlas'
import type { AtlasTile } from './foliage-atlas'
import { latticeHash } from './hash'
import { crownNormal, mixRgb } from './vegetation-models'
import type { Point, Rgb, Spray, VegetationGeometry } from './vegetation-models'

export type MeshData = Readonly<{
  positions: Float32Array
  normals: Int8Array
  colors: Float32Array
  /** Atlas coordinates for foliage, tube coordinates for bark; empty for untextured geometry. */
  uvs: Float32Array
  /** Wood only: furrow strength, height above the root in metres and lenticel strength. */
  bark: Float32Array
  /** Per vertex: bend (metres of tip travel at full wind), phase, flutter (metres), ω (rad/s). */
  wind: Float32Array
  indices: Uint32Array
}>

/** Placement of a model: rotation about Y, uniform scale, then translation. */
export type Placement = Readonly<{ x: number; y: number; z: number; yaw: number; scale: number }>
export type Sway = Readonly<{ phase: number; omega: number }>

const UP: Point = [0, 1, 0]
const normalize = (v: Point): Point => {
  const length = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / length, v[1] / length, v[2] / length]
}
const add = (a: Point, b: Point, k = 1): Point => [
  a[0] + b[0] * k,
  a[1] + b[1] * k,
  a[2] + b[2] * k,
]
const rotateY = (v: Point, yaw: number): Point => {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  return [c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]]
}
const place = (p: Point, at: Placement): Point => {
  const r = rotateY(p, at.yaw)
  return [at.x + r[0] * at.scale, at.y + r[1] * at.scale, at.z + r[2] * at.scale]
}
/** The shared lattice hash without a seed: placements carry their own streams. */
const hash = (a: number, b: number, stream: number) => latticeHash(0, a, b, stream)

export class MeshBuilder {
  private readonly positions: number[] = []
  private readonly normals: number[] = []
  private readonly colors: number[] = []
  private readonly uvs: number[] = []
  private readonly bark: number[] = []
  private readonly wind: number[] = []
  private readonly indices: number[] = []
  private readonly textured: boolean
  constructor(textured: boolean) {
    this.textured = textured
  }
  get vertexCount() {
    return this.positions.length / 3
  }
  get indexCount() {
    return this.indices.length
  }
  vertex(
    p: Point,
    n: Point,
    colour: Rgb,
    wind: readonly [number, number, number, number],
    uv: readonly [number, number] = [0, 0],
  ) {
    this.positions.push(p[0], p[1], p[2])
    const m = normalize(n)
    this.normals.push(Math.round(m[0] * 127), Math.round(m[1] * 127), Math.round(m[2] * 127))
    this.colors.push(colour[0], colour[1], colour[2])
    if (this.textured) this.uvs.push(uv[0], uv[1])
    this.wind.push(wind[0], wind[1], wind[2], wind[3])
    return this.vertexCount - 1
  }
  triangle(a: number, b: number, c: number) {
    this.indices.push(a, b, c)
  }
  quad(a: number, b: number, c: number, d: number) {
    this.indices.push(a, b, c, a, c, d)
  }
  /** Append a model's wood at a placement; its bend scales to `swayMetres`. */
  appendWood(geometry: VegetationGeometry, at: Placement, sway: Sway, swayMetres: number) {
    const base = this.vertexCount
    const { positions, normals, colors, uvs, furrows, lenticels, bend, indices } = geometry
    for (let i = 0; i < bend.length; i++) {
      const p: Point = [positions[i * 3] ?? 0, positions[i * 3 + 1] ?? 0, positions[i * 3 + 2] ?? 0]
      const n: Point = [normals[i * 3] ?? 0, normals[i * 3 + 1] ?? 0, normals[i * 3 + 2] ?? 0]
      this.vertex(
        place(p, at),
        rotateY(n, at.yaw),
        [colors[i * 3] ?? 0, colors[i * 3 + 1] ?? 0, colors[i * 3 + 2] ?? 0],
        [(bend[i] ?? 0) * swayMetres, sway.phase, 0, sway.omega],
        [
          (uvs[i * 2] ?? 0) + at.x * 0.13 + at.z * 0.17,
          (uvs[i * 2 + 1] ?? 0) * at.scale + at.z * 0.29,
        ],
      )
      this.bark.push(furrows, Math.max(0, p[1] * at.scale), lenticels)
    }
    for (const index of indices) this.indices.push(base + index)
  }
  /** `group` consecutive indices stay together when the triangles are put front to back. */
  build(group = 3): MeshData {
    const positions = new Float32Array(this.positions)
    return {
      positions,
      normals: new Int8Array(this.normals),
      colors: new Float32Array(this.colors),
      uvs: new Float32Array(this.uvs),
      bark: new Float32Array(this.bark),
      wind: new Float32Array(this.wind),
      indices: sortFrontToBack(new Uint32Array(this.indices), positions, group),
    }
  }
}

/** A textured card centred at `centre` in the plane of `t` (width) and `b` (height). */
function card(
  builder: MeshBuilder,
  centre: Point,
  t: Point,
  b: Point,
  width: number,
  height: number,
  normal: (corner: Point) => Point,
  colour: Rgb,
  tile: AtlasTile,
  wind: (corner: Point) => readonly [number, number, number, number],
) {
  const [u0, v0, u1, v1] = atlasRect(tile)
  const corners: [number, number, number, number][] = [
    [-0.5, -0.5, u0, v0],
    [0.5, -0.5, u1, v0],
    [0.5, 0.5, u1, v1],
    [-0.5, 0.5, u0, v1],
  ]
  const ids = corners.map(([x, y, u, v]) => {
    const p = add(add(centre, t, x * width), b, y * height)
    return builder.vertex(p, normal(p), colour, wind(p), [u, v])
  })
  builder.quad(ids[0] ?? 0, ids[1] ?? 0, ids[2] ?? 0, ids[3] ?? 0)
}

export type SprayOptions = Readonly<{
  /** Per-prop size factor in [0.85, 1.2] and hue/value jitter. */
  propFactor: number
  propTint: Rgb
  modelHeight: number
  sway: Sway
  /** Tip travel at full wind, metres, for a vertex at the model top. */
  swayMetres: number
  salt: number
}>

/**
 * A model's foliage cards at a placement. Each card keeps its place on its twig; its colour
 * takes the prop's tint, a small per-card value hash and the crown depth shade, and its four
 * corners share one flutter phase, so it moves as one piece.
 */
export function appendSprays(
  builder: MeshBuilder,
  sprays: readonly Spray[],
  at: Placement,
  options: SprayOptions,
) {
  const size = at.scale * options.propFactor
  const bendAt = (p: Point) => {
    const lift = Math.max(0, Math.min(1, (p[1] - at.y) / (options.modelHeight * at.scale)))
    return lift * lift * options.swayMetres
  }
  sprays.forEach((spray, index) => {
    const random = (stream: number) => hash(index, options.salt, stream)
    const centre = place(spray.center, at)
    const t = rotateY(spray.t, at.yaw),
      b = rotateY(spray.b, at.yaw)
    const facing = rotateY(spray.normal, at.yaw)
    // Each corner leans away from the crown centre, so the light grades smoothly across a card
    // and on into its neighbours. The normals are built once: sway never relights a card.
    const crown = spray.crownCentre ? place(spray.crownCentre, at) : undefined
    const normal = (corner: Point): Point =>
      crown
        ? crownNormal(facing, [corner[0] - crown[0], corner[1] - crown[1], corner[2] - crown[2]])
        : facing
    const value = spray.shade * (0.95 + random(1) * 0.1)
    const colour: Rgb = [
      spray.colour[0] * options.propTint[0] * value,
      spray.colour[1] * options.propTint[1] * value,
      spray.colour[2] * options.propTint[2] * value,
    ]
    const width = spray.width * size,
      height = spray.height * size
    const phase = options.sway.phase + random(9) * 2
    const flutter = Math.max(width, height) * 0.03
    card(builder, centre, t, b, width, height, normal, colour, spray.tile, (p) => [
      bendAt(p),
      phase,
      flutter,
      options.sway.omega,
    ])
  })
}

/**
 * A fern crown (ADR 0112): a ring of tapered rachis strips that arch and droop, cut into
 * alternating leaflets that shorten toward the tip.
 */
export function appendFern(
  builder: MeshBuilder,
  root: Point,
  options: Readonly<{
    fronds: number
    length: number
    colour: Rgb
    tip: Rgb
    salt: number
    phase: number
  }>,
) {
  const omega = 2 * Math.PI * 1.1
  for (let frond = 0; frond < options.fronds; frond++) {
    const r = (stream: number) => hash(frond, options.salt, stream)
    const heading = (frond / options.fronds) * Math.PI * 2 + (r(1) - 0.5) * 0.5
    const length = options.length * (0.75 + r(2) * 0.3)
    const dir: Point = [Math.sin(heading), 0, Math.cos(heading)]
    const side: Point = [Math.cos(heading), 0, -Math.sin(heading)]
    const at = (s: number): Point =>
      add(
        add(root, dir, length * s),
        UP,
        0.03 + length * (0.5 * Math.sin(Math.PI * s * 0.85) - 0.18 * s),
      )
    const steps = 10
    const ids: number[] = []
    for (let i = 0; i <= steps; i++) {
      const s = i / steps
      const p = at(s)
      const width = 0.012 * (1 - s * 0.8)
      const colour = mixRgb(options.colour, options.tip, s)
      const wind = [s * s * length * 0.3, options.phase + r(3), 0.006 * s, omega] as const
      ids.push(
        builder.vertex(add(p, side, -width / 2), UP, colour, wind),
        builder.vertex(add(p, side, width / 2), UP, colour, wind),
      )
    }
    for (let i = 0; i < steps; i++)
      builder.quad(ids[i * 2] ?? 0, ids[i * 2 + 1] ?? 0, ids[i * 2 + 3] ?? 0, ids[i * 2 + 2] ?? 0)
    for (let k = 0; k < 11; k++) {
      const s = 0.12 + k * 0.078
      const p = at(s)
      const leaflet = (0.24 * (1 - s) + 0.06) * length * 0.42
      const colour = mixRgb(options.colour, options.tip, s * 0.8)
      const wind = [s * s * length * 0.3, options.phase + r(3), 0.008 + 0.01 * s, omega] as const
      for (const sign of [-1, 1]) {
        const out = normalize([side[0] * sign + dir[0] * 0.5, -0.35, side[2] * sign + dir[2] * 0.5])
        const a = builder.vertex(add(p, dir, -0.011), UP, colour, wind)
        const b = builder.vertex(add(p, dir, 0.011), UP, colour, wind)
        const c = builder.vertex(add(p, out, leaflet), UP, colour, [
          wind[0],
          wind[1],
          wind[2] * 1.5,
          wind[3],
        ])
        builder.triangle(a, b, c)
      }
    }
  }
}

/** A small flower: a thin stem and five cupped petals around a warm heart. */
export function appendFlower(
  builder: MeshBuilder,
  root: Point,
  options: Readonly<{
    height: number
    petal: Rgb
    heart: Rgb
    stem: Rgb
    salt: number
    phase: number
  }>,
) {
  const omega = 2 * Math.PI * 1.6
  const r = (stream: number) => hash(1, options.salt, stream)
  const lean: Point = [(r(1) - 0.5) * 0.04, 0, (r(2) - 0.5) * 0.04]
  const top = add(add(root, UP, options.height), lean)
  const side: Point = [1, 0, 0]
  const windAt = (y: number) =>
    [
      ((y - root[1]) / options.height) ** 2 * options.height * 0.4,
      options.phase,
      0.004,
      omega,
    ] as const
  const s0 = builder.vertex(add(root, side, -0.003), [0, 0, 1], options.stem, windAt(root[1]))
  const s1 = builder.vertex(add(root, side, 0.003), [0, 0, 1], options.stem, windAt(root[1]))
  const s2 = builder.vertex(add(top, side, 0.002), [0, 0, 1], options.stem, windAt(top[1]))
  const s3 = builder.vertex(add(top, side, -0.002), [0, 0, 1], options.stem, windAt(top[1]))
  builder.quad(s0, s1, s2, s3)
  const wind = windAt(top[1])
  for (let petal = 0; petal < 5; petal++) {
    const angle = (petal / 5) * Math.PI * 2 + r(3)
    const out: Point = [Math.sin(angle), 0.35, Math.cos(angle)]
    const across: Point = [Math.cos(angle), 0, -Math.sin(angle)]
    const a = builder.vertex(add(top, across, -0.006), UP, options.petal, wind)
    const b = builder.vertex(add(top, across, 0.006), UP, options.petal, wind)
    const c = builder.vertex(add(add(top, out, 0.024), across, 0.008), UP, options.petal, wind)
    const d = builder.vertex(add(add(top, out, 0.024), across, -0.008), UP, options.petal, wind)
    builder.quad(a, b, c, d)
  }
  const h0 = builder.vertex(add(add(top, UP, 0.004), [-0.006, 0, -0.006]), UP, options.heart, wind)
  const h1 = builder.vertex(add(add(top, UP, 0.004), [0.006, 0, -0.006]), UP, options.heart, wind)
  const h2 = builder.vertex(add(add(top, UP, 0.004), [0.006, 0, 0.006]), UP, options.heart, wind)
  const h3 = builder.vertex(add(add(top, UP, 0.004), [-0.006, 0, 0.006]), UP, options.heart, wind)
  builder.quad(h0, h1, h2, h3)
}
