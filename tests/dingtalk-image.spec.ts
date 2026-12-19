import { expect,it } from 'vitest'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { imageReader } from '../src/app/dingtalk-image.ts'

it.each(['read','wrong sender','too large','offline'])('bounds, verifies and cleans image reads / %s', async mode=>{
  let dir='', downloads=0, ocr=0
  const origin={messageId:'m',senderId:'author',conversationId:'private'}
  const read=imageReader({cli:'fake',profile:'org:me'},new AbortController().signal,async(binary,args,{cwd})=>{
    if (binary==='fake') {
      dir=cwd!
      downloads++
      expect(args).toContain('org:me')
      if(mode==='offline') throw Error('private')
      mkdirSync(join(dir,'images'))
      writeFileSync(join(dir,'images','sample'),Buffer.alloc(mode==='too large'?9000000:5))
      return {code:0,stderr:'',stdout:JSON.stringify({messages:[mode==='wrong sender'?{...origin,senderId:'other'}:origin]})}
    }
    ocr++
    return {code:0,stderr:'',stdout:'测试文字'}
  })
  const [a,b]=await Promise.all([read(origin),read(origin)])
  expect(a).toEqual(b)
  expect(a.status).toBe(mode==='read'?'uncertain':'unavailable')
  expect(downloads).toBe(1)
  expect(ocr).toBe(mode==='read'?1:0)
  expect(existsSync(dir)).toBe(false)
})
