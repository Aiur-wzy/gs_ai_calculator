// Shared by the actual browser and Node Host. The Python Worker parses JSON
// integers exactly. Reject integers that the JavaScript preview cannot present
// faithfully, instead of opening or submitting a different value.
export function readPlanFile(bytes) {
  let source
  try {
    source = new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  } catch {
    throw Object.assign(new Error('方案文件不是有效的 UTF-8 文本。'),{code:'invalid_plan_encoding'})
  }
  return JSON.parse(source, (key, value, context) => {
    if(typeof value !== 'number') return value
    let precise = Number.isFinite(value)
    if(precise && Number.isInteger(value) && !Number.isSafeInteger(value)){
      // Decimal/exponent JSON numbers use floating-point semantics in Python.
      // Integer tokens, including IDs, retain every digit there.
      const token=context?.source
      if(!token) precise=false
      else if(/^-?\d+$/.test(token)){
        const shown=String(value)
        precise=/^-?\d+$/.test(shown) && shown===token && BigInt(value)===BigInt(token)
      }
    }
    if(!precise) throw Object.assign(new Error('字段「'+(key || '数值')+'」超出工作台可以准确显示的数值范围。请用 App CLI 处理原文件。'),
      {code:'unsupported_plan_number'})
    return value
  })
}

// A validated native document can go in the existing protocol's JSON object
// slot verbatim. In particular, 1.0 must reach Python as 1.0, and a BOM at the
// start of a standalone file has no place inside an enclosing JSON frame.
export class NativePlanFile {
  constructor(bytes) {
    const doc=readPlanFile(bytes)
    if(doc?.kind!=='genshin-plan') throw Object.assign(new Error('需要原生输入文件。'),{code:'invalid_plan'})
    this.content=bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf ? bytes.subarray(3) : bytes
  }
}
