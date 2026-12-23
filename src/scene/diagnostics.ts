import type { Camera, ComputeNode, InspectorBase, RenderTarget, Scene } from 'three/webgpu'

export type SceneGpuInfo = {
  programs: number
  frameCalls: number
  drawCalls: number
  triangles: number
  geometries: number
  textures: number
}

type ScenePassSample = {
  cpuMs: number
  renderCalls: number
  gpuMs: number | null
  /** The pass open around this one, so readers can rebuild the nesting. */
  parent: string | null
}
export type SceneRenderCapture = {
  intervalsMs: number[]
  frameCpuMs: number[]
  passes: Record<string, ScenePassSample[]>
  /** GPU time summed over the capture by render target texture name, else by pass name. */
  targets: Record<string, number>
  gpuAvailable: boolean
}

type PassStart = { sample: ScenePassSample; at: number; renderCalls: number }
type OpenPass = { name: string; sample: ScenePassSample }

/** Three's `GPUTimer`: the time from the first to the last pass issued while it runs. */
type GpuTimer = {
  begin: () => void
  end: () => Promise<{ delta: number } | null>
}

export type GpuCaptureRenderer = {
  readonly inspector: InspectorBase
  hasFeature: (name: string) => boolean
  createTimer: () => GpuTimer
}

/** A render or compute context in progress; `pass` is null outside every open pass. */
type OpenContext = { pass: OpenPass | null; label: string }
type InspectorHooks = Pick<
  InspectorBase,
  'beginRender' | 'finishRender' | 'beginCompute' | 'finishCompute'
>

type GpuSession = {
  inspector: InspectorBase
  hooksBefore: InspectorHooks
  createTimer: () => GpuTimer
  targets: SceneRenderCapture['targets']
  contexts: OpenContext[]
  running: GpuTimer | null
  readings: Promise<void>[]
}

const TIMESTAMP_FEATURE = 'timestamp-query'

/** Collect only while a benchmark is recording. */
export class SceneRenderDiagnostics {
  private static active: SceneRenderDiagnostics | null = null
  private capture: SceneRenderCapture | null = null
  private settled: SceneRenderCapture | null = null
  private gpu: GpuSession | null = null
  private openPasses: OpenPass[] = []
  private previousFrameAt: number | null = null

  start(renderer?: GpuCaptureRenderer) {
    this.teardownGpu()
    this.capture = {
      intervalsMs: [],
      frameCpuMs: [],
      passes: {},
      targets: {},
      gpuAvailable: false,
    }
    this.settled = null
    this.openPasses = []
    this.previousFrameAt = null
    if (renderer) this.setupGpu(renderer, this.capture)
  }

  stop(): SceneRenderCapture | null {
    const result = this.capture
    this.capture = null
    this.settled = result
    this.openPasses = []
    this.previousFrameAt = null
    return result
  }

  /** Drop any capture and unwrap the renderer, e.g. when its owner is disposed mid-capture. */
  dispose() {
    this.stop()
    this.settled = null
    this.teardownGpu()
  }

  async resolveGpu(): Promise<SceneRenderCapture | null> {
    const settled = this.settled
    const gpu = this.gpu
    this.teardownGpu()
    if (!settled) return null
    if (gpu) await Promise.all(gpu.readings)
    return settled
  }

  frameStart(now: number): number {
    if (!this.capture) return 0
    SceneRenderDiagnostics.active = this
    if (this.previousFrameAt !== null) this.capture.intervalsMs.push(now - this.previousFrameAt)
    this.previousFrameAt = now
    return performance.now()
  }

  frameEnd(start: number) {
    if (this.capture) this.capture.frameCpuMs.push(performance.now() - start)
    if (SceneRenderDiagnostics.active === this) SceneRenderDiagnostics.active = null
  }

  static beginActive(name: string, renderCalls: number): PassStart | null {
    return SceneRenderDiagnostics.active?.begin(name, renderCalls) ?? null
  }

  static endActive(start: PassStart | null, renderCalls: number) {
    SceneRenderDiagnostics.active?.end(start, renderCalls)
  }

  begin(name: string, renderCalls: number): PassStart | null {
    if (!this.capture) return null
    const parent = this.openPasses.at(-1)?.name ?? null
    const sample: ScenePassSample = { cpuMs: 0, renderCalls: 0, gpuMs: null, parent }
    this.openPasses.push({ name, sample })
    return { sample, at: performance.now(), renderCalls }
  }

