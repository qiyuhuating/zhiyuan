import { copyFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../",import.meta.url));
if(process.platform!=="win32"||process.arch!=="x64")throw new Error("Native search build is currently validated on Windows x64.");
const crate=join(root,"packages/core/native-search");
const target=join(crate,"target");
execFileSync("cargo",["build","--locked","--release","--target-dir",target],{cwd:crate,stdio:"inherit"});
const out=join(root,"packages/core/native");
mkdirSync(out,{recursive:true});
const file=join(out,"story-search-win32-x64.node");
const staged=file+".tmp";
try{
  copyFileSync(join(target,"release","zhiyuan_native_search.dll"),staged);
  renameSync(staged,file);
  execFileSync(process.execPath,["-e","const m=require(process.argv[1]);if(typeof m.searchNative!=='function'||typeof m.releaseNative!=='function')throw Error('Invalid native search addon');console.log('Native SQLite '+m.sqliteVersion())",file],{stdio:"inherit"});
}finally{rmSync(staged,{force:true});}
