// Shared by authoring and guide readers. The latter must not load SQLite.
import {createHash} from 'node:crypto'

export const digest = text => createHash('sha256').update(JSON.stringify(text)).digest('hex')
