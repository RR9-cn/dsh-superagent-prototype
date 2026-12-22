import { it, expect } from 'vitest'
import { holdRequest } from '../src/app/work-steps.ts'
it('takes only a short hold for 「等等」', () => {
  for (const text of ['等等', '等一下', '先别', '先别发', '等等！', 'wait', '别动']) expect(holdRequest(text)).toBe(true)
  for (const text of ['等等，先查日志', '不用做了', '等你忙完', '好']) expect(holdRequest(text)).toBe(false)
})
