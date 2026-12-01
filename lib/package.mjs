import { readFileSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, dirname, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const PACKAGE_ID='agy-powertools';
// Enumerate runtime files individually so adding an upstream feature cannot install it.
export const PACKAGE_ITEMS=[
  'package.json','plugin.json','mcp_config.json','assets/logo.svg','LICENSE','README.md','README_EN.md',
  'skills/external-subagent/SKILL.md','sidecars/inspector/sidecar.json','sidecars/inspector/tasks.mjs',
  'sidecars/inspector/tasks.html','sidecars/inspector/tasks.js','lib/task-panel.mjs',
  'lib/atomic-fs.mjs','lib/codex-bridge.mjs','lib/codex-turn.mjs','lib/external-agent.mjs',
  'lib/external-compaction.mjs','lib/git-workspace.mjs','lib/model-context.mjs','lib/worker-instructions.mjs',
  'lib/worker-launches.mjs','lib/worker-progress.mjs','lib/package.mjs','lib/lifecycle.mjs',
  'lib/runtime-control.mjs','lib/paths.mjs','lib/wsl.mjs','scripts/external-agent-mcp.mjs',
  'scripts/install.mjs','scripts/uninstall.mjs','scripts/build-release.mjs','docs/INSTALL_AGENT.md',
  'install.ps1','uninstall.ps1','install.sh','uninstall.sh'
];
export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export const releaseName=version=>`${PACKAGE_ID}-v${version}.bundle.gz`;
const versionPattern=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const coreRequired=['package.json','plugin.json','sidecars/inspector/sidecar.json'];

export function safePackagePath(name){
  if(typeof name!=='string'||name.length>=240||name.includes('\\')||name.includes(':')||name.startsWith('/'))return false;
  const parts=name.split('/');
  if(!parts[0]||parts[0].startsWith('.'))return false;
  return parts.every(part=>part&&part!=='.'&&part!=='..'&&!/[ .]$/.test(part)&&!/[\x00-\x1f<>"|?*]/.test(part)&&!/^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part));
}

export function sanitizePluginReadme(content, version) {
  const summary = `<p>v${version} | MIT License | Antigravity 2.33+ | Node.js &gt;= 22.13 | Windows / macOS / Linux</p>`;
  return content.replace(/<!--\s*plugin-badges:start\s*-->[\s\S]*?<!--\s*plugin-badges:end\s*-->/g, summary);
}

export function collectPackage(source){
  const pkg=JSON.parse(readFileSync(join(source,'package.json'),'utf8'));
  const files=[];
  for (const name of PACKAGE_ITEMS) {
    const parts=name.split('/');
    assertPackageTarget(source,parts);
    const path=join(source,...parts);
    if(!lstatSync(path).isFile())throw Error('安装包包含不支持的文件');
    let bytes=readFileSync(path);
    if(name==='README.md'||name==='README_EN.md')bytes=Buffer.from(sanitizePluginReadme(bytes.toString('utf8'),pkg.version),'utf8');
    files.push({path:name,sha256:sha256(bytes),data:bytes.toString('base64')});
  }
  return validatePackage({format:1,id:PACKAGE_ID,version:pkg.version,files:files.sort((a,b)=>a.path.localeCompare(b.path))});
}

export function validatePackage(bundle,expectedVersion,{crossVersion=false}={}){
  if(bundle?.format!==1||bundle.id!==PACKAGE_ID||!versionPattern.test(bundle.version)||expectedVersion&&bundle.version!==expectedVersion||!Array.isArray(bundle.files)||bundle.files.length>2000)throw Error('安装包信息无效');
  const names=new Set(),directories=new Set();let size=0;
  for(const file of bundle.files){
    if(!safePackagePath(file.path)||!/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data||''))throw Error('安装包包含无效路径或文件数据');
    const name=file.path.normalize('NFC').toLowerCase();
    if(names.has(name))throw Error('安装包包含重复路径');
    if(directories.has(name))throw Error('安装包包含文件与目录路径冲突');
    for(let slash=name.indexOf('/');slash!==-1;slash=name.indexOf('/',slash+1)){
      const prefix=name.slice(0,slash);
      if(names.has(prefix))throw Error('安装包包含文件与目录路径冲突');
      directories.add(prefix);
    }
    names.add(name);const bytes=Buffer.from(file.data,'base64');size+=bytes.length;
    if(size>48*1024*1024||sha256(bytes)!==file.sha256)throw Error('安装包校验失败');
  }
  for(const name of (crossVersion?coreRequired:PACKAGE_ITEMS))if(!names.has(name.toLowerCase()))throw Error('安装包缺少必要文件: '+name);
  if(!crossVersion && bundle.files.some(file=>!PACKAGE_ITEMS.includes(file.path)))throw Error('安装包包含未声明的文件');
  const json=name=>{const entry=bundle.files.find(file=>file.path===name);if(!entry)throw Error('安装包缺少必要文件: '+name);return JSON.parse(Buffer.from(entry.data,'base64').toString('utf8'));};
  for(const name of ['package.json','plugin.json']){const value=json(name);if(value.name!==PACKAGE_ID||value.version!==bundle.version)throw Error('安装包版本不一致');}
  if(json('sidecars/inspector/sidecar.json').env?.AGY_POWERTOOLS_VERSION!==bundle.version)throw Error('伴生进程版本不一致');
  return bundle;
}

export function encodePackage(bundle){return gzipSync(Buffer.from(JSON.stringify(validatePackage(bundle))),{level:9});}
export function decodePackage(bytes,version,options){return validatePackage(JSON.parse(gunzipSync(bytes,{maxOutputLength:72*1024*1024}).toString('utf8')),version,options);}
function assertPackageTarget(root,parts){
  let current=root;
  for(let i=0;i<parts.length;i++){
    current=join(current,parts[i]);
    const stat=lstatSync(current,{throwIfNoEntry:false});
    if(!stat)continue;
    if(stat.isSymbolicLink())throw Error('安装包目标路径包含符号链接');
    if(i<parts.length-1&&!stat.isDirectory())throw Error('安装包目标路径不是目录');
    if(i===parts.length-1&&stat.isDirectory())throw Error('安装包目标路径不是文件');
  }
}
export function writePackage(bundle,destination,options){
  validatePackage(bundle,undefined,options);
  const root=resolve(destination);
  let probe=root,probeStat=lstatSync(probe,{throwIfNoEntry:false});
  while(!probeStat&&dirname(probe)!==probe){probe=dirname(probe);probeStat=lstatSync(probe,{throwIfNoEntry:false});}
  if(probeStat?.isSymbolicLink())throw Error('安装包目标路径包含符号链接');
  if(probeStat&&!probeStat.isDirectory())throw Error('安装包目标路径不是目录');
  const targets=bundle.files.map(file=>{
    const parts=file.path.split('/'),path=resolve(root,...parts),rel=relative(root,path);
    if(rel.startsWith('..')||isAbsolute(rel))throw Error('安装包路径越界');
    assertPackageTarget(root,parts);
    return {file,path};
  });
  mkdirSync(root,{recursive:true});
  for(const {file,path} of targets){mkdirSync(dirname(path),{recursive:true});writeFileSync(path,Buffer.from(file.data,'base64'),{mode:file.path.endsWith('.sh')?0o755:0o644});}
  return {id:PACKAGE_ID,version:bundle.version,files:bundle.files.map(({path,sha256})=>({path,sha256}))};
}
