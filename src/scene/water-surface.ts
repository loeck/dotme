import {
  Fn,
  If,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  floor,
  fract,
  length,
  max,
  vec2,
  vec4,
  uniform,
  sin,
  cos,
  mix,
  smoothstep,
  step,
} from 'three/tsl'
import { BufferAttribute, BufferGeometry, Sphere, Vector2, Vector3, Vector4 } from 'three/webgpu'
import type { Node } from 'three/webgpu'

import { LAKE_BOUNDS } from './lake-bed'
import { prepareWaterSurface } from './lake-geometry-data'
import type { PreparedWaterSurface } from './lake-geometry-data'
import { WIND_BEARING } from './wind'
import type { WindState } from './wind'

// Crossing swells and directionally spread shorter wind waves. Band amplitudes
// set the energy without one coherent family of parallel crests.
const WIND_WAVES = [
  [0.55, 12.7, 0.017, 1.3],
  [1.92, 8.3, 0.011, 4.7],
  [1.15, 5.1, 0.01, 2.1],
  [-0.15, 3.6, 0.008, 5.8],
  [1.62, 2.4, 0.0056, 0.4],
  // Calm wind: fade short, fast waves before they dominate the lamp glints.
  // Keep this spectrum uniform across the lake, including the lit left bank.
  [0.08, 1.61, 0.0034, 3.2],
  [1.48, 1.07, 0.0017, 5.1],
  [-0.4, 0.72, 0.00085, 1.7],
  [1.95, 0.49, 0.0004, 4.2],
  [0.63, 0.33, 0.00018, 0.9],
  [-0.77, 0.22, 0.00007, 3.8],
  [2.16, 0.145, 0.00003, 2.6],
] as const

// Precompute the same spectrum coefficients for CPU sampling and TSL shading.
export const WAVE_SPECTRUM = WIND_WAVES.map(([angle, wavelength, amplitude, phase]) => {
  const k = (Math.PI * 2) / wavelength
  const small = Math.max(0, Math.min(1, (5 - wavelength) / 5))
  return {
    wavelength,
    amplitude,
    phase,
    small,
    // Short waves form shorter transverse packets; amplitudes remain unchanged.
    crossScale: 0.18 + small * 0.22,
    kx: Math.cos(angle) * k,
    kz: Math.sin(angle) * k,
    omega: Math.sqrt(9.81 * k),
    sensitivity: 0.22 + small * 0.78,
  }
})

/** Same height, spatial gradient and time derivative as the shader, including
 * the packet envelope and the changing wind amplitude. */
function sampleSpectrum(
  spectrum: readonly (typeof WAVE_SPECTRUM)[number][],
  x: number,
  z: number,
  time: number,
  wind: WindState | undefined,
  footprint: number,
): [height: number, dx: number, dz: number, velocity: number] {
  const field: [height: number, dx: number, dz: number, velocity: number] = [0, 0, 0, 0]
  const [rotationX, rotationY] = wind?.rotation ?? [1, 0]
  const angularVelocity = wind?.rotationVelocity ?? 0
  const response: WindState['response'] = wind?.response ?? [1, 1, 0, 0]
  for (const {
    wavelength,
    amplitude: baseAmplitude,
    phase,
    kx: baseX,
    kz: baseZ,
    omega,
    small,
    sensitivity,
    crossScale,
  } of spectrum) {
    if (footprint >= wavelength * 0.5) continue
    const kx = baseX * rotationX - baseZ * rotationY
    const kz = baseZ * rotationX + baseX * rotationY
    const cx = -kz * crossScale,
      cz = kx * crossScale
    const spatial = x * kx + z * kz
    const cross = x * cx + z * cz + omega * time * 0.025 + phase * 1.7
    const wavePhase = spatial - omega * time + phase + 0.42 * Math.sin(cross * 0.57)
    const group = spatial * 0.14 - omega * time * 0.07 + phase * 2.3
    const alongPacket = 0.72 + 0.28 * Math.cos(group)
    const crossPacket = 0.64 + 0.36 * Math.cos(cross)
    const packet = alongPacket * crossPacket
    const strength = response[0] * (1 - small) + response[1] * small
    const velocity = response[2] * (1 - small) + response[3] * small
    const filter = Math.max(0, Math.min(1, (footprint - wavelength * 0.18) / (wavelength * 0.32)))
    const base = baseAmplitude * (1 - filter * filter * (3 - 2 * filter))
    const calm = strength < 1
    const amplitude = base * (calm ? strength : 1 + sensitivity * (strength - 1))
    const sine = Math.sin(wavePhase),
      cosine = Math.cos(wavePhase)
    field[0] += sine * amplitude * packet
    const alongGradient =
      amplitude * (cosine * packet - sine * 0.0392 * Math.sin(group) * crossPacket)
    const crossGradient =
      amplitude *
      (cosine * packet * 0.2394 * Math.cos(cross * 0.57) -
        sine * 0.36 * Math.sin(cross) * alongPacket)
    field[1] += kx * alongGradient + cx * crossGradient
    field[2] += kz * alongGradient + cz * crossGradient
    const spatialVelocity = angularVelocity * (-x * kz + z * kx)
    const crossVelocity = angularVelocity * (-x * cz + z * cx) + omega * 0.025
    const groupVelocity = spatialVelocity * 0.14 - omega * 0.07
    const phaseVelocity = spatialVelocity - omega + 0.2394 * Math.cos(cross * 0.57) * crossVelocity
    const packetVelocity =
      -0.28 * Math.sin(group) * groupVelocity * crossPacket -
      0.36 * Math.sin(cross) * crossVelocity * alongPacket
    field[3] +=
      amplitude * (cosine * phaseVelocity * packet + sine * packetVelocity) +
      base * (calm ? 1 : sensitivity) * velocity * sine * packet
  }
  return field
}

