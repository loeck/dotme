import {
  Fn,
  If,
  cameraPosition,
  cameraViewMatrix,
  clamp,
  cubeTexture,
  dFdx,
  dFdy,
  dot,
  exp,
  sin,
  fwidth,
  float,
  log2,
  max,
  min,
  mix,
  normalize,
  positionLocal,
  positionWorld,
  reflector,
  reflect,
  refract,
  screenUV,
  smoothstep,
  texture,
  uniform,
  uniformArray,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import {
  Camera,
  Color,
  CubeCamera,
  CubeRenderTarget,
  DataTexture,
  DoubleSide,
  HalfFloatType,
  LinearMipmapLinearFilter,
  Matrix4,
  Mesh,
  NodeFrame,
  NodeMaterial,
  NodeUpdateType,
  RGBAFormat,
  Vector2,
  Vector3,
  Vector4,
} from 'three/webgpu'
import type { BufferGeometry, Node, Scene, WebGPURenderer } from 'three/webgpu'

import { clipDepth } from './backend-nodes'
import { cloudShadow } from './cloud-shadows'
import type { CloudShadowUniforms } from './cloud-shadows'
import { pointerLanternGlint, pointerLightAt } from './pointer-light'
import type { PointerLightUniforms } from './pointer-light'
import { shoreIce, snowCover } from './snow-cover'
import { WATER_IOR, WaterLightingModel } from './water-lighting'
import { contactNoise } from './water-noise'
import {
  createWindNodes,
  fieldUvNode,
  LOW_POWER_RIPPLE_SPECTRUM,
  RIPPLE_SPECTRUM,
  rainRingsNode,
  rippleSlopeNode,
  windFieldNode,
} from './water-surface'

type LakeInputs = {
  wind: Omit<ReturnType<typeof createWindNodes>, 'uTime'>
  cloud: CloudShadowUniforms
  pointer: PointerLightUniforms
}

/** Floating bodies whose waterline draws a meniscus ring on the lake. */
const ALL_FACES = [0, 1, 2, 3, 4, 5] as const

const FLOATER_SLOTS = 8

/** Uniform nodes are stable graph inputs; update their values, never replace them. */
export class LakeWaterMaterial extends NodeMaterial {
  readonly waterLighting = new WaterLightingModel()
  emissiveNode: Node<'vec3'> | null = null
  private readonly empty = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, RGBAFormat)
  /**
   * Sky-only cube re-rendered every frame. The landscape probe refreshes one face at a
   * time and is filtered once per sweep, so sky seen through gaps in the planar mirror
   * (clouds parting under the cursor, weather) would trail the visible sky by up to a second.
   */
  readonly skyTarget = new CubeRenderTarget(128, {
    type: HalfFloatType,
    generateMipmaps: true,
    minFilter: LinearMipmapLinearFilter,
    depthBuffer: false,
  })
  private readonly waterlines = Array.from({ length: FLOATER_SLOTS }, () => new Vector4())
  readonly uniforms = {
    ...createWindNodes(),
    uCell: uniform(0.16),
    uState: texture(this.empty),
    uMask: texture(this.empty),
    uRainSlopeMap: texture(this.empty),
    uRainSlopesEnabled: uniform(0),
    uRainIntensity: uniform(0),
    waterlines: this.waterlines,
    uFloaters: uniformArray<'vec4'>(this.waterlines, 'vec4'),
    uDirectSun: uniform(1),
    uBedColor: texture(this.empty),
    uBedDepth: texture(this.empty),
    uBedHeight: texture(this.empty),
    uBedAtlas: uniform(new Vector4(1, 0.5, 1, 0.5)),
    uFishInverseViewProjection: uniform(new Matrix4()),
    uBedFieldLayout: uniform(new Vector4(0.5, 1 / 3, 1, 1)),
    uBedInverseViewProjection: uniform(new Matrix4()),
    uBedViewProjection: uniform(new Matrix4()),
    uBedTexel: uniform(new Vector2(1, 1)),
    uPointer: uniform(new Vector3()),
    uWaterScatter: uniform(new Color().setRGB(0.0022, 0.0043, 0.0065)),
    uLightDirection: uniform(new Vector3(0, 1, 0)),
    uLightColor: uniform(new Color(0, 0, 0)),
    uWaterClarity: uniform(1),
    uWaterAgitation: uniform(0.2),
    uNight: uniform(0),
    uPointerLightPosition: uniform(new Vector3()),
    uPointerLightSource: uniform(new Vector3()),
    uPointerLightStrength: uniform(0),
    uPointerLightReach: uniform(new Vector4(0, 0, -1, 4.5)),
    uWake: uniform(new Vector4(0, -400, 0, 1)),
    uWakeSpeed: uniform(0),
  }

  constructor() {
    super()
    this.side = DoubleSide
    this.depthWrite = true
    this.fog = false
    this.lights = true
    this.empty.needsUpdate = true
  }

  override setupLightingModel() {
    return this.waterLighting
  }

  override dispose() {
    super.dispose()
    this.skyTarget.dispose()
    this.empty.dispose()
  }
}

