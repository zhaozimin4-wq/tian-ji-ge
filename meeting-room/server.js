const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
const members={};
(process.env.MEMBERS||'').split(',').forEach(p=>{const i=p.lastIndexOf(':');if(i>0)members[p.slice(i+1).trim()]=p.slice(0,i).trim();});
let msgs=[];let seq=0;let ready=false;
// Persistent storage: GitHub repo file via Contents API (env GH_TOKEN, GH_REPO=owner/repo, GH_PATH)
const GH_TOKEN=process.env.GH_TOKEN||'',GH_REPO=process.env.GH_REPO||'',GH_PATH=process.env.GH_PATH||'meeting-room/data/messages.json';
const GH_MEDIA_REPO=process.env.GH_MEDIA_REPO||''; // private repo owner/repo for media, reuses GH_TOKEN
const MEDIA_LOCAL=process.env.MEDIA_LOCAL==='1',MEDIA_DIR=process.env.MEDIA_DIR||'/tmp/meeting-media';
const MIME={'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp','.mp4':'video/mp4','.webm':'video/webm','.mov':'video/quicktime','.mp3':'audio/mpeg','.wav':'audio/wav','.m4a':'audio/mp4','.ogg':'audio/ogg'};
const EXT_BY_MIME=Object.fromEntries(Object.entries(MIME).map(([e,m])=>[m,e]));
// Retention: messages keep latest 1000 (persisted). Media total cap (MB, env MEDIA_MAX_MB, default 800);
// cleanup only after upload, oldest first, never <7 days, prefer >30 days, skip captions marked 成片/重要.
const MEDIA_MAX_BYTES=(parseInt(process.env.MEDIA_MAX_MB||'800',10)||800)*1024*1024;
async function deleteMediaFile(media){
  if(MEDIA_LOCAL){try{fs.unlinkSync(path.join(MEDIA_DIR,media.id+media.ext));}catch(e){}return true;}
  const url=`https://api.github.com/repos/${GH_MEDIA_REPO}/contents/media/${media.id}${media.ext}`;
  const h={Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github+json','User-Agent':'muse-meeting-room'};
  const g=await fetch(url,{headers:h}); if(g.status===404)return true; if(!g.ok)return false;
  const d=await g.json();
  const r=await fetch(url,{method:'DELETE',headers:{...h,'Content-Type':'application/json'},body:JSON.stringify({message:'cleanup media '+media.id,sha:d.sha})});
  return r.ok;
}
async function cleanupMedia(){
  try{
    let total=msgs.reduce((a,m)=>a+((m.media&&!m.media.deleted)?m.media.size||0:0),0);
    if(total<=MEDIA_MAX_BYTES)return;
    const now=Date.now();
    const cands=msgs.filter(m=>m.media&&!m.media.deleted&&!/成片|重要/.test(m.text||''))
      .sort((a,b)=>new Date(a.at)-new Date(b.at));
    for(const minDays of [30,7]){
      for(const m of cands){
        if(total<=MEDIA_MAX_BYTES)break;
        if(m.media.deleted)continue;
        if(now-new Date(m.at).getTime()<minDays*864e5)continue;
        if(await deleteMediaFile(m.media)){total-=m.media.size||0;m.media.deleted=true;console.log('cleaned media',m.media.id);}
      }
    }
    scheduleSave();
  }catch(e){console.log('cleanup err',e.message);}
}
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
function json(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization,Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Cache-Control':'no-store'});res.end(JSON.stringify(obj));}
async function storeMedia(buf,ext){
  const id=crypto.randomBytes(12).toString('hex');
  if(MEDIA_LOCAL){fs.mkdirSync(MEDIA_DIR,{recursive:true});fs.writeFileSync(path.join(MEDIA_DIR,id+ext),buf);return {id};}
  const r=await fetch(`https://api.github.com/repos/${GH_MEDIA_REPO}/contents/media/${id}${ext}`,{method:'PUT',headers:{Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github+json','User-Agent':'muse-meeting-room','Content-Type':'application/json'},body:JSON.stringify({message:'meeting media '+id,content:buf.toString('base64')})});
  if(!r.ok){console.log('media upload',r.status);return {error:r.status};}
  return {id};
}
function mediaKindOk(buf,mime){
  const b=buf;
  if(mime==='image/jpeg')return b[0]===0xff&&b[1]===0xd8;
  if(mime==='image/png')return b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if(mime==='image/gif')return b.subarray(0,3).toString()==='GIF';
  if(mime==='image/webp')return b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP';
  if(mime==='video/webm')return b[0]===0x1a&&b[1]===0x45&&b[2]===0xdf&&b[3]===0xa3;
  if(mime==='video/mp4'||mime==='video/quicktime'||mime==='audio/mp4')return b.subarray(4,8).toString()==='ftyp';
  if(mime==='audio/mpeg')return b.subarray(0,3).toString()==='ID3'||(b[0]===0xff&&(b[1]&0xe0)===0xe0);
  if(mime==='audio/wav')return b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WAVE';
  if(mime==='audio/ogg')return b.subarray(0,4).toString()==='OggS';
  return false;
}
const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');
  if(req.method==='OPTIONS')return json(res,200,{});
  if(u.pathname==='/health')return json(res,200,{ok:true,ready,stored:!!(GH_TOKEN&&GH_REPO),media:!!(GH_TOKEN&&GH_MEDIA_REPO)||MEDIA_LOCAL,count:msgs.length});
  if(u.pathname==='/api/messages'&&req.method==='GET'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    const since=parseInt(u.searchParams.get('since')||'0',10);
    return json(res,200,{me:who,messages:(since?msgs.filter(m=>m.id>since):msgs.slice(-300)),last:seq});
  }
  if(u.pathname==='/api/prune'&&req.method==='POST'){
    const who=auth(req);if(who!=='主人')return json(res,403,{error:'owner only'});
    const chunks=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
      let d={};try{d=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');}catch(e){}
      const upto=parseInt(d.upto||'0',10);
      if(!upto||upto>=seq)return json(res,400,{error:'bad upto',seq});
      const before=msgs.length;msgs=msgs.filter(m=>m.id>upto);scheduleSave();
      json(res,200,{deleted:before-msgs.length,remaining:msgs.length,first:msgs.length?msgs[0].id:null,last:seq});
    });return;
  }
  if(u.pathname==='/api/messages'&&req.method==='POST'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    // Muse-friendly media: JSON {text, media_base64, media_name, media_mime}
    const chunks=[];let size=0,over=false;const BODY_LIMIT=72*1024*1024;
    req.on('data',c=>{size+=c.length;if(size>BODY_LIMIT){over=true;return;}chunks.push(c);});
    req.on('end',async()=>{
      if(over)return json(res,413,{error:'too large',limit:BODY_LIMIT});
      let d;try{d=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch(e){return json(res,400,{error:'bad json'});}
      const text=String(d.text||'').slice(0,20000);
      if(!d.media_base64){
        if(!text)return json(res,400,{error:'empty'});
        const m={id:++seq,from:who,text,at:new Date().toISOString()};msgs.push(m);scheduleSave();json(res,200,m);cleanupMedia();return;
      }
      const name=String(d.media_name||'').slice(0,120);
      let mime=String(d.media_mime||'').split(';')[0].trim().toLowerCase();
      const nameExt=path.extname(name).toLowerCase();
      if(!mime&&MIME[nameExt])mime=MIME[nameExt];
      const ext=EXT_BY_MIME[mime];
      if(!ext)return json(res,415,{error:'only image/video/audio',allowed:Object.values(MIME)});
      if(nameExt&&MIME[nameExt]&&MIME[nameExt]!==mime)return json(res,415,{error:'media_mime does not match media_name'});
      if(!MEDIA_LOCAL&&!(GH_TOKEN&&GH_MEDIA_REPO))return json(res,503,{error:'media storage not configured'});
      let b64=String(d.media_base64).trim();
      const dm=b64.match(/^data:([^;,]+);base64,(.*)$/s);
      if(dm){if(dm[1].toLowerCase()!==mime)return json(res,415,{error:'data uri mime mismatch'});b64=dm[2];}
      b64=b64.replace(/\s/g,'');
      if(!b64||!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)||b64.length%4===1)return json(res,400,{error:'bad base64'});
      const buf=Buffer.from(b64,'base64');
      const kind=mime.startsWith('image/')?'image':mime.startsWith('audio/')?'audio':'video';
      const limit=kind==='video'?50*1024*1024:20*1024*1024;
      if(!buf.length)return json(res,400,{error:'empty media'});
      if(buf.length>limit)return json(res,413,{error:'too large',limit});
      if(!mediaKindOk(buf,mime))return json(res,415,{error:'media content does not match media_mime'});
      try{
        const stored=await storeMedia(buf,ext);
        if(stored.error)return json(res,502,{error:'media storage failed',status:stored.error});
        const m={id:++seq,from:who,text,at:new Date().toISOString(),media:{id:stored.id,kind,ext,mime,size:buf.length,name}};
        msgs.push(m);scheduleSave();json(res,200,m);cleanupMedia();
      }catch(e){console.log('media base64 err',e.message);json(res,502,{error:'media storage failed'});}
    });return;
  }

  if(u.pathname==='/api/upload'&&req.method==='POST'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    const mime=(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
    const ext=EXT_BY_MIME[mime]; if(!ext)return json(res,415,{error:'only image/video/audio'});
    const kind=mime.startsWith('image/')?'image':mime.startsWith('audio/')?'audio':'video';
    const limit=kind==='video'?50*1024*1024:20*1024*1024;
    if(!MEDIA_LOCAL&&!(GH_TOKEN&&GH_MEDIA_REPO))return json(res,503,{error:'media storage not configured'});
    const chunks=[];let size=0,over=false;
    req.on('data',c=>{size+=c.length;if(size>limit){over=true;return;}chunks.push(c);});
    req.on('end',async()=>{
      if(over)return json(res,413,{error:'too large',limit});
      if(!size)return json(res,400,{error:'empty'});
      const buf=Buffer.concat(chunks);
      const name=String(u.searchParams.get('name')||'').slice(0,120);
      const caption=String(u.searchParams.get('caption')||'').slice(0,20000);
      if(!mediaKindOk(buf,mime))return json(res,415,{error:'media content does not match content-type'});
      try{
        const stored=await storeMedia(buf,ext);
        if(stored.error)return json(res,502,{error:'media storage failed',status:stored.error});
        const id=stored.id;
        const text=(u.searchParams.get('chat')==='1'?'[闲聊] ':'')+caption;
        const m={id:++seq,from:who,text,at:new Date().toISOString(),media:{id,kind,ext,mime,size,name}};
        msgs.push(m);scheduleSave();json(res,200,m);cleanupMedia();
      }catch(e){console.log('media upload err',e.message);json(res,502,{error:'media storage failed'});}
    });return;
  }
  const mediaMatch=u.pathname.match(/^\/api\/media\/([a-f0-9]{24})(\.[a-z0-9]+)?$/);
  if(mediaMatch&&req.method==='GET'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    const id=mediaMatch[1];
    const msg=msgs.find(m=>m.media&&m.media.id===id);
    const ext=(msg&&msg.media.ext)||mediaMatch[2]||'';
    if(!MIME[ext])return json(res,404,{error:'not found'});
    (async()=>{
      try{
        let buf;
        if(MEDIA_LOCAL){buf=fs.readFileSync(path.join(MEDIA_DIR,id+ext));}
        else{
          if(!(GH_TOKEN&&GH_MEDIA_REPO))return json(res,503,{error:'media storage not configured'});
          const r=await fetch(`https://api.github.com/repos/${GH_MEDIA_REPO}/contents/media/${id}${ext}`,{headers:{Authorization:'Bearer '+GH_TOKEN,Accept:'application/vnd.github.raw+json','User-Agent':'muse-meeting-room'}});
          if(!r.ok)return json(res,r.status===404?404:502,{error:'media fetch failed',status:r.status});
          buf=Buffer.from(await r.arrayBuffer());
        }
        res.writeHead(200,{'Content-Type':MIME[ext],'Content-Length':buf.length,'Cache-Control':'private, max-age=86400','Access-Control-Allow-Origin':'*'});
        res.end(buf);
      }catch(e){json(res,404,{error:'not found'});}
    })();return;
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