/** Every band at or above a metre: 1.5 mm of the total crest, minus the fastest phases. */
const CONTACT_SPECTRUM = WAVE_SPECTRUM.filter((wave) => wave.wavelength >= 1)

/** Full spectrum, matching the shaded surface to the last millimetre. */
export function sampleWindField(
  x: number,
  z: number,
  time: number,
  wind?: WindState,
  footprint = 0,
) {
  return sampleSpectrum(WAVE_SPECTRUM, x, z, time, wind, footprint)
}

/**
 * Physics companion for contacts, buoyancy and rain landing searches. They only
 * need the surface to a millimetre, so the sub-metre bands are skipped: they cost
 * five twelfths of every query and are the ones whose phases change fastest.
 */
export function sampleWaterContact(
  x: number,
  z: number,
  time: number,
  wind?: WindState,
  footprint = 0,
) {
  return sampleSpectrum(CONTACT_SPECTRUM, x, z, time, wind, footprint)
}

/**
 * The height `sampleWaterContact` returns, without its gradient and velocity: half the
 * trigonometry. Rain searches the surface several times per landing drop.
 */
export function sampleContactHeight(
  x: number,
  z: number,
  time: number,
  wind?: WindState,
  footprint = 0,
) {
  const rotationX = wind?.rotation[0] ?? 1,
    rotationY = wind?.rotation[1] ?? 0
  const swell = wind?.response[0] ?? 1,
    ripples = wind?.response[1] ?? 1
  let height = 0
  for (const wave of CONTACT_SPECTRUM) {
    const { wavelength, phase, omega, small, crossScale } = wave
    if (footprint >= wavelength * 0.5) continue
    const kx = wave.kx * rotationX - wave.kz * rotationY
    const kz = wave.kz * rotationX + wave.kx * rotationY
    const spatial = x * kx + z * kz
    const cross =
      x * (-kz * crossScale) + z * (kx * crossScale) + omega * time * 0.025 + phase * 1.7
    const strength = swell * (1 - small) + ripples * small
    const filter = Math.max(0, Math.min(1, (footprint - wavelength * 0.18) / (wavelength * 0.32)))
    const base = wave.amplitude * (1 - filter * filter * (3 - 2 * filter))
    const amplitude = base * (strength < 1 ? strength : 1 + wave.sensitivity * (strength - 1))
    const packet =
      (0.72 + 0.28 * Math.cos(spatial * 0.14 - omega * time * 0.07 + phase * 2.3)) *
      (0.64 + 0.36 * Math.cos(cross))
    height +=
      Math.sin(spatial - omega * time + phase + 0.42 * Math.sin(cross * 0.57)) * amplitude * packet
  }
  return height
}

