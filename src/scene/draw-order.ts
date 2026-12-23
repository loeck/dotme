import { CAMERA_REST } from './camera-rig'

/**
 * Opaque draws from the nearest cover to the sky, so the depth test rejects what they hide before
 * it is shaded: every mesh sits at the origin, and three otherwise draws them in creation order,
 * which shaded the whole sky and lake under the forest. Everything else keeps the default 0.
 */
export const DRAW_ORDER = {
  undergrowth: -5,
  foliage: -4,
  wood: -3,
  terrain: -2,
  /** After every opaque mesh, those with a positive order of their own included. */
  sky: 100,
} as const

const BUCKETS = 4096

/**
 * Sorts a static mesh's index buffer front to back from the camera's rest position, in place.
 * The camera only drifts a metre or two, so the order holds for the whole visit. `group` is the
 * number of consecutive indices kept together (a card's quad, a strip of a tube), measured at its
 * nearest vertex. A stable counting sort over quantized distances: linear, and deterministic.
 */
export function sortFrontToBack(
  indices: Uint32Array,
  positions: Float32Array,
  group: number,
  eye: Readonly<{ x: number; y: number; z: number }> = CAMERA_REST,
) {
  const count = Math.ceil(indices.length / group)
  if (count < 2) return indices
  const distances = new Float32Array(count)
  let nearest = Infinity,
    farthest = 0
  for (let g = 0; g < count; g++) {
    let least = Infinity
    const end = Math.min(indices.length, (g + 1) * group)
    for (let i = g * group; i < end; i++) {
      const v = (indices[i] ?? 0) * 3
      const dx = (positions[v] ?? 0) - eye.x,
        dy = (positions[v + 1] ?? 0) - eye.y,
        dz = (positions[v + 2] ?? 0) - eye.z
      least = Math.min(least, dx * dx + dy * dy + dz * dz)
    }
    const distance = Math.sqrt(least)
    distances[g] = distance
    nearest = Math.min(nearest, distance)
    farthest = Math.max(farthest, distance)
  }
  // Square-root spacing: near groups, which cover the most pixels, get the finest buckets.
  const range = Math.sqrt(Math.max(1e-6, farthest - nearest))
  const bucketOf = (g: number) =>
    Math.min(
      BUCKETS - 1,
      Math.floor((Math.sqrt(Math.max(0, (distances[g] ?? 0) - nearest)) / range) * BUCKETS),
    )
  const starts = new Uint32Array(BUCKETS + 1)
  const sizeOf = (g: number) => Math.min(group, indices.length - g * group)
  for (let g = 0; g < count; g++) {
    const next = bucketOf(g) + 1
    starts[next] = (starts[next] ?? 0) + sizeOf(g)
  }
  for (let b = 0; b < BUCKETS; b++) starts[b + 1] = (starts[b + 1] ?? 0) + (starts[b] ?? 0)
  const source = indices.slice()
  for (let g = 0; g < count; g++) {
    const bucket = bucketOf(g),
      at = starts[bucket] ?? 0,
      size = sizeOf(g)
    indices.set(source.subarray(g * group, g * group + size), at)
    starts[bucket] = at + size
  }
  return indices
}
