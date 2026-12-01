const wrappers:readonly [string,string][]=[["“","”"],["‘","’"],['"','"'],["'","'"],["「","」"],["『","』"]];

export function literalManuscriptQuote(body:string,quote:string):string|undefined{
  const value=quote.trim();
  if(!value)return undefined;
  if(body.includes(value))return value;
  for(const [open,close] of wrappers){
    if(!value.startsWith(open)||!value.endsWith(close)||value.length<=open.length+close.length)continue;
    const inner=value.slice(open.length,-close.length);
    if(inner.trim()&&body.includes(inner))return inner;
  }
  return undefined;
}
