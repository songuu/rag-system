import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execute=promisify(execFile);
export class BackupV2ConfigurationError extends Error {
 constructor(){super('RAG v2 backup private configuration or credentials could not be verified.');this.name='BackupV2ConfigurationError';}
}
const fail=()=>{throw new BackupV2ConfigurationError();};
async function noLinks(filename){let current=path.resolve(filename);for(;;){const info=await lstat(current);if(info.isSymbolicLink())fail();const parent=path.dirname(current);if(parent===current)return;current=parent;}}
async function privateAcl(filename,stat){
 if(process.platform!=='win32'){if(stat.uid!==process.getuid()||(stat.mode&0o077)!==0)fail();return;}
 // Read SID values through .NET without localized prose, path interpolation or
 // PowerShell module autoload (the inherited PSModulePath may belong to pwsh7).
 const script="$ErrorActionPreference='Stop';$i=[System.Security.Principal.WindowsIdentity]::GetCurrent();$a=[System.IO.File]::GetAccessControl($env:RAG_V2_CONFIG_PATH);$s=[System.Collections.Generic.List[string]]::new();foreach($r in $a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])){if($r.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow){$s.Add($r.IdentityReference.Value)}};[Console]::WriteLine($i.User.Value+'|'+$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value+'|'+[string]::Join(',',$s.ToArray()))";
 const binary=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const {stdout}=await execute(binary,['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:10000,maxBuffer:65536,env:{...process.env,RAG_V2_CONFIG_PATH:filename}});
 const parts=stdout.trim().split('|');if(parts.length!==3)fail();
 const acl={current:parts[0],owner:parts[1],allows:parts[2]?parts[2].split(','):[]};
 if([acl.current,acl.owner,...acl.allows].some(sid=>!/^S-[0-9]+(?:-[0-9]+)+$/.test(sid)))fail();
 const allowed=new Set([acl.current,'S-1-5-18','S-1-5-32-544']);
 if(typeof acl.current!=='string'||!allowed.has(acl.owner)||!Array.isArray(acl.allows)||acl.allows.some(sid=>!allowed.has(sid)))fail();
}
export async function readPrivateBackupJson(filename,maxBytes=2*1024*1024){
 let handle;
 try{
  if(typeof filename!=='string'||!path.isAbsolute(filename)||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>8*1024*1024)fail();
  await noLinks(filename);const before=await lstat(filename);if(!before.isFile()||before.size<1||before.size>maxBytes)fail();await privateAcl(filename,before);
  handle=await open(filename,constants.O_RDONLY|(constants.O_NOFOLLOW??0));const opened=await handle.stat();
  if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size)fail();
  const buffer=await handle.readFile();if(buffer.length>maxBytes||Buffer.from(buffer.toString('utf8'),'utf8').compare(buffer)!==0)fail();
  const after=await lstat(filename),final=await handle.stat();
  if(after.dev!==before.dev||after.ino!==before.ino||final.size!==before.size||final.mtimeMs!==before.mtimeMs||final.ctimeMs!==before.ctimeMs)fail();
  return JSON.parse(buffer.toString('utf8'));
 }catch{throw new BackupV2ConfigurationError();}finally{if(handle)await handle.close();}
}
export function backupV2Secret(ref,env=process.env,maxBytes=16384){
 if(typeof ref!=='string'||!/^env:RAG_CORPUS_BACKUP_[A-Z0-9_]{1,96}$/.test(ref))fail();
 return secretValue(ref,env,maxBytes);
}
export function restoreV2Secret(ref,env=process.env,maxBytes=16384){
 if(typeof ref!=='string'||!/^env:RAG_CORPUS_RESTORE_[A-Z0-9_]{1,96}$/.test(ref))fail();
 return secretValue(ref,env,maxBytes);
}
function secretValue(ref,env,maxBytes){
 const descriptor=Object.getOwnPropertyDescriptor(env,ref.slice(4));if(!descriptor||!('value'in descriptor)||typeof descriptor.value!=='string'||!descriptor.value||Buffer.byteLength(descriptor.value)>maxBytes)fail();return descriptor.value;
}
