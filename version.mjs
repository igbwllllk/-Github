import fs from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
const read=p=>fs.readFileSync(p,"utf8").replaceAll("\r\n","\n");
const write=(p,s)=>fs.writeFileSync(p,s.replaceAll("\r\n","\n"));
const current=read("VERSION").trim();
assert.match(current,/^(?:10\.1|11\.0)\.\d+$/);
// V10.1.11 已用于本地目录整理，线上前版仍是 V10.1.10。
const lastAssigned=current==="10.1.10"?"10.1.11":current;
const next=current==="10.1.33"?"11.0.0":lastAssigned.split(".").slice(0,2).join(".")+"."+(Number(lastAssigned.split(".")[2])+1);
const [mode,source,...message]=process.argv.slice(2);
function files(dir){
  return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>{
    const p=dir+"/"+e.name;
    return e.isDirectory()?files(p):[p];
  });
}
function hashes(){
  const paths=["VERSION","AGENTS.md","README.md","version.mjs","wrangler.jsonc",".gitattributes",...files("site"),...files("src"),...files(".github")];
  return Object.fromEntries(paths.sort().map(p=>[p,createHash("sha256").update(read(p)).digest("hex")]));
}
if(mode==="new"){
  // 合并尚未推送的本地版时，CI 的前版校验仍以线上 main 的版本为准。
  const includeLocal=message[0]==="--include-local";
  let previous=current;
  if(includeLocal){
    message.shift();
    const local=JSON.parse(read("releases/v"+current+"/manifest.json"));
    assert.equal(local.version,current);
    previous=local.previous;
  }
  const notes=message.join(" ").trim();
  assert(notes && source.endsWith("_V"+next+".html"),"需要下一版本 HTML 和修改说明");
  const html=read(source);
  assert(html.includes("· V"+next+"</title>") && html.includes("<b data-version>V"+next+"</b>"),"请同步标题和界面版本");
  const dir="releases/v"+next;
  fs.mkdirSync(dir);
  fs.writeFileSync(dir+"/workbench.html",html,{flag:"wx"});
  write("site/workbench.html",html);
  for(const p of ["site/index.html","site/pages-preview.html"])
    write(p,read(p).replaceAll("V"+current,"V"+next));
  write("VERSION",next+"\n");
  write(dir+"/manifest.json",JSON.stringify({version:next,previous,basedOn:includeLocal?current:undefined,notes,files:hashes()},null,2)+"\n");
  console.log("已归档 V"+next);
}else{
  assert.equal(mode,"check");
  const dir="releases/v"+current;
  const m=JSON.parse(read(dir+"/manifest.json"));
  assert.equal(m.version,current);
  assert.equal(read("site/workbench.html"),read(dir+"/workbench.html"));
  for(const p of files("site").filter(p=>p.endsWith(".html")))assert(read(p).includes("V"+current),p);
  assert.deepEqual(hashes(),m.files,"文件已改动，请新建版本并归档后再部署");
  if(source)assert.equal(m.previous,source.trim(),"上个版本不匹配");
  console.log("V"+current+" 校验通过");
}
