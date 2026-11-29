import {cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, renameSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
const root=fileURLToPath(new URL("../",import.meta.url));
if(!["linux","win32"].includes(process.platform)) throw new Error("Native text scan supports Linux and Windows builds.");
const windows=process.platform==="win32";
const cache=windows&&process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,"node-gyp","Cache",process.versions.node):undefined;
const headers=process.env.NODE_INCLUDE??(cache?join(cache,"include","node"):resolve(process.execPath,"../../include/node"));
if(!existsSync(join(headers,"node_api.h"))) throw new Error("Set NODE_INCLUDE to the matching Node.js headers directory.");
const target=join(root,"packages/core/native");
mkdirSync(target,{recursive:true});
const work=mkdtempSync(join(tmpdir(),"zhiyuan-native-"));
const file="text-scan-"+process.platform+"-"+process.arch+"-unicode"+process.versions.unicode+".node";
const output=join(target,file+".tmp");
try {
  for(const name of ["Cargo.toml","Cargo.lock","src","bridge.c"])cpSync(join(root,"benchmarks/native-text-scan",name),join(work,name),{recursive:true});
  // Rebuild the character property table for this exact Node Unicode version.
  const han=/\p{Script=Han}/u;
  const ranges=[];
  let start=-1;
  for(let cp=0;cp<=0x110000;cp++){
    const hit=cp<=0x10ffff&&han.test(String.fromCodePoint(cp));
    if(hit&&start<0)start=cp;
    if(!hit&&start>=0){ranges.push([start,cp-1]);start=-1;}
  }
  writeFileSync(join(work,"src/han_ranges.rs"),"// Generated for Unicode "+process.versions.unicode+"\nconst HAN: &[(u32,u32)] = &[\n"+ranges.map(([a,b])=>"    (0x"+a.toString(16)+", 0x"+b.toString(16)+"),").join("\n")+"\n];\n");
  const env={...process.env,CARGO_TARGET_DIR:join(work,"target")};
  execFileSync("cargo",["test","--offline"],{cwd:work,env,stdio:"inherit"});
  execFileSync("cargo",["build","--release","--offline"],{cwd:work,env,stdio:"inherit"});
  if(windows){
    const nodeLib=process.env.NODE_LIB??(cache?join(cache,process.arch==="arm64"?"arm64":"x64","node.lib"):"");
    if(!nodeLib||!existsSync(nodeLib))throw new Error("Set NODE_LIB to the matching Node.js import library.");
    execFileSync(process.env.CC??"cl",["/nologo","/O2","/std:c11","/LD","/I"+headers,join(work,"bridge.c"),join(work,"target/release/zhiyuan_text_scan_experiment.lib"),nodeLib,"/link","/OUT:"+output,"/IMPLIB:"+join(work,"scan.lib"),"advapi32.lib","userenv.lib","ws2_32.lib","bcrypt.lib","ntdll.lib","kernel32.lib","synchronization.lib"],{cwd:work,env,stdio:"inherit"});
  }else{
    execFileSync(process.env.CC??"cc",["-O3","-shared","-fPIC","-I"+headers,join(work,"bridge.c"),join(work,"target/release/libzhiyuan_text_scan_experiment.a"),"-o",output,"-lm","-ldl"],{stdio:"inherit"});
  }
  renameSync(output,join(target,file));
  console.log("Built "+file);
} finally {
  rmSync(output,{force:true});rmSync(work,{recursive:true,force:true});
}
