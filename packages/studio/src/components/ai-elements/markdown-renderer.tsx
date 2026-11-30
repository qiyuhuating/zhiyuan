import { useEffect, useState } from "react";
import { Streamdown, type PluginConfig } from "streamdown";
import { cjk } from "@streamdown/cjk";
import type { LazyMarkdownProps } from "./lazy-markdown";

const basicPlugins: PluginConfig = {cjk};
const loaders = {
  code: () => import("@streamdown/code").then(m => m.code),
  math: () => import("@streamdown/math").then(m => m.math),
  mermaid: () => import("@streamdown/mermaid").then(m => m.mermaid),
};
type PluginName = keyof typeof loaders;
const pending = new Map<PluginName,Promise<unknown>>();
let loaded: PluginConfig = basicPlugins;

function ensurePlugin(name: PluginName): Promise<unknown> {
  let task=pending.get(name);
  if(!task) {
    task=loaders[name]().then(plugin=>{loaded={...loaded,[name]:plugin};}).catch(error=>{
      pending.delete(name);
      console.error("Markdown plugin failed to load:",name,error);
    });
    pending.set(name,task);
  }
  return task;
}

export default function MarkdownRenderer({basic,children,...props}: LazyMarkdownProps) {
  const content=typeof children==="string"?children:"";
  // Conservatively request plugins for incomplete streaming fences as well.
  const codeNeeded=!basic && /(```|~~~|(?:^|\n)(?: {4}|\t))/.test(content);
  const mathNeeded=!basic && /\$|\\[([]/.test(content);
  const diagramNeeded=codeNeeded && /mermaid/i.test(content);
  const [plugins,setPlugins]=useState(()=>loaded);
  useEffect(()=>{
    const names:PluginName[]=[];
    if(codeNeeded) names.push("code");
    if(mathNeeded) names.push("math");
    if(diagramNeeded) names.push("mermaid");
    if(!names.length) return;
    let active=true;
    void Promise.all(names.map(ensurePlugin)).then(()=>{if(active)setPlugins(loaded);});
    return ()=>{active=false;};
  },[codeNeeded,mathNeeded,diagramNeeded]);
  return <Streamdown {...props} plugins={basic?basicPlugins:plugins}>{children}</Streamdown>;
}