  end(start: PassStart | null, renderCalls: number) {
    if (!start || !this.capture) return
    const pass = this.openPasses.pop()
    if (!pass) return
    start.sample.cpuMs = performance.now() - start.at
    start.sample.renderCalls = renderCalls - start.renderCalls
    ;(this.capture.passes[pass.name] ??= []).push(start.sample)
  }

  private setupGpu(renderer: GpuCaptureRenderer, capture: SceneRenderCapture) {
    if (!renderer.hasFeature(TIMESTAMP_FEATURE)) return
    const { inspector } = renderer
    const before: InspectorHooks = {
      beginRender: inspector.beginRender.bind(inspector),
      finishRender: inspector.finishRender.bind(inspector),
      beginCompute: inspector.beginCompute.bind(inspector),
      finishCompute: inspector.finishCompute.bind(inspector),
    }
    const session: GpuSession = {
      inspector,
      hooksBefore: before,
      createTimer: () => renderer.createTimer(),
      targets: capture.targets,
      contexts: [],
      running: null,
      readings: [],
    }
    const open = (label: (pass: OpenPass) => string) => {
      const pass = this.openPasses.at(-1) ?? null
      this.pauseTimer(session)
      session.contexts.push({ pass, label: pass ? label(pass) : '' })
      this.runTimer(session)
    }
    const close = () => {
      this.pauseTimer(session)
      session.contexts.pop()
      this.runTimer(session)
    }
    inspector.beginRender = (
      uid: string,
      scene: Scene,
      camera: Camera,
      renderTarget: RenderTarget,
    ) => {
      // Three passes null for the canvas; it and unnamed targets count toward their pass.
      const target: RenderTarget | null = renderTarget
      open((pass) => target?.texture.name || pass.name)
      before.beginRender(uid, scene, camera, renderTarget)
    }
    inspector.finishRender = (uid: string) => {
      close()
      before.finishRender(uid)
    }
    inspector.beginCompute = (uid: string, computeNode: ComputeNode) => {
      open((pass) => `${pass.name} compute`)
      before.beginCompute(uid, computeNode)
    }
    inspector.finishCompute = (uid: string) => {
      close()
      before.finishCompute(uid)
    }
    this.gpu = session
    capture.gpuAvailable = true
  }

  /**
   * A timer spans every pass issued while it runs, so only the innermost context has one: a nested
   * render (a shadow map inside the view) stops its parent's, and the parent resumes with another.
   */
  private runTimer(session: GpuSession) {
    if (!session.contexts.at(-1)?.pass) return
    session.running = session.createTimer()
    session.running.begin()
  }

  private pauseTimer(session: GpuSession) {
    const timer = session.running
    if (!timer) return
    session.running = null
    const context = session.contexts.at(-1)
    if (context) session.readings.push(this.readTimer(session, timer, context))
    else void timer.end()
  }

  private async readTimer(session: GpuSession, timer: GpuTimer, { pass, label }: OpenContext) {
    const time = await timer.end()
    if (!time || !pass) return
    pass.sample.gpuMs = (pass.sample.gpuMs ?? 0) + time.delta
    session.targets[label] = (session.targets[label] ?? 0) + time.delta
  }

  private teardownGpu() {
    const gpu = this.gpu
    this.gpu = null
    if (!gpu) return
    this.pauseTimer(gpu)
    Object.assign(gpu.inspector, gpu.hooksBefore)
  }
}

/** Debug-only scene groups that the perf panel removes one at a time to price them. */
export type SceneElimination = {
  groups: readonly string[]
  hide: (group: string | null) => void
}

declare global {
  interface Window {
    sceneElimination?: SceneElimination
    sceneGpuInfo?: () => SceneGpuInfo
    /**
     * Sends a flock now (`crow`, `gull`, `mallard`, `swift`, or one the hour picks), `nearer`
     * metres closer than usual over the lake; for captures.
     */
    sceneFlock?: (species?: string, nearer?: number) => boolean
    sceneRenderCapture?: {
      start: () => void
      stop: () => SceneRenderCapture | null
      resolveGpu: () => Promise<SceneRenderCapture | null>
    }
  }
}
