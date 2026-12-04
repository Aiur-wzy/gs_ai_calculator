// Build on Windows with the framework already shipped by Windows. No install
// scripts or compilation are needed on the user's machine.
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
if(process.platform!=='win32')throw Error('The Windows plugin must be packaged on Windows')
const compiler=join(process.env.SystemRoot,'Microsoft.NET','Framework','v4.0.30319','csc.exe')
execFileSync(compiler,['/nologo','/target:winexe','/platform:anycpu','/optimize+','/codepage:65001',
  '/win32manifest:dialog.manifest','/reference:System.Runtime.Serialization.dll',
  '/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll',
  '/reference:Microsoft.CSharp.dll','/out:GenshinWorkbenchDialog.exe','Dialog.cs','Shortcuts.cs'],
  {cwd:fileURLToPath(new URL('../native/',import.meta.url)),windowsHide:true,stdio:'inherit'})