/** Colour of the ice along the banks. */
const ICE_TINT = vec3(0.66, 0.76, 0.82)

/**
 * The frozen shelf at `p`, `shore` metres from the bank: x, the share of the surface under ice, a
 * shelf `shoreIce` metres wide with a broken edge; y, how much of it frost and snow whiten. A
 * uniform branch, so an unfrozen lake pays nothing for it.
 */
function iceAt(p: Node<'vec2'>, shore: Node<'float'>, footprint: Node<'float'>) {
  return Fn(() => {
    const ice = vec2(0).toVar()
    If(shoreIce.greaterThan(0.05), () => {
      const edge = contactNoise(p.mul(0.35))
        .mul(1.1)
        .add(contactNoise(p.mul(1.6)).mul(0.35))
        .add(0.1)
        .mul(shoreIce)
      const soft = max(footprint, 0.05)
      const share = smoothstep(edge.add(soft), edge.sub(soft), max(0, shore))
      const frost = contactNoise(p.mul(1.9))
        .mul(0.34)
        .add(contactNoise(p.mul(7.3)).mul(0.14))
        .add(0.22)
        .add(snowCover.mul(0.28))
      ice.assign(vec2(share, share.mul(frost)))
    })
    return ice
  })()
}

export class LakeReflector extends Mesh<BufferGeometry, LakeWaterMaterial> {
  readonly reflectorNode
  constructor(geometry: BufferGeometry, lowPower: boolean, inputs?: LakeInputs) {
    const material = new LakeWaterMaterial()
    if (lowPower) material.skyTarget.setSize(64, 64)
    super(geometry, material)
    this.reflectorNode = reflector({
      target: this,
      resolutionScale: lowPower ? 0.35 : 0.62,
      generateMipmaps: true,
      bounces: false,
      samples: 0,
    })
    // `renderReflection` draws the mirror as a top-level pass before the main
    // view. Nested inside it, three keys the render context by call depth, so
    // every reflected material built a second node graph and program variant
    // that `compileAsync` (always depth zero) could never prepare. At depth zero
    // the mirror target's attachments match the main view's, so both passes
    // share one render context and one set of node builders and pipelines.
    this.reflectorNode.reflector.updateBeforeType = NodeUpdateType.NONE
    // Environment reflection is composed explicitly with scenery coverage.
    // The water lighting model needs no second IBL or BRDF lookup sampler.
    material.envNode = vec3(0)
    const u = material.uniforms
    if (inputs) Object.assign(u, inputs.wind, inputs.pointer)
    const interactionHeight = (point: Node<'vec2'>) => {
      const coordinate = fieldUvNode(point)
      const inside = coordinate.x
        .greaterThanEqual(0)
        .and(coordinate.x.lessThanEqual(1))
        .and(coordinate.y.greaterThanEqual(0))
        .and(coordinate.y.lessThanEqual(1))
      return inside.select(u.uState.sample(coordinate).r, 0)
    }
    // The geometry's local z axis becomes world y after the lake rotation.
    const vertexWorld = vec2(positionLocal.x, positionLocal.y.negate())
    const vertexHeight = windFieldNode(vertexWorld, float(0), u).x.add(
      interactionHeight(vertexWorld),
    )
    material.positionNode = positionLocal.add(vec3(0, 0, vertexHeight))
    const p = positionWorld.xz
    const fieldUv = fieldUvNode(p)
    const flatP = cameraPosition.xz.add(
      p
        .sub(cameraPosition.xz)
        .mul(cameraPosition.y.add(0.035).div(max(0.001, cameraPosition.y.sub(positionWorld.y)))),
    )
    const footprint = max(dFdx(flatP).length(), dFdy(flatP).length())
    const halfTexel = u.uBedFieldLayout.zw.mul(0.5)
    const shoreDistanceAt = (coordinate: Node<'vec2'>) => {
      const start = vec2(0, u.uBedFieldLayout.y)
      return u.uBedHeight.sample(
        clamp(
          start.add(coordinate.mul(vec2(1, float(1).sub(start.y)))),
          start.add(halfTexel),
          vec2(1).sub(halfTexel),
        ),
      ).r
    }
    const shore = shoreDistanceAt(fieldUv)
    const shoreStep = vec2(u.uCell.div(160), 0)
    const shoreGradient = vec2(
      shoreDistanceAt(fieldUv.add(shoreStep)).sub(shoreDistanceAt(fieldUv.sub(shoreStep))),
      shoreDistanceAt(fieldUv.add(shoreStep.yx)).sub(shoreDistanceAt(fieldUv.sub(shoreStep.yx))),
    )
    const shoreNormal = shoreGradient.div(max(shoreGradient.length(), 0.0001))
    const stepSize = max(u.uCell, footprint.mul(0.5))
    const state = u.uState.sample(clamp(fieldUv, 0, 1))
    const field = windFieldNode(p, footprint, u)
    const wetHeight = (point: Node<'vec2'>) =>
      shoreDistanceAt(fieldUvNode(point)).lessThanEqual(0).select(state.x, interactionHeight(point))
    const rippleSlope = vec2(
      wetHeight(p.add(vec2(stepSize, 0))).sub(wetHeight(p.sub(vec2(stepSize, 0)))),
      wetHeight(p.add(vec2(0, stepSize))).sub(wetHeight(p.sub(vec2(0, stepSize)))),
    ).div(stepSize.mul(2))
    const rain = u.uRainSlopeMap.sample(screenUV).mul(u.uRainSlopesEnabled)
    const capillary = rippleSlopeNode(
      p,
      footprint,
      clamp(u.uWindResponse.y, 0, 1.6),
      u,
      lowPower ? LOW_POWER_RIPPLE_SPECTRUM : RIPPLE_SPECTRUM,
    )
    const rings = rainRingsNode(p, footprint, u.uRainIntensity, u.uTime)
    const incidentSlope = field.yz
      .add(rippleSlope)
      .add(rain.xy)
      .add(rings.xy)
      .add(capillary.mul(mix(1, 0.55, u.uNight)))
    const wakeHeading = vec2(u.uWake.z, u.uWake.w)
    const wakeRel = p.sub(u.uWake.xy)
    const wakeAxial = wakeRel.dot(wakeHeading)
    const wakeBehind = float(1).sub(smoothstep(-1.5, 0.5, wakeAxial))
    const wakeTrail = min(0, wakeAxial)
    const wakeDist = wakeTrail.negate()
    const wakeCross = wakeRel.x.mul(u.uWake.w).sub(wakeRel.y.mul(u.uWake.z))
    const wakeCrossAbs = wakeCross.abs()
    const wakeArmDist = wakeCrossAbs.sub(wakeDist.mul(0.354))
    const wakeArmWidth = float(0.45).add(wakeDist.mul(0.06))
    const wakeGate = smoothstep(0.3, 1.2, u.uWakeSpeed)
    const wakeArmT = wakeArmDist.div(wakeArmWidth)
    const wakeArmBreakup = contactNoise(p.mul(1.7).add(vec2(u.uTime.mul(0.5), u.uTime.mul(0.23))))
    const wakeArms = exp(wakeArmT.mul(wakeArmT).negate())
      .mul(exp(wakeTrail.mul(0.8)))
      .mul(smoothstep(0, 0.4, wakeDist))
      .mul(mix(0.45, 1, wakeArmBreakup))
    const wakeTransverse = sin(wakeDist.mul(4).sub(u.uTime.mul(3)))
      .mul(0.5)
      .add(0.5)
      .mul(exp(wakeTrail.mul(0.9)))
      .mul(float(1).sub(smoothstep(0.8, 2.5, wakeCrossAbs)))
    const wakeSide = wakeCross.div(max(0.2, wakeCrossAbs))
    const wakeSlope = vec2(u.uWake.w.negate(), u.uWake.z)
      .mul(wakeSide)
      .mul(wakeArms)
      .mul(0.15)
      .add(wakeHeading.mul(wakeTransverse).mul(0.07))
      .mul(wakeGate)
      .mul(wakeBehind)
    const wakeFoam = wakeArms.mul(0.12).add(wakeTransverse.mul(0.05)).mul(wakeGate).mul(wakeBehind)
    // A frozen shelf along the banks. Phones skip it: their water shader already sits at the
    // edge of what an Arm compiler accepts (docs/performance.md).
    const ice = lowPower ? undefined : iceAt(p, shore, footprint).toVar()
    const waves = incidentSlope
      .sub(
        shoreNormal
          .mul(incidentSlope.dot(shoreNormal))
          .mul(float(1).sub(smoothstep(0, u.uCell.mul(2), max(0, shore)))),
      )
      .add(wakeSlope)
    const slope = ice ? waves.mul(ice.x.mul(0.94).oneMinus()) : waves
    const normal = normalize(vec3(slope.x.negate(), 1, slope.y.negate()))
    material.normalNode = normalize(cameraViewMatrix.mul(vec4(normal, 0)).xyz)
    const view = normalize(cameraPosition.sub(positionWorld))
    const fresnel = float(1)
      .sub(clamp(normal.dot(view), 0, 1))
      .pow(5)
      .mul(0.97963)
      .add(0.02037)
    const reveal = exp(p.sub(u.uPointer.xy).dot(p.sub(u.uPointer.xy)).div(-2.8)).mul(u.uPointer.z)
    const waterRoughness = mix(
      mix(mix(0.018, 0.07, u.uWaterAgitation), mix(0.05, 0.07, u.uWaterAgitation), u.uNight),
      0.015,
      reveal,
    )
      .pow(2)
      .add(min(0.04, rain.z.add(rings.z)))
      .sqrt()
    const roughness = ice ? waterRoughness.add(ice.x.mul(0.12)) : waterRoughness
    const reflected = reflect(view.negate(), normal)
    const flatReflected = reflect(view.negate(), vec3(0, 1, 0))
    const reflectionMatrix = new Matrix4()
    const reflectionProjection = uniform(reflectionMatrix).onObjectUpdate(({ camera }) => {
      if (camera) {
        const virtualCamera = this.getReflectionCamera(camera)
        reflectionMatrix.multiplyMatrices(
          virtualCamera.projectionMatrix,
          virtualCamera.matrixWorldInverse,
        )
      }
      return reflectionMatrix
    })
    const viewDist = cameraPosition.xz.sub(p).length()
    const rayDistance = mix(2, 8, float(1).sub(clamp(normal.dot(view), 0, 1))).mul(
      mix(1, 0.3, smoothstep(20, 80, viewDist)),
    )
    const offset = reflected.sub(flatReflected).mul(rayDistance)
    const projectedReflection = reflectionProjection.mul(vec4(positionWorld.add(offset), 1))
    const mirrorUv = projectedReflection.xy.div(projectedReflection.w).mul(0.5).add(0.5).flipY()
    // Past the frame's sides the mirror repeats folded: the banks carry on there, while the
    // filtered probe this once fell back to drew a dark patch along the edge of the lake.
    const folded = mirrorUv.x.oneMinus().abs().oneMinus().abs()
    this.reflectorNode.uvNode = vec2(clamp(folded, 0.002, 0.998), clamp(mirrorUv.y, 0, 1))
    // Above or below the frame only the sky is left to reflect.
    const mirrorShare = smoothstep(0, 0.06, min(mirrorUv.y, mirrorUv.y.oneMinus()))
    // Plain mip chain instead of PMREM: one GGX lobe of width ~1.16·roughness rad
    // spans roughness·size·1.5 texels of a 90° face.
    const skySize = float(material.skyTarget.width)
    const sky = cubeTexture(
      material.skyTarget.texture,
      reflected,
      log2(max(1, roughness.mul(skySize).mul(1.5))),
    )
    const localReflection = this.reflectorNode
    // The mirror covers the scenery; sky shows through where it is transparent.
    const reflection = localReflection.rgb
      .mul(mirrorShare)
      .add(sky.rgb.mul(float(1).sub(clamp(localReflection.a, 0, 1).mul(mirrorShare))))
    const bedDepthAt = (coordinate: typeof fieldUv) =>
      u.uBedHeight.sample(
        clamp(coordinate.mul(u.uBedFieldLayout.xy), halfTexel, u.uBedFieldLayout.xy.sub(halfTexel)),
      ).r
    const direction = refract(view.negate(), normal, 1 / WATER_IOR)
    const candidate = Fn(() => {
      const point = positionWorld.toVar()
      const depth = bedDepthAt(fieldUv).toVar()
      for (let i = 0; i < 4; i++) {
        point.assign(
          positionWorld.add(
            direction.mul(
              min(
                18,
                max(0.02, depth.add(positionWorld.y).add(0.035)).div(
                  max(0.25, direction.y.negate()),
                ),
              ),
            ),
          ),
        )
        depth.assign(bedDepthAt(fieldUvNode(point.xz)))
      }
      return point
    })()
    const projected = u.uBedViewProjection.mul(vec4(candidate, 1))
    const projectedUv = projected.xy.div(projected.w).mul(0.5).add(0.5).flipY()
    const captureEdge = min(
      min(projectedUv.x, projectedUv.y),
      min(float(1).sub(projectedUv.x), float(1).sub(projectedUv.y)),
    )
    const refrNudge = slope.mul(smoothstep(0.2, 1.5, bedDepthAt(fieldUv))).mul(0.012)
    const bedUv = clamp(projectedUv.add(refrNudge), u.uBedTexel, vec2(1).sub(u.uBedTexel))
    const bottomDepth = u.uBedDepth.sample(bedUv.mul(u.uBedAtlas.xy)).r
    const bottomPoint = u.uBedInverseViewProjection.mul(
      vec4(bedUv.flipY().mul(2).sub(1), clipDepth(bottomDepth), 1),
    )
    const actualBottom = bottomPoint.xyz.div(bottomPoint.w)
    const valid = float(1)
      .sub(smoothstep(-0.06, -0.035, actualBottom.y))
      .mul(float(1).sub(smoothstep(0.5, 2, actualBottom.sub(candidate).length())))
      .mul(smoothstep(0, 0.045, captureEdge))
    const path = min(40, candidate.sub(positionWorld).length())
    const depth = bedDepthAt(fieldUvNode(candidate.xz))
    const nearShallow = float(1)
      .sub(smoothstep(2.8, 6, depth))
      .mul(float(1).sub(smoothstep(24, 48, cameraPosition.xz.sub(p).length())))
    const clarity = max(u.uWaterClarity.mul(nearShallow.mul(0.1).add(0.9)), reveal)
    // A clear, temperate lake: pure water absorbs red (about 0.35 /m) far more than green, and
    // a little phytoplankton and dissolved matter take some blue, so light through it turns
    // green-teal and the bed stays visible a few metres down (Secchi depth about 4–5 m).
    // Murky water after rain absorbs more across the board.
    const absorption = mix(vec3(0.72, 0.45, 0.5), vec3(0.36, 0.16, 0.15), clarity)
    const transmission = exp(absorption.mul(path).negate())
    const bedBlur = u.uBedTexel.mul(mix(1.1, 0.18, clarity))
    const bedTap = (coordinate: typeof bedUv) =>
      u.uBedColor.sample(
        clamp(coordinate, u.uBedTexel, vec2(1).sub(u.uBedTexel)).mul(u.uBedAtlas.xy),
      )
    const chromaVec = slope.div(max(0.08, slope.length())).mul(u.uBedTexel.x).mul(1.5)
    const bed = lowPower
      ? bedTap(bedUv)
          .rgb.mul(0.4)
          .add(bedTap(bedUv.add(bedBlur)).rgb.mul(0.3))
          .add(bedTap(bedUv.sub(bedBlur)).rgb.mul(0.3))
      : vec3(bedTap(bedUv.sub(chromaVec)).r, bedTap(bedUv).g, bedTap(bedUv.add(chromaVec)).b)
    const sunlit = inputs ? cloudShadow(positionWorld, inputs.cloud) : float(1)
    const lightGate = inputs ? mix(mix(0.25, 0.8, u.uNight), 1, sunlit) : float(1)
    const scatter = u.uWaterScatter.rgb
      .mul(lightGate)
      .mul(mix(vec3(1.1, 1.05, 0.85), vec3(1.05, 1, 0.8), u.uWaterClarity))
    const shallow = float(1).sub(smoothstep(0.3, 3.2, depth))
    const scatterBody = scatter
      .mul(mix(vec3(1), vec3(0.22, 0.42, 0.44), smoothstep(2, 6, depth).mul(mix(0.35, 1, clarity))))
      .mul(mix(vec3(1), vec3(0.4, 0.6, 0.72), u.uNight.mul(shallow)))
    const bedVeil = float(1).sub(clamp(clarity, 0, 1))
    const bedLuminance = dot(bed, vec3(0.2126, 0.7152, 0.0722))
    const bedMuted = mix(bed, vec3(bedLuminance), bedVeil.mul(0.75)).mul(mix(1, 0.7, bedVeil))
    const litBed = bedMuted
      .mul(exp(absorption.mul(depth).negate()))
      .mul(mix(vec3(1), vec3(0.17, 0.3, 0.44).mul(shallow.mul(0.9).add(0.1)), u.uNight))
    const transmitted = mix(
      scatterBody,
      litBed.mul(transmission).add(scatterBody.mul(vec3(1).sub(transmission))),
      valid,
    )
    const fishUv = clamp(screenUV.add(normal.xz.mul(0.007)), 0.001, 0.999)
    const fishAtlasUv = vec2(0, u.uBedAtlas.y).add(fishUv.mul(u.uBedAtlas.zw))
    const fish = u.uBedColor.sample(fishAtlasUv)
    const fishDepth = u.uBedDepth.sample(fishAtlasUv).r
    const fishPoint = u.uFishInverseViewProjection.mul(
      vec4(fishUv.flipY().mul(2).sub(1), clipDepth(fishDepth), 1),
    )
    const fishPath = max(0, float(-0.035).sub(fishPoint.y.div(fishPoint.w)))
      .mul(WATER_IOR)
      .div(max(0.35, direction.y.negate()))
    const fishTransmission = exp(absorption.mul(fishPath).negate())
    const fishVeil = exp(fishPath.mul(-0.25))
    const fishWeight = fish.a.mul(fishVeil)
    const waterColumn = transmitted
      .mul(float(1).sub(fishWeight))
      .add(fish.rgb.mul(fishTransmission).mul(fishVeil))
      .add(scatterBody.mul(vec3(1).sub(fishTransmission)).mul(fishWeight))
    const window = float(1)
      .sub(smoothstep(30, 85, viewDist))
      .mul(u.uWaterClarity)
      .mul(u.uWaterClarity)
    // Near the camera the reflection is held below Fresnel so the shallow bed shows through, but
    // only to 0.4: at 20–30 m from a 2.5 m eye, Fresnel is already 0.3–0.5, and dark humic water
    // hides its bed past a couple of metres anyway, so a lower cap made mid-distance water glassy.
    const dayFloor = mix(0.4, 1, float(1).sub(clamp(clarity, 0, 1)))
    const reflectance = mix(fresnel, min(fresnel, mix(dayFloor, 0.1, u.uNight)), window)
    const shorePixel = min(1, fwidth(shore)),
      distance = max(0, shore)
    const crest = smoothstep(-0.018, 0.04, field.x.add(state.x))
    const impact = smoothstep(0.008, 0.12, field.w.add(state.y).abs())
    const arrival = crest.mul(mix(0.65, 1, impact))
    const tangent = vec2(shoreNormal.y.negate(), shoreNormal.x)
    const anchor = p.sub(shoreNormal.mul(distance))
    const patches = contactNoise(anchor.mul(0.9).add(tangent.mul(u.uTime).mul(0.045)))
    // Retained foam gathers in broken rafts even between crests; waves push it
    // farther off the bank. Keep enough distant coverage to read across the lake.
    const nominal = mix(0.45, 1.4, arrival).mul(mix(0.55, 1.15, patches))
    const width = max(nominal, shorePixel.mul(1.6))
    const coverage = min(1, nominal.div(width)).sqrt()
    const contact = float(1).sub(
      smoothstep(width.mul(0.25), width.add(shorePixel.mul(0.5)), distance),
    )
    const flow = p
      .sub(shoreNormal.mul(u.uTime.mul(0.16).add(crest.mul(0.12))))
      .sub(tangent.mul(sin(u.uTime.mul(0.35).add(patches.mul(6)))).mul(0.09))
    const lace = contactNoise(flow.mul(3.2))
    const grain = mix(contactNoise(flow.mul(16)), 0.5, smoothstep(0.035, 0.18, footprint))
    const breakup = smoothstep(0.24, 0.67, lace.add(grain.mul(0.18)))
    const residual = mix(0.22, 0.68, smoothstep(0.25, 0.7, patches))
    const breakEnergy = smoothstep(0.08, 0.35, incidentSlope.length().add(state.y.abs().mul(0.45)))
    const shallowBreak = float(1).sub(smoothstep(0.4, 2, depth))
    const film = contact
      .mul(mix(residual, 0.9, arrival))
      .mul(mix(0.2, 1, breakup))
      .add(contact.mul(shallowBreak).mul(breakEnergy).mul(0.28))
      .mul(coverage)
    const crawl = sin(anchor.dot(tangent).mul(2.5).add(u.uTime.mul(1.1))).mul(0.12)
    const front = float(1).sub(
      smoothstep(
        shorePixel.mul(0.25).add(0.07),
        shorePixel.mul(0.6).add(0.19),
        distance.sub(width.mul(0.7)).add(crawl).abs(),
      ),
    )
    const fragments = front
      .mul(arrival.mul(0.75).add(0.25))
      .mul(smoothstep(0.38, 0.7, lace))
      .mul(float(1).sub(smoothstep(1.2, 1.9, distance)))
    const meniscus = Fn(() => {
      const total = float(0).toVar()
      for (let i = 0; i < FLOATER_SLOTS; i++) {
        const floater = u.uFloaters.element(i)
        If(floater.w.greaterThan(0), () => {
          const ringWidth = floater.z.mul(0.16).add(0.004)
          const ring = p.sub(floater.xy).length().sub(floater.z).div(ringWidth)
          total.addAssign(exp(ring.pow2().negate()).mul(floater.w).mul(0.32))
        })
      }
      return total
    })()
    const whitewater = min(
      0.97,
      film.add(fragments.mul(0.8)).add(rain.a).add(wakeFoam).add(meniscus),
    )
    // Ice shades as a milky share of the surface: no foam gathers on it, and what stays clear
    // still mirrors the bank.
    const foam = ice ? whitewater.mul(ice.x.oneMinus()).add(ice.y) : whitewater
    // Sun and moon glitter as a glitter path (Cox and Munk): the shaded normal already carries
    // the resolved waves, and the facets below a pixel spread around it with a slope variance,
    // so the path is a smooth column under the light rather than glints salting the whole lake.
    const halfVector = normalize(u.uLightDirection.add(view))
    const cosHalf = clamp(normal.dot(halfVector), 0.05, 1)
    const tanHalf2 = float(1).sub(cosHalf.mul(cosHalf)).div(cosHalf.mul(cosHalf))
    // The moon's path runs longer: it stands higher over the frame than the low sun, so the
    // near water reflects it only through steeper facets.
    const slopeVariance = mix(
      mix(0.006, 0.02, u.uWaterAgitation),
      mix(0.032, 0.07, u.uWaterAgitation),
      u.uNight,
    )
    const glitterPath = exp(tanHalf2.div(slopeVariance).negate()).div(cosHalf.pow(4))
    // Inside the path, the facets that face the sun exactly flash as short dashes along the
    // wave crests (across the view, so foreshortening leaves them flat), and they twinkle as
    // the crests move. Below a pixel they resolve to their mean, so far water glows evenly.
    const across = normalize(vec2(view.z, view.x.negate()))
    const toward = vec2(across.y.negate(), across.x)
    const dash = vec2(p.dot(across).mul(7), p.dot(toward).mul(34))
    const flicker = contactNoise(dash.add(vec2(u.uTime.mul(0.9), u.uTime.mul(-1.7)))).mul(
      contactNoise(dash.mul(1.7).add(vec2(u.uTime.mul(-1.3), u.uTime.mul(2.1)).add(17.3))),
    )
    const facets = smoothstep(0.42, 0.75, flicker)
    const resolved = smoothstep(0.6, 0.25, footprint.mul(34))
    // By night the unresolved mean gives way to separate glints: moonlight on small waves is a
    // scatter of points, not a sheet.
    const sparkle = mix(
      mix(float(0.16), facets.mul(0.5).add(0.04), u.uNight),
      facets.mul(1.6),
      resolved,
    )
    const glitter = glitterPath
      .mul(sparkle)
      .mul(mix(0.11, 1, u.uNight))
      .mul(u.uLightColor.rgb)
      .mul(sunlit)
      .mul(u.uDirectSun)
    const sssDepth = float(1).sub(smoothstep(0, 3.5, depth))
    const sssDirection = normalize(u.uLightDirection.negate().add(normal.mul(WATER_IOR - 1)))
    const sss = clamp(view.dot(sssDirection), 0, 1)
      .pow(6)
      .mul(sssDepth)
      .mul(mix(0.3, 1, clarity))
      .mul(u.uLightColor.rgb)
      .mul(sunlit)
      // Light through a wave crest of clear lake water comes out a pale green.
      .mul(vec3(0.5, 0.9, 0.7))
      .mul(0.05)
    const downFace = clamp(normal.dot(view), 0, 1).pow(2)
    const shaftBands = sin(
      p
        .dot(vec2(0.8, 0.6))
        .mul(2.2)
        .add(u.uTime.mul(0.2))
        .add(sin(p.dot(vec2(-0.3, 0.9)).mul(0.7).add(u.uTime.mul(0.09))).mul(2)),
    )
      .mul(0.5)
      .add(0.5)
      .pow(3)
    const shaftDepth = smoothstep(0.4, 1.2, depth).mul(float(1).sub(smoothstep(3.5, 6, depth)))
    const shaftFlicker = contactNoise(p.mul(0.3).add(u.uTime.mul(0.12)))
      .mul(0.5)
      .add(0.75)
    const shafts = shaftBands
      .mul(downFace)
      .mul(float(1).sub(u.uNight))
      .mul(shaftDepth)
      .mul(mix(0.35, 1, clarity))
      .mul(u.uLightColor.rgb)
      .mul(sunlit)
      .mul(0.12)
      .mul(shaftFlicker)
    material.waterLighting.foamNode = foam
    material.waterLighting.roughnessNode = roughness
    material.waterLighting.worldNormalNode = normal
    const foamTint = vec3(0.95, 0.98, 0.97)
    material.colorNode = (ice ? mix(foamTint, ICE_TINT, ice.x) : foamTint).mul(foam)
    const radiance = mix(
      waterColumn,
      reflection,
      mix(reflectance, min(reflectance, 0.16), reveal.mul(0.85)),
    )
      .mul(float(1).sub(foam))
      .add(
        pointerLightAt(positionWorld, normal, u)
          .mul(fresnel.mul(0.035).add(0.006))
          .mul(float(1).sub(foam.mul(0.65))),
      )
      .add(pointerLanternGlint(positionWorld, normal, view, u).mul(fresnel).mul(float(1).sub(foam)))
      .add(glitter.mul(float(1).sub(foam)).mul(lightGate))
      .add(sss.mul(float(1).sub(foam)).mul(lightGate))
      .add(shafts.mul(float(1).sub(foam)).mul(lightGate))
    // The lake has no diffuse sky light of its own: ice takes the mean radiance of the sky above.
    material.emissiveNode = ice
      ? radiance.add(
          cubeTexture(material.skyTarget.texture, vec3(0, 1, 0), log2(skySize))
            .rgb.mul(ICE_TINT)
            .mul(ice.y),
        )
      : radiance
  }

