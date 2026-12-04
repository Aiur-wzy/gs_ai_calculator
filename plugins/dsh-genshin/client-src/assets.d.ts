declare module 'virtual:genshin-editor' {
  const gzipBase64: string
  export default gzipBase64
}
declare module 'virtual:genshin-readonly-presentation' {
  const presentation: {effects:{describe:Parameters<typeof import('./plan').readPlanDocument>[1]},display:object}
  export default presentation
}
