import { WebGPURenderer } from 'three/webgpu'

import { canvasPixelRatio, isLowPowerDevice } from '../scene/device-profile'

export type GraphicsBackend = 'webgpu' | 'webgl'
/** `auto` prefers WebGPU and falls back to WebGL 2; `webgl` never requests an adapter. */
export type BackendPreference = 'auto' | 'webgl'

/** Owns the sole renderer; scenes only borrow it. */
export class GpuRuntime {
  readonly renderer: WebGPURenderer
  readonly backend: GraphicsBackend
  private disposed = false
  private initialized = false
  private release: Promise<void> | undefined
  onFailure: (() => void) | undefined

  readonly canvas: HTMLCanvasElement
  private readonly device: GPUDevice | undefined

  private constructor(
    canvas: HTMLCanvasElement,
    device: GPUDevice | undefined,
    context: WebGL2RenderingContext | undefined,
  ) {
    this.device = device
    this.canvas = canvas
    this.backend = device ? 'webgpu' : 'webgl'
    this.renderer = new WebGPURenderer({
      canvas,
      antialias: false,
      alpha: false,
      ...(device ? { device } : { forceWebGL: true, context }),
    })
    const lost = () => {
      if (!this.disposed) this.onFailure?.()
    }
    this.renderer.onDeviceLost = lost
    const reportError = this.renderer.onError.bind(this.renderer)
    this.renderer.onError = (error) => {
      reportError(error)
      lost()
    }
    void device?.lost.then(lost)
  }

  static async create(
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
    preference: BackendPreference = 'auto',
  ) {
    signal.throwIfAborted()
    const { device, fallback } =
      preference === 'webgl' ? { device: undefined, fallback: false } : await requestDevice(signal)
    let context: WebGL2RenderingContext | undefined
    if (!device) {
      await restoreWebGLContext(canvas, signal)
      context = acquireWebGLContext(canvas)
    }
    const runtime = new GpuRuntime(canvas, device, context)
    const abort = () => {
      void runtime.dispose()
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      await runtime.renderer.init()
      runtime.initialized = true
      signal.throwIfAborted()
      runtime.resize()
      const expected = runtime.backend === 'webgpu' ? 'isWebGPUBackend' : 'isWebGLBackend'
      if (!(expected in runtime.renderer.backend)) throw new Error('Graphics initialization failed')
      if (!device) retainWebGLContext(canvas)
      canvas.dataset.backend = runtime.backend
      canvas.dataset.fallbackAdapter = String(fallback)
      return runtime
    } catch (error) {
      await runtime.dispose()
      // Renderer.dispose() deliberately skips an incompletely initialized backend.
      if (!runtime.initialized) {
        const backend = runtime.renderer.backend
        if (hasDispose(backend)) {
          try {
            await backend.dispose()
          } catch {
            /* A failed device may already be gone. */
          }
        }
      }
      device?.destroy()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  resize() {
    if (this.disposed) return
    this.renderer.setPixelRatio(canvasPixelRatio(isLowPowerDevice()))
    this.renderer.setSize(Math.max(1, innerWidth), Math.max(1, innerHeight), false)
  }

  dispose(): Promise<void> {
    this.disposed = true
    this.onFailure = undefined
    if (this.initialized)
      this.release ??= Promise.resolve()
        .then(() => this.renderer.dispose())
        .catch(() => {})
        .finally(() => this.device?.destroy())
    return this.release ?? Promise.resolve()
  }
}

/** A WebGPU device, or undefined when the browser can only offer WebGL 2. */
async function requestDevice(signal: AbortSignal) {
  const adapter = await navigator.gpu
    ?.requestAdapter({ powerPreference: 'high-performance' })
    .catch(() => null)
  signal.throwIfAborted()
  if (!adapter) return { device: undefined, fallback: false }
  const requiredFeatures: GPUFeatureName[] = []
  for (const feature of ['float32-filterable', 'timestamp-query'] as const)
    if (adapter.features.has(feature)) requiredFeatures.push(feature)
  const device = await adapter.requestDevice({ requiredFeatures }).catch(() => undefined)
  if (device) window.addEventListener('unhandledrejection', ignoreDroppedInstance)
  if (signal.aborted) {
    device?.destroy()
    signal.throwIfAborted()
  }
  return { device, fallback: isFallbackAdapter(adapter) }
}

/**
 * When the browser's GPU process dies during a compilation, three leaves the rejected error scope
 * unhandled. `device.lost` already reports that failure and reveals the static profile.
 */
function ignoreDroppedInstance(event: PromiseRejectionEvent) {
  const reason: unknown = event.reason
  if (
    reason instanceof DOMException &&
    reason.name === 'OperationError' &&
    reason.message === 'Instance dropped in popErrorScope'
  )
    event.preventDefault()
}

/** Absent from older WebGPU declarations; a missing flag means a real adapter. */
function isFallbackAdapter(adapter: object) {
  return 'isFallbackAdapter' in adapter && adapter.isFallbackAdapter === true
}

/** Three's WebGL backend dereferences a null context instead of reporting it. */
function acquireWebGLContext(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('webgl2', { antialias: false })
  if (!context) throw new Error('WebGL 2 unavailable')
  return context
}

const webglContexts = new WeakMap<HTMLCanvasElement, WEBGL_lose_context>()

/** The WebGL backend loses the canvas context on dispose; keep it restorable for page restoration. */
function retainWebGLContext(canvas: HTMLCanvasElement) {
  if (webglContexts.has(canvas)) return
  const control = canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')
  if (!control) return
  webglContexts.set(canvas, control)
  canvas.addEventListener('webglcontextlost', (event) => event.preventDefault())
}

async function restoreWebGLContext(canvas: HTMLCanvasElement, signal: AbortSignal) {
  const control = webglContexts.get(canvas)
  if (!control || !canvas.getContext('webgl2')?.isContextLost()) return
  const restored = new Promise((resolve) => {
    canvas.addEventListener('webglcontextrestored', resolve, { once: true })
  })
  control.restoreContext()
  await restored
  signal.throwIfAborted()
}

function hasDispose(value: object): value is { dispose(): unknown } {
  return 'dispose' in value && typeof value.dispose === 'function'
}