  private readonly skyCamera = new CubeCamera(0.1, 10, this.material.skyTarget)
  /**
   * Renders `sky` (a scene holding only the sky dome) into the given faces of the reflected-sky
   * cube (all six by default), in CubeCamera order: +X, -X, +Y, -Y, +Z, -Z. Mipmaps are built
   * once, with the last face.
   */
  captureSky(renderer: WebGPURenderer, sky: Scene, faces: readonly number[] = ALL_FACES) {
    const camera = this.skyCamera
    if (camera.coordinateSystem !== renderer.coordinateSystem) {
      camera.coordinateSystem = renderer.coordinateSystem
      camera.updateCoordinateSystem()
    }
    camera.updateMatrixWorld()
    const target = this.material.skyTarget
    const previous = renderer.getRenderTarget(),
      previousFace = renderer.getActiveCubeFace(),
      previousMip = renderer.getActiveMipmapLevel()
    const mipmaps = target.texture.mipmapsAutoUpdate
    try {
      for (const [index, face] of faces.entries()) {
        const faceCamera = camera.children[face]
        if (!(faceCamera instanceof Camera)) throw new Error('Missing sky cube camera')
        target.texture.mipmapsAutoUpdate = mipmaps && index === faces.length - 1
        renderer.setRenderTarget(target, face)
        renderer.render(sky, faceCamera)
      }
    } finally {
      target.texture.mipmapsAutoUpdate = mipmaps
      renderer.setRenderTarget(previous, previousFace, previousMip)
    }
  }
  /** Prepares the sky cube's pipelines; the sky shares its material with the main view. */
  compileSky(renderer: WebGPURenderer, sky: Scene) {
    const camera = this.skyCamera.children[0]
    if (!(camera instanceof Camera)) throw new Error('Missing sky cube camera')
    if (this.skyCamera.coordinateSystem !== renderer.coordinateSystem) {
      this.skyCamera.coordinateSystem = renderer.coordinateSystem
      this.skyCamera.updateCoordinateSystem()
    }
    this.skyCamera.updateMatrixWorld()
    const previous = renderer.getRenderTarget(),
      face = renderer.getActiveCubeFace(),
      mip = renderer.getActiveMipmapLevel()
    try {
      renderer.setRenderTarget(this.material.skyTarget, 0)
      return renderer.compileAsync(sky, camera)
    } finally {
      renderer.setRenderTarget(previous, face, mip)
    }
  }

  private readonly reflectionFrame = new NodeFrame()
  /** Mirror pass for `camera`; call before the view that draws this surface. */
  renderReflection(renderer: WebGPURenderer, scene: Scene, camera: Camera) {
    if (!this.visible || !this.layers.test(camera.layers)) return
    const frame = this.reflectionFrame
    frame.renderer = renderer
    frame.scene = scene
    frame.camera = camera
    frame.material = this.material
    this.reflectorNode.reflector.updateBefore(frame)
  }
  getReflectionCamera(camera: Camera) {
    return this.reflectorNode.reflector.getVirtualCamera(camera)
  }
  setReflectionScale(scale: number) {
    this.reflectorNode.reflector.resolutionScale = scale
  }
  getRenderTarget(camera: Camera) {
    return this.reflectorNode.reflector.getRenderTarget(camera)
  }
  override dispose() {
    super.dispose()
    this.reflectorNode.dispose()
    this.material.dispose()
  }
}

export function createLakeReflector(
  geometry: BufferGeometry,
  lowPower: boolean,
  inputs?: LakeInputs,
) {
  return new LakeReflector(geometry, lowPower, inputs)
}
