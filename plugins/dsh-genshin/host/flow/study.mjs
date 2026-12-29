// Optional, independently negotiated overlays. Never infer a worker's ability
// from an application version or send private parameters just to probe it.
const keys=['mechanics','followup']
export function studyConfig(value) {
  if(value && typeof value==='object' && !Array.isArray(value) &&
      Object.keys(value).length===keys.length &&
      keys.every(k=>Object.hasOwn(value,k) && typeof value[k]==='boolean'))
    return Object.freeze({mechanics:value.mechanics,followup:value.followup})
}

function advertises(hello,method,...features) {
  return Array.isArray(hello?.methods) && hello.methods.includes(method) &&
    Array.isArray(hello.features) && features.every(f=>hello.features.includes(method+'.'+f+'.v1'))
}

export function supportsMechanics(hello,pilots,study,method='candidate.inspect') {
  if(study?.mechanics!==true || pilots?.sources!==true ||
      !advertises(hello,'candidate.inspect','evidence','evidence.sources','evidence.sources.effects'))return false
  if(method==='candidate.inspect')return true
  if(method==='candidate.preflight')return advertises(hello,method,'selected_rules','source_effects')
  return method==='candidate.progress' && advertises(hello,method,'pilot_facts','source_effects')
}

// These two bits denote complete end-to-end availability. Individual reads
// still negotiate their own subset against the selected run's actual worker.
export function studyCapabilities(hello,pilots,study) {
  return {
    mechanics:supportsMechanics(hello,pilots,study,'candidate.preflight') &&
      supportsMechanics(hello,pilots,study,'candidate.progress'),
    followup:study?.followup===true && pilots?.actions===true && pilots?.impact===true &&
      advertises(hello,'candidate.inspect','evidence','evidence.requirements','evidence.impact',
        'evidence.recheck','pilot_facts','income_locator') &&
      advertises(hello,'candidate.progress','pilot_facts','recheck')
  }
}