export function swellHeight(x: number, z: number, time: number, wind?: WindState) {
  return sampleWindField(x, z, time, wind)[0]
}

/** One spectrum shared by CPU buoyancy and GPU shading. */
export function createWindNodes() {
  return {
    uTime: uniform(0),
    uWindRotation: uniform(new Vector2(1, 0)),
    uWindRotationVelocity: uniform(0),
    uWindResponse: uniform(new Vector4(1, 1, 0, 0)),
  }
}

export const windRotate = (u: ReturnType<typeof createWindNodes>, x: number, z: number) =>
  vec2(
    u.uWindRotation.x.mul(x).sub(u.uWindRotation.y.mul(z)),
    u.uWindRotation.y.mul(x).add(u.uWindRotation.x.mul(z)),
  )

export function windFieldNode(
  p: Node<'vec2'>,
  footprint: Node<'float'>,
  u: ReturnType<typeof createWindNodes>,
) {
  return Fn(() => {
    // Separate accumulators avoid mutable vec4 swizzles in the Metal compiler,
    // particularly when this field is evaluated inside shoreline conditionals.
    const height = float(0).toVar()
    const gradient = vec2(0).toVar()
    const velocity = float(0).toVar()
    for (const w of WAVE_SPECTRUM) {
      const k = windRotate(u, w.kx, w.kz)
      const spatial = p.dot(k)
      const crossK = vec2(k.y.negate(), k.x).mul(w.crossScale)
      const crossPhase = p
        .dot(crossK)
        .add(u.uTime.mul(w.omega * 0.025))
        .add(w.phase * 1.7)
      const phase = spatial
        .sub(u.uTime.mul(w.omega))
        .add(w.phase)
        .add(sin(crossPhase.mul(0.57)).mul(0.42))
      const phaseGradient = k.add(crossK.mul(0.2394).mul(cos(crossPhase.mul(0.57))))
      const group = spatial
        .mul(0.14)
        .sub(u.uTime.mul(w.omega * 0.07))
        .add(w.phase * 2.3)
      const alongPacket = cos(group).mul(0.28).add(0.72)
      const crossPacket = cos(crossPhase).mul(0.36).add(0.64)
      const packet = alongPacket.mul(crossPacket)
      const packetGradient = k
        .mul(-0.0392)
        .mul(sin(group))
        .mul(crossPacket)
        .sub(crossK.mul(0.36).mul(sin(crossPhase)).mul(alongPacket))
      const base = float(w.amplitude).mul(
        float(1).sub(smoothstep(w.wavelength * 0.18, w.wavelength * 0.5, footprint)),
      )
      const strength = mix(u.uWindResponse.x, u.uWindResponse.y, w.small)
      const calm = strength.lessThan(1)
      const amplitude = base.mul(calm.select(strength, strength.sub(1).mul(w.sensitivity).add(1)))
      const amplitudeVelocity = base
        .mul(calm.select(1, w.sensitivity))
        .mul(mix(u.uWindResponse.z, u.uWindResponse.w, w.small))
      height.addAssign(sin(phase).mul(amplitude).mul(packet))
      gradient.addAssign(
        amplitude.mul(
          phaseGradient
            .mul(cos(phase))
            .mul(packet)
            .add(packetGradient.mul(sin(phase))),
        ),
      )
      const spatialVelocity = u.uWindRotationVelocity.mul(p.dot(vec2(k.y.negate(), k.x)))
      const crossVelocity = u.uWindRotationVelocity
        .mul(p.dot(vec2(crossK.y.negate(), crossK.x)))
        .add(w.omega * 0.025)
      const groupVelocity = spatialVelocity.mul(0.14).sub(w.omega * 0.07)
      const phaseVelocity = spatialVelocity
        .sub(w.omega)
        .add(cos(crossPhase.mul(0.57)).mul(0.2394).mul(crossVelocity))
      const packetVelocity = sin(group)
        .mul(-0.28)
        .mul(groupVelocity)
        .mul(crossPacket)
        .sub(sin(crossPhase).mul(0.36).mul(crossVelocity).mul(alongPacket))
      velocity.addAssign(
        amplitude
          .mul(cos(phase).mul(phaseVelocity).mul(packet).add(sin(phase).mul(packetVelocity)))
          .add(amplitudeVelocity.mul(sin(phase)).mul(packet)),
      )
    }
    return vec4(height, gradient, velocity)
  })()
}

