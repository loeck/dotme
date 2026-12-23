import { InspectorBase, PerspectiveCamera, RenderTarget, Scene } from 'three/webgpu'
import { expect, it } from 'vitest'

import { required } from '../invariant'
import { SceneRenderDiagnostics } from './diagnostics'
import type { GpuCaptureRenderer } from './diagnostics'

/** A fake GPU: each context's pass takes `times[uid]` and is caught by every running timer. */
function createRenderer(times: Map<string, number>, features = true) {
  const running = new Set<{ delta: number }>()
  const inspector = new InspectorBase()
  inspector.beginRender = (uid: string) => {
    for (const timer of running) timer.delta += times.get(uid) ?? 0
  }
  const renderer: GpuCaptureRenderer = {
    inspector,
    hasFeature: () => features,
    createTimer: () => {
      const time = { delta: 0 }
      return {
        begin: () => running.add(time),
        end: () => {
          running.delete(time)
          return Promise.resolve(time)
        },
      }
    },
  }
  return { renderer, inspector, running }
}

function renderInto(inspector: InspectorBase, uid: string) {
  inspector.beginRender(uid, new Scene(), new PerspectiveCamera(), new RenderTarget(1, 1))
  inspector.finishRender(uid)
}

it('records cpu samples without gpu attribution when no renderer is given', () => {
  const diagnostics = new SceneRenderDiagnostics()
  diagnostics.start()
  const frame = diagnostics.frameStart(100)
  const pass = diagnostics.begin('main', 3)
  diagnostics.end(pass, 9)
  diagnostics.frameEnd(frame)
  const capture = diagnostics.stop()
  expect(capture?.gpuAvailable).toBe(false)
  const sample = required(required(capture?.passes['main'])[0])
  expect(sample.renderCalls).toBe(6)
  expect(sample.gpuMs).toBeNull()
})

it('attributes gpu timestamps to the innermost open pass', async () => {
  const { renderer, inspector } = createRenderer(
    new Map([
      ['u1', 1],
      ['u2', 2],
      ['u3', 4],
    ]),
  )
  const diagnostics = new SceneRenderDiagnostics()
  diagnostics.start(renderer)
  const frame = diagnostics.frameStart(100)
  const main = diagnostics.begin('main', 0)
  renderInto(inspector, 'u1')
  const inner = diagnostics.begin('waterfall', 1)
  renderInto(inspector, 'u2')
  diagnostics.end(inner, 3)
  renderInto(inspector, 'u3')
  diagnostics.end(main, 5)
  diagnostics.frameEnd(frame)
  diagnostics.stop()
  const capture = await diagnostics.resolveGpu()
  expect(capture?.gpuAvailable).toBe(true)
  expect(required(required(capture?.passes['main'])[0]).gpuMs).toBe(5)
  expect(required(required(capture?.passes['waterfall'])[0]).gpuMs).toBe(2)
})

it('sums gpu time by target name, else by pass name, and records pass parents', async () => {
  const { renderer, inspector } = createRenderer(
    new Map([
      ['u1', 1],
      ['u2', 2],
      ['u3', 4],
      ['u4', 8],
    ]),
  )
  const shadow = new RenderTarget(1, 1)
  shadow.texture.name = 'shadow'
  const diagnostics = new SceneRenderDiagnostics()
  diagnostics.start(renderer)
  const frame = diagnostics.frameStart(100)
  const main = diagnostics.begin('main', 0)
  inspector.beginRender('u1', new Scene(), new PerspectiveCamera(), shadow)
  inspector.finishRender('u1')
  const inner = diagnostics.begin('view', 1)
  renderInto(inspector, 'u2')
  diagnostics.end(inner, 2)
  diagnostics.end(main, 2)
  const water = diagnostics.begin('water', 2)
  inspector.beginRender('u3', new Scene(), new PerspectiveCamera(), shadow)
  inspector.finishRender('u3')
  diagnostics.end(water, 3)
  // Renders outside any pass are neither timed nor attributed.
  renderInto(inspector, 'u4')
  diagnostics.frameEnd(frame)
  diagnostics.stop()
  const capture = await diagnostics.resolveGpu()
  expect(capture?.targets).toEqual({ shadow: 5, view: 2 })
  expect(required(capture?.passes['view'])[0]?.parent).toBe('main')
  expect(required(capture?.passes['main'])[0]?.parent).toBeNull()
})

it('stops timing and unwraps hooks after the gpu resolve', async () => {
  const { renderer, inspector, running } = createRenderer(new Map([['u1', 3]]))
  const diagnostics = new SceneRenderDiagnostics()
  diagnostics.start(renderer)
  diagnostics.stop()
  await diagnostics.resolveGpu()
  renderInto(inspector, 'u1')
  expect(running.size).toBe(0)
  diagnostics.start(renderer)
  const frame = diagnostics.frameStart(100)
  const pass = diagnostics.begin('main', 0)
  renderInto(inspector, 'u1')
  diagnostics.end(pass, 2)
  diagnostics.frameEnd(frame)
  diagnostics.stop()
  const capture = await diagnostics.resolveGpu()
  expect(required(required(capture?.passes['main'])[0]).gpuMs).toBe(3)
})

it('leaves gpu samples empty when the timestamp feature is unavailable', async () => {
  const { renderer, inspector, running } = createRenderer(new Map([['u1', 1]]), false)
  const diagnostics = new SceneRenderDiagnostics()
  diagnostics.start(renderer)
  const frame = diagnostics.frameStart(100)
  const pass = diagnostics.begin('main', 0)
  renderInto(inspector, 'u1')
  diagnostics.end(pass, 2)
  diagnostics.frameEnd(frame)
  diagnostics.stop()
  const capture = await diagnostics.resolveGpu()
  expect(capture?.gpuAvailable).toBe(false)
  expect(required(required(capture?.passes['main'])[0]).gpuMs).toBeNull()
  expect(running.size).toBe(0)
})

it('keeps a nested render out of the time of the one around it', async () => {
  const { renderer, inspector } = createRenderer(
    new Map([
      ['view', 5],
      ['shadow', 2],
    ]),
  )
  const shadow = new RenderTarget(1, 1)
  shadow.texture.name = 'shadow'
  const diagnostics = new SceneRenderDiagnostics()
  diagnostics.start(renderer)
  const frame = diagnostics.frameStart(100)
  const pass = diagnostics.begin('view', 0)
  inspector.beginRender('view', new Scene(), new PerspectiveCamera(), new RenderTarget(1, 1))
  inspector.beginRender('shadow', new Scene(), new PerspectiveCamera(), shadow)
  inspector.finishRender('shadow')
  inspector.finishRender('view')
  diagnostics.end(pass, 2)
  diagnostics.frameEnd(frame)
  diagnostics.stop()
  const capture = await diagnostics.resolveGpu()
  expect(capture?.targets).toEqual({ shadow: 2, view: 5 })
})
