import {Blob as FileBlob} from 'node:buffer'
import {afterEach,expect,it,vi} from 'vitest'
import {saveReviewFile} from '../../../plugins/dsh-genshin/client-src/review-file'

const bytes=new Uint8Array([123,125])
afterEach(()=>vi.unstubAllGlobals())

it('a writer abort after selecting a name does not claim the user cancelled',async()=>{
  vi.stubGlobal('showSaveFilePicker',async()=>({
    name:'report.json',createWritable:async()=>{throw new DOMException('write failed','AbortError')},
  }))
  expect(await saveReviewFile('report.json',async()=>bytes)).toContain('未能核实写入')
})

it('the browser reads the actual file and catches same-size corruption',async()=>{
  let saved=new Uint8Array([91,93])
  vi.stubGlobal('showSaveFilePicker',async()=>({
    createWritable:async()=>({write:async()=>{},close:async()=>{},abort:async()=>{}}),
    getFile:async()=>Object.assign(new FileBlob([saved]),{name:'report.json'}),
  }))
  expect(await saveReviewFile('report.json',async()=>bytes)).toContain('未能核实写入')
  saved=bytes
  expect(await saveReviewFile('report.json',async()=>bytes)).toContain('已保存并读回')
})

it('the desktop saves the selected revision locally and shows its verified destination',async()=>{
  const read=vi.fn(async()=>bytes)
  const saveCopy=vi.fn(async()=>({ok:true,value:{saved:true,path:'D:/example/report.json'}}))
  const text=await saveReviewFile('report.json',read,{api:{saveCopy},source:'result',ticket:'card'})
  expect(saveCopy).toHaveBeenCalledWith('result','card','','report.json')
  expect(text).toContain('D:/example/report.json')
  expect(read).not.toHaveBeenCalled()
})