// Total capillary slope variance of the previous seven-band ripples.
const RIPPLE_SLOPE_VARIANCE = 0.0015
const RIPPLE_COUNT = 32

/** Seeded downwind components with cos⁸ spreading and a near-saturated spectrum,
 * so no crossing pair dominates the slope and draws a lattice. Every count keeps
 * the same total slope variance. */
function rippleSpectrum(count: number) {
  let state = 0x5f3759df
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
  const longest = Math.log(1),
    shortest = Math.log(0.06)
  const components = Array.from({ length: count }, (_, i) => {
    const wavelength = Math.exp(
      longest + ((i + 0.2 + random() * 0.6) / count) * (shortest - longest),
    )
    let spread = 0
    do spread = (random() - 0.5) * Math.PI
    while (random() > Math.cos(spread) ** 8)
    const angle = WIND_BEARING + spread
    const k = (Math.PI * 2) / wavelength
    return {
      wavelength,
      slope: wavelength ** 0.25 * (0.8 + random() * 0.4),
      phase: random() * Math.PI * 2,
      k,
      dx: Math.cos(angle),
      dz: Math.sin(angle),
      omega: Math.sqrt(9.81 * k + 0.000074 * k ** 3),
    }
  })
  const variance = components.reduce((sum, { slope }) => sum + slope * slope, 0)
  const scale = Math.sqrt(RIPPLE_SLOPE_VARIANCE / variance)
  for (const component of components) component.slope *= scale
  return components
}

export const RIPPLE_SPECTRUM = rippleSpectrum(RIPPLE_COUNT)
// Arm Valhall phones fell from about 20 ms to 9 ms of scene GPU time with 8
// components: the full water shader exceeds that compiler's budget, a cliff
// rather than a per-component cost. The image differs in 70 of 345k pixels.
export const LOW_POWER_RIPPLE_SPECTRUM = rippleSpectrum(8)

/** Shading-only capillary slopes; heights stay with the shared spectrum. */
export function rippleSlopeNode(
  p: Node<'vec2'>,
  footprint: Node<'float'>,
  strength: Node<'float'>,
  u: ReturnType<typeof createWindNodes>,
  spectrum: typeof RIPPLE_SPECTRUM,
) {
  return Fn(() => {
    const slope = vec2(0).toVar()
    const [c, s] = [u.uWindRotation.x, u.uWindRotation.y]
    const local = vec2(c.mul(p.x).add(s.mul(p.y)), c.mul(p.y).sub(s.mul(p.x))).toVar()
    for (const w of spectrum)
      If(footprint.lessThan(w.wavelength * 0.45), () => {
        const fade = float(1).sub(smoothstep(w.wavelength * 0.12, w.wavelength * 0.45, footprint))
        const phase = local.dot(vec2(w.dx, w.dz)).mul(w.k).sub(u.uTime.mul(w.omega)).add(w.phase)
        slope.addAssign(vec2(w.dx, w.dz).mul(cos(phase).mul(w.slope).mul(fade)))
      })
    return vec2(c.mul(slope.x).sub(s.mul(slope.y)), s.mul(slope.x).add(c.mul(slope.y))).mul(
      strength,
    )
  })()
}

const RAIN_RING_CELL = 0.28
const RAIN_RING_PERIOD = 0.6
const RAIN_RING_WAVELENGTH = 0.05

function hash2(cell: Node<'vec2'>) {
  return fract(
    sin(vec2(dot(cell, vec2(127.1, 311.7)), dot(cell, vec2(269.5, 183.3)))).mul(43758.5453),
  )
}

