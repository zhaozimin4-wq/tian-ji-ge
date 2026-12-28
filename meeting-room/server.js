const http=require('http'),fs=require('fs'),path=require('path');
const PORT=process.env.PORT||3000;
const members={};
(process.env.MEMBERS||'').split(',').forEach(p=>{const i=p.lastIndexOf(':');if(i>0)members[p.slice(i+1).trim()]=p.slice(0,i).trim();});
let msgs=[];let seq=0;let ready=false;
// Persistent storage: GitHub repo file via Contents API (env GH_TOKEN, GH_REPO=owner/repo, GH_PATH)
const GH_TOKEN=process.env.GH_TOKEN||'',GH_REPO=process.env.GH_REPO||'',GH_PATH=process.env.GH_PATH||'meeting-room/data/messages.json';
let ghSha=null,saveTimer=null,saving=false,dirty=false;
async function ghLoad(){
  if(!GH_TOKEN||!GH_REPO){ready=true;return;}
  try{
    const r=await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`,{headers:{Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github+json','User-Agent':'muse-meeting-room'}});
    if(r.ok){const d=await r.json();ghSha=d.sha;const c=JSON.parse(Buffer.from(d.content,'base64').toString('utf8'));msgs=c.msgs||[];seq=c.seq||msgs.length;}
    else if(r.status!==404)console.log('gh load',r.status);
  }catch(e){console.log('gh load err',e.message);}
  ready=true;
}
async function ghSave(){
  if(!GH_TOKEN||!GH_REPO||saving)return; saving=true; dirty=false;
  try{
    const body={message:'meeting room messages',content:Buffer.from(JSON.stringify({msgs:msgs.slice(-1000),seq})).toString('base64')};
    if(ghSha)body.sha=ghSha;
    const r=await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`,{method:'PUT',headers:{Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github+json','User-Agent':'muse-meeting-room','Content-Type':'application/json'},body:JSON.stringify(body)});
    if(r.ok){const d=await r.json();ghSha=d.content&&d.content.sha;}
    else{console.log('gh save',r.status); if(r.status===409){ghSha=null;await ghLoad();dirty=true;}}
  }catch(e){console.log('gh save err',e.message);dirty=true;}
  saving=false; if(dirty)scheduleSave();
}
function scheduleSave(){clearTimeout(saveTimer);saveTimer=setTimeout(ghSave,1500);}
function auth(req){const t=(req.headers.authorization||'').replace('Bearer ','')||new URL(req.url,'http://x').searchParams.get('token')||'';return members[t]||null;}
function json(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization,Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});res.end(JSON.stringify(obj));}
const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');
  if(req.method==='OPTIONS')return json(res,200,{});
  if(u.pathname==='/health')return json(res,200,{ok:true,ready,stored:!!(GH_TOKEN&&GH_REPO),count:msgs.length});
  if(u.pathname==='/api/messages'&&req.method==='GET'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    const since=parseInt(u.searchParams.get('since')||'0',10);
    return json(res,200,{me:who,messages:msgs.filter(m=>m.id>since),last:seq});
  }
  if(u.pathname==='/api/messages'&&req.method==='POST'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    let body='';req.on('data',c=>body+=c);req.on('end',()=>{
      try{const d=JSON.parse(body);const text=String(d.text||'').slice(0,4000);if(!text)return json(res,400,{error:'empty'});
      const m={id:++seq,from:who,text,at:new Date().toISOString()};msgs.push(m);scheduleSave();json(res,200,m);}catch(e){json(res,400,{error:'bad json'});}
    });return;
  }
  const file=u.pathname==='/'?'index.html':u.pathname.slice(1);
  const fp=path.join(__dirname,'public',file);
  if(fp.startsWith(path.join(__dirname,'public'))&&fs.existsSync(fp)&&fs.statSync(fp).isFile()){
    const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css'};
    res.writeHead(200,{'Content-Type':types[path.extname(fp)]||'text/plain'});return res.end(fs.readFileSync(fp));
  }
  json(res,404,{error:'not found'});
});
ghLoad().then(()=>server.listen(PORT,()=>console.log('meeting room on',PORT,'stored',!!(GH_TOKEN&&GH_REPO),'msgs',msgs.length)));
