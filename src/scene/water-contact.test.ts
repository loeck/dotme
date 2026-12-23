import { describe, expect, it } from 'vitest'

import { sampleContactHeight, sampleWaterContact } from './water-surface'
import { WindModel } from './wind'

describe('contact height', () => {
  it('matches the full contact sample in calm, wind and gale, at every footprint', () => {
    const winds = [
      undefined,
      new WindModel(3, { meanSpeed: 0.6 }).sample(12),
      new WindModel(3, { meanSpeed: 9, gustSpeed: 16 }).sample(41),
    ]
    for (const wind of winds)
      for (const footprint of [0, 0.08, 0.4, 2])
        for (let i = 0; i < 40; i++) {
          const x = Math.sin(i * 12.9) * 30,
            z = Math.cos(i * 7.3) * 30,
            time = i * 3.7
          expect(sampleContactHeight(x, z, time, wind, footprint)).toBeCloseTo(
            sampleWaterContact(x, z, time, wind, footprint)[0],
            12,
          )
        }
  })
})
