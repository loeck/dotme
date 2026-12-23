import { describe, expect, it } from 'vitest'

import { sortFrontToBack } from './draw-order'

const eye = { x: 0, y: 0, z: 0 }
/** One triangle per depth, its three vertices at that distance along -z. */
const mesh = (depths: readonly number[]) => ({
  positions: Float32Array.from(depths.flatMap((d) => [0, 0, -d, 0, 0, -d, 0, 0, -d])),
  indices: Uint32Array.from(depths.flatMap((_, i) => [i * 3, i * 3 + 1, i * 3 + 2])),
})

describe('front-to-back index order', () => {
  it('draws the nearest group first and keeps each triangle intact', () => {
    const { positions, indices } = mesh([30, 2, 12, 5])
    sortFrontToBack(indices, positions, 3, eye)
    expect([...indices]).toEqual([3, 4, 5, 9, 10, 11, 6, 7, 8, 0, 1, 2])
  })

  it('keeps groups together, equal distances in order, and a short last group', () => {
    const { positions, indices } = mesh([9, 40, 9, 9, 1])
    sortFrontToBack(indices, positions, 6, eye)
    expect([...indices]).toEqual([12, 13, 14, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  })

  it('leaves empty and single-group meshes alone', () => {
    expect(sortFrontToBack(new Uint32Array(), new Float32Array(), 3)).toHaveLength(0)
    const { positions, indices } = mesh([4])
    expect([...sortFrontToBack(indices, positions, 3)]).toEqual([0, 1, 2])
  })
})
