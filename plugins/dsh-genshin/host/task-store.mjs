import { randomUUID } from 'node:crypto'
import { digest } from './task-digest.mjs'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { recordDocument } from './task-document.mjs'
import { reviewChoice, reviewHeld } from './review-intent.mjs'

export { digest }
export const documentId = (session, document) => document === undefined
  ? session : 'document:' + digest([session, document])
export const modes = Object.freeze({off:'普通聊天',look:'资料问答',review:'复核',build:'自主拉表',flow:'编排拉表',optimize:'寻优'})
export const editable = mode => mode === 'build' || mode === 'flow' || mode === 'optimize'
export const validMode = value => typeof value === 'string' && Object.hasOwn(modes, value)

// Store only actual user turns in opted-in tasks. A document's revision,
// the user's requests and the mode selector have independent clocks.
export function taskStore(root, initial = 'off') {
  if (!validMode(initial)) throw Error('assistant_default_mode_invalid')
  const file = join(root, 'tasks.sqlite')
  let db
  function open(create) {
    if (db) return db
    if (!create && !existsSync(file)) return
    mkdirSync(root, {recursive:true})
    const conn = new DatabaseSync(file)
    try {
      conn.exec('PRAGMA busy_timeout=1500; CREATE TABLE IF NOT EXISTS tasks (session TEXT PRIMARY KEY, version INTEGER NOT NULL, mode TEXT NOT NULL, task TEXT)')
      return db = conn
    } catch (err) { conn.close(); throw err }
  }
  function load(id) {
    const row = open(false)?.prepare('SELECT * FROM tasks WHERE session=?').get(digest(id))
    if (!row) return {version:0, mode:initial, task:null}
    if (!validMode(row.mode)) throw Error('assistant_record_invalid')
    return {version:row.version, mode:row.mode, task:JSON.parse(row.task)}
  }
  function change(id, version, transform) {
    const conn = open(true)
    conn.exec('BEGIN IMMEDIATE')
    try {
      const row = load(id)
      if (row.version !== version) throw Error('assistant_mode_changed')
      transform(row)
      conn.prepare('INSERT OR REPLACE INTO tasks VALUES (?,?,?,?)')
        .run(digest(id),row.version,row.mode,JSON.stringify(row.task))
      conn.exec('COMMIT')
      return row
    } catch (err) { conn.exec('ROLLBACK'); throw err }
  }
  return {
    load,
    select(id, mode, version) {
      if (!validMode(mode)) throw Error('assistant_mode_invalid')
      return change(id,version,row => {row.mode=mode; row.version++})
    },
    remember(id, version, text, message, reset) {
      return change(id,version,row=>{
        if (!editable(row.mode)) throw Error('assistant_read_only')
        let task = row.task
        if (task?.turns.at(-1)?.message === message) return
        if (!task || reset) task = row.task = {id:randomUUID(),revision:0,turns:[],stage:'待建立方案',documents:[]}
        // The review preference belongs to this task even if its source turn
        // later leaves the bounded replay window. A reset starts a fresh task.
        const choice=reviewChoice(text)
        if(choice==='hold')task.reviewHeld=true
        else if(reviewHeld(task))task.reviewHeld=choice!=='request'
        task.revision++
        task.turns.push({message,text:text.slice(0,32768),truncated:text.length>32768,hash:digest(text)})
        if (task.turns.length>12) task.turns.splice(1,1)
      })
    },
    record(id, version, task, document, receipt) {
      return change(id,version,row=>{
        if (row.task?.id !== task.id || row.task.revision !== task.revision) throw Error('assistant_task_changed')
        recordDocument(row.task,document,receipt)
      })
    },
    close() { db?.close(); db=undefined },
  }
}