/** xy: ring slope; z: slope variance of rings too small to resolve. */
export function rainRingsNode(
  p: Node<'vec2'>,
  footprint: Node<'float'>,
  intensity: Node<'float'>,
  time: Node<'float'>,
) {
  return Fn(() => {
    const result = vec4(0).toVar()
    // At grazing angles a pixel is long in depth but narrow across the lake.
    // Filter each ring along its radial direction instead of erasing the
    // entire impact using that pixel's longest dimension.
    const pixelX = dFdx(p).toVar(),
      pixelY = dFdy(p).toVar()
    If(intensity.greaterThan(0).and(footprint.lessThan(RAIN_RING_CELL * 2)), () => {
      const slope = vec2(0).toVar()
      const resolved = float(1).sub(
        smoothstep(RAIN_RING_WAVELENGTH * 0.3, RAIN_RING_WAVELENGTH * 2.5, footprint),
      )
      // Once a pixel spans several cells, the bounded neighbourhood no longer
      // resolves individual impacts. Hand their energy to roughness smoothly.
      const range = float(1).sub(smoothstep(RAIN_RING_CELL, RAIN_RING_CELL * 2, footprint))
      const specks = vec2(0).toVar()
      for (let layer = 0; layer < 2; layer++) {
        const q = p.div(RAIN_RING_CELL).add(vec2(layer * 0.5, layer * 0.5))
        const base = floor(q)
        for (let i = 0; i < 9; i++) {
          const cell = base.add(vec2((i % 3) - 1, Math.floor(i / 3) - 1))
          const seed = cell.add(layer * 41.7)
          const clock = time.div(RAIN_RING_PERIOD).add(hash2(seed).x)
          const phase = fract(clock)
          const drop = hash2(seed.add(floor(clock).mul(vec2(7.13, 3.71))))
          const shape = hash2(drop.mul(91.3))
          const d = q.sub(cell).sub(drop).mul(RAIN_RING_CELL)
          const r = length(d)
          const radial = d.div(max(r, 0.0001))
          const radialFootprint = length(vec2(radial.dot(pixelX), radial.dot(pixelY)))
          const fade = float(1).sub(
            smoothstep(RAIN_RING_WAVELENGTH * 0.3, RAIN_RING_WAVELENGTH * 2.5, radialFootprint),
          )
          const speck = max(0.02, radialFootprint.mul(1.3))
          const speckRange = float(1).sub(
            smoothstep(RAIN_RING_CELL * 0.25, RAIN_RING_CELL * 0.6, radialFootprint),
          )
          const size = shape.x.mul(0.5).add(0.5)
          const ring = r.sub(phase.mul(RAIN_RING_CELL * 0.45).mul(size))
          const envelope = exp(
            ring
              .div(RAIN_RING_WAVELENGTH * 0.6)
              .pow2()
              .negate(),
          ).mul(phase.oneMinus().pow2())
          const wave = sin(ring.mul((Math.PI * 2) / RAIN_RING_WAVELENGTH))
          const falls = step(shape.y, intensity)
          slope.addAssign(radial.mul(wave).mul(envelope).mul(falls).mul(size.mul(0.45)).mul(fade))
          specks.addAssign(
            d
              .div(speck)
              .mul(exp(r.div(speck).pow2().negate()))
              .mul(smoothstep(0.25, 0, phase))
              .mul(falls)
              .mul(0.5)
              .mul(fade.oneMinus())
              .mul(speckRange),
          )
        }
      }
      result.assign(
        vec4(
          slope.add(specks).mul(range),
          intensity.mul(mix(0.0025, 0.008, resolved.oneMinus())),
          0,
        ),
      )
    })
    If(intensity.greaterThan(0).and(footprint.greaterThanEqual(RAIN_RING_CELL * 2)), () => {
      result.assign(vec4(0, 0, intensity.mul(0.008), 0))
    })
    return result
  })()
}

export function fieldUvNode(p: Node<'vec2'>) {
  return p.sub(vec2(LAKE_BOUNDS.minX, LAKE_BOUNDS.minZ)).div(LAKE_BOUNDS.size)
}

/** More triangles in the near lake; the outer surface still reaches beyond the horizon. */
export function createWaterGeometry(
  mobile: boolean,
  prepared: PreparedWaterSurface = prepareWaterSurface(mobile),
) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(prepared.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(prepared.normals, 3))
  geometry.setAttribute('uv', new BufferAttribute(prepared.uv, 2))
  geometry.setIndex(new BufferAttribute(prepared.indices, 1))
  geometry.boundingSphere = new Sphere(
    new Vector3(...prepared.boundingCenter),
    prepared.boundingRadius,
  )
  return geometry
}
