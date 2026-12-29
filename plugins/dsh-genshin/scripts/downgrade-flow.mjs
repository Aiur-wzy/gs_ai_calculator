// Offline rollback only. The caller must stop the plugin before use.
// No default profile, no schema change and no replacement of an existing backup.
import {DatabaseSync} from 'node:sqlite'
import {resolve,basename,dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {lstatSync,realpathSync} from 'node:fs'
import {randomUUID} from 'node:crypto'

export function downgrade(path,apply=false) {
  if(!path || basename(path)!=='tasks.sqlite')throw Error('explicit_tasks_sqlite_required')
  const file=resolve(path)
  if(!lstatSync(file).isFile() || realpathSync(file)!==file)throw Error('invalid_task_store')
  const db=new DatabaseSync(file,{readOnly:!apply})
  try {
    const count=()=>db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE mode='flow'").get().n
    const found=count()
    if(!apply || !found)return {found,changed:0}
    const backup=join(dirname(file),'tasks.before-flow-rollback-'+randomUUID()+'.sqlite')
    db.prepare('VACUUM INTO ?').run(backup)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('ATTACH DATABASE ? AS prior').run(backup)
      for(const [a,b] of [['main','prior'],['prior','main']]){
        if(db.prepare('SELECT * FROM '+a+'.tasks EXCEPT SELECT * FROM '+b+'.tasks LIMIT 1').get())
          throw Error('store_changed_after_backup')
      }
      const {changes}=db.prepare("UPDATE tasks SET mode='off', version=version+1 WHERE mode='flow'").run()
      if(changes!==found || count()!==0)throw Error('unexpected_rollback_count')
      db.exec('COMMIT')
      return {found,changed:changes,backup}
    } catch(error) {db.exec('ROLLBACK');throw error}
  } finally {db.close()}
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [path,flag,...extra]=process.argv.slice(2)
  if(extra.length || flag && flag!=='--apply')throw Error('expected_tasks_sqlite_and_optional_apply')
  console.log(JSON.stringify(downgrade(path,flag==='--apply')))
}
