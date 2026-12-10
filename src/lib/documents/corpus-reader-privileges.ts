import {types} from 'node:util';

export const CORPUS_READONLY_MILVUS_PRIVILEGES=Object.freeze(['GetLoadState','Query','Search'] as const);
export const CORPUS_READONLY_MILVUS_PUBLIC_GRANTS=Object.freeze(['Collection:*:*:IndexDetail','Global:*:*:DescribeCollection','Global:*:*:ListAliases']);
export const CORPUS_READONLY_MILVUS_INVENTORY_GRANT='Collection:*:default:IndexDetail' as const;
export interface CorpusReadOnlyPrincipal {provider:'milvus'|'elasticsearch';username:string;role:string;resources:readonly string[]}
const failure=()=>new Error('Dedicated corpus reader effective permissions could not be verified.');
function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))throw failure();return v as Record<string,unknown>;}
function closed(value:unknown,keys:string[]){const v=object(value);if(Object.keys(v).sort().join(',')!==keys.sort().join(','))throw failure();return v;}
function equalSet(value:unknown,expected:readonly string[]):boolean{const wanted=new Set(expected);return wanted.size===expected.length&&Array.isArray(value)&&value.length===expected.length&&new Set(value).size===expected.length&&value.every(v=>typeof v==='string'&&wanted.has(v));}
/** Purpose wrappers validate their own smaller configuration budgets. The wire
 * response can contain three data grants per backup resource plus inventory. */
function data<T>(value:T):T{
 const seen=new Set<object>();let nodes=0;
 function visit(v:unknown,depth:number):unknown{
  if(++nodes>400000||depth>20)throw failure();
  if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'){if(Buffer.byteLength(v,'utf8')>16*1024*1024||Buffer.from(v,'utf8').toString('utf8')!==v)throw failure();return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v)||Object.getOwnPropertySymbols(v).length)throw failure();
  const array=Array.isArray(v),proto=Object.getPrototypeOf(v);if(array?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)throw failure();
  seen.add(v);const descriptors=Object.getOwnPropertyDescriptors(v);let result:unknown;
  if(array){if(v.length>50000||Object.keys(descriptors).length!==v.length+1)throw failure();result=Array.from({length:v.length},(_,i)=>{const d=descriptors[String(i)];if(!d||!('value'in d)||!d.enumerable)throw failure();return visit(d.value,depth+1);});}
  else result=Object.fromEntries(Object.entries(descriptors).map(([key,d])=>{if(!('value'in d)||!d.enumerable)throw failure();return[key,visit(d.value,depth+1)];}));
  seen.delete(v);return result;
 }
 const result=visit(value,0);if(Buffer.byteLength(JSON.stringify(result),'utf8')>16*1024*1024)throw failure();return result as T;
}
function principal(value:CorpusReadOnlyPrincipal):CorpusReadOnlyPrincipal{
 const r=data(value);if(!r||!['milvus','elasticsearch'].includes(r.provider)||typeof r.username!=='string'||typeof r.role!=='string'
  ||!Array.isArray(r.resources)||!r.resources.length||r.resources.length>4096||new Set(r.resources).size!==r.resources.length
  ||r.resources.some(name=>typeof name!=='string'||!/^[A-Za-z_][A-Za-z0-9_-]{0,254}$/.test(name)))throw failure();return r;
}
function success(value:Record<string,unknown>){const s=object(value.status??value);if(s.error_code!=='Success'||s.code!==undefined&&Number(s.code)!==0)throw failure();}
function assertMilvusReadOnlyPrincipal(value:CorpusReadOnlyPrincipal,description:unknown,grants:unknown,inventory:boolean):void{
 const r=principal(value);if(r.provider!=='milvus')throw failure();const d=object(data(description));success(d);
 if(!Array.isArray(d.results)||d.results.length!==1)throw failure();const row=object(d.results[0]);if(object(row.user).name!==r.username||!Array.isArray(row.roles))throw failure();
 const roles=row.roles.map(v=>object(v).name);if(!equalSet(roles,[r.role])&&!equalSet(roles,[r.role,'public']))throw failure();
 const all=closed(data(grants),[r.role,'public']);
 for(const role of [r.role,'public']){
  const g=object(all[role]);success(g);if(!Array.isArray(g.entities))throw failure();
  const actual=g.entities.map(v=>{const e=object(v);if(object(e.role??{name:role}).name!==role)throw failure();return `${object(e.object).name}:${e.object_name}:${e.db_name}:${object(object(e.grantor).privilege).name}`;});
  const expected=role==='public'?CORPUS_READONLY_MILVUS_PUBLIC_GRANTS:[...r.resources.flatMap(name=>CORPUS_READONLY_MILVUS_PRIVILEGES.map(p=>`Collection:${name}:default:${p}`)),...(inventory?[CORPUS_READONLY_MILVUS_INVENTORY_GRANT]:[])];
  if(!equalSet(actual,expected))throw failure();
 }
}
export function assertCorpusMilvusReadOnlyPrincipal(value:CorpusReadOnlyPrincipal,description:unknown,grants:unknown):void{
 assertMilvusReadOnlyPrincipal(value,description,grants,false);
}
/** Implicit public/global metadata policies do not prove full Milvus inventory.
 * This dedicated collection policy exposes names, never wildcard row reads. */
export function assertCorpusMilvusInventoryReadOnlyPrincipal(value:CorpusReadOnlyPrincipal,description:unknown,grants:unknown):void{
 assertMilvusReadOnlyPrincipal(value,description,grants,true);
}
export function assertCorpusElasticsearchReadOnlyPrincipal(value:CorpusReadOnlyPrincipal,identity:unknown,privileges:unknown):void{
 const r=principal(value);if(r.provider!=='elasticsearch')throw failure();const i=object(data(identity)),p=object(data(privileges));
 if(i.username!==r.username||!equalSet(i.roles,[r.role])||i.authentication_type!=='realm'||i.api_key!==undefined)throw failure();
 const required=['cluster','global','indices','applications','run_as'],optional=['remote_indices','remote_cluster'];
 if(required.some(k=>!Object.hasOwn(p,k))||Object.keys(p).some(k=>![...required,...optional].includes(k)))throw failure();
 if(!equalSet(p.cluster,['monitor'])||!equalSet(p.global,[])||!equalSet(p.applications,[])||!equalSet(p.run_as,[])
  ||optional.some(k=>p[k]!==undefined&&!equalSet(p[k],[]))||!Array.isArray(p.indices)||!p.indices.length||p.indices.length>4096)throw failure();
 const names:string[]=[];
 for(const entry of p.indices){const g=closed(entry,['names','privileges','allow_restricted_indices']);
  if(g.allow_restricted_indices!==false||!equalSet(g.privileges,['read','view_index_metadata'])||!Array.isArray(g.names)
   ||g.names.some(name=>typeof name!=='string'||!/^[a-z][a-z0-9_-]{0,254}$/.test(name)))throw failure();names.push(...g.names as string[]);
 }
 if(!equalSet(names,r.resources))throw failure();
}
