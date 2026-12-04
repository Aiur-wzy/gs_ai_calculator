// Sign the two QA payloads in memory. Prepares an isolated source for the
// browser's actual "Check for updates" button. Production keys stay external.
import { constants,generateKeyPairSync,sign } from 'node:crypto'
import { readFile,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const [dest,python,bundle]=process.argv.slice(2)
const key=generateKeyPairSync('rsa',{modulusLength:2048}),kid='web-qa'
const keys=[{algorithm:'rsa-pss-sha256',key_id:kid,exponent:65537,
  modulus_hex:Buffer.from(key.publicKey.export({format:'jwk'}).n,'base64url').toString('hex')}]
const anchors=join(dest,'public.json'),sig=join(dest,'signature.bin')
await writeFile(anchors,JSON.stringify(keys),{flag:'wx'})
const tasks=[['index','combination.signing.json',['--sequence','1','--expires-at',new Date(Date.now()+86400000).toISOString()]],
  ['finalize','index.signing.json',[]]]
if(bundle){
  const plugin=join(dest,'plugin.tgz')
  execFileSync(python,[fileURLToPath(new URL('../scripts/package_channel.py',import.meta.url)),
    '--package',bundle,'--output',plugin,'--public-keys',anchors,'--channel','qa'],{windowsHide:true})
  execFileSync(python,[fileURLToPath(new URL('../updates/prepare_feed.py',import.meta.url)),'notice',
    '--package',plugin,'--output',dest,'--channel','qa','--sequence','1',
    '--page','https://github.com/Aiur-wzy/gs_ai_calculator/releases/tag/isolated-qa',
    '--expires-at',new Date(Date.now()+86400000).toISOString()],{windowsHide:true})
  tasks.push(['finalize-notice','notice.signing.json',[]])
}
for(const [step,payload,args] of tasks) {
  await writeFile(sig,sign('sha256',await readFile(join(dest,payload)),{key:key.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}))
  execFileSync(python,[fileURLToPath(new URL('../updates/prepare_feed.py',import.meta.url)),step,'--output',dest,
    '--signature',sig,'--trust-keys',anchors,'--key-id',kid,...args],{windowsHide:true})
}
