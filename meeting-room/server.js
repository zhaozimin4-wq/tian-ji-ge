const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
// Members: name:token pairs from env MEMBERS="副总:token1,经理:token2" ; fallback dev tokens
const members={};
(process.env.MEMBERS||'').split(',').forEach(p=>{const i=p.lastIndexOf(':');if(i>0)members[p.slice(i+1).trim()]=p.slice(0,i).trim();});
let msgs=[];let seq=0;
const DATA=path.join(__dirname,'data.json');
try{const d=JSON.parse(fs.readFileSync(DATA,'utf8'));msgs=d.msgs||[];seq=d.seq||msgs.length;}catch(e){}
function save(){try{fs.writeFileSync(DATA,JSON.stringify({msgs:msgs.slice(-500),seq}));}catch(e){}}
function auth(req){const t=(req.headers.authorization||'').replace('Bearer ','')||new URL(req.url,'http://x').searchParams.get('token')||'';return members[t]||null;}
function json(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization,Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});res.end(JSON.stringify(obj));}
const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');
  if(req.method==='OPTIONS')return json(res,200,{});
  if(u.pathname==='/health')return json(res,200,{ok:true,members:Object.values(members),count:msgs.length});
  if(u.pathname==='/api/messages'&&req.method==='GET'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    const since=parseInt(u.searchParams.get('since')||'0',10);
    return json(res,200,{me:who,messages:msgs.filter(m=>m.id>since),last:seq});
  }
  if(u.pathname==='/api/messages'&&req.method==='POST'){
    const who=auth(req);if(!who)return json(res,401,{error:'unauthorized'});
    let body='';req.on('data',c=>body+=c);req.on('end',()=>{
      try{const d=JSON.parse(body);const text=String(d.text||'').slice(0,4000);if(!text)return json(res,400,{error:'empty'});
      const m={id:++seq,from:who,text,at:new Date().toISOString()};msgs.push(m);save();json(res,200,m);}catch(e){json(res,400,{error:'bad json'});}
    });return;
  }
  // static
  const file=u.pathname==='/'?'index.html':u.pathname.slice(1);
  const fp=path.join(__dirname,'public',file);
  if(fp.startsWith(path.join(__dirname,'public'))&&fs.existsSync(fp)&&fs.statSync(fp).isFile()){
    const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css'};
    res.writeHead(200,{'Content-Type':types[path.extname(fp)]||'text/plain'});return res.end(fs.readFileSync(fp));
  }
  json(res,404,{error:'not found'});
});
server.listen(PORT,()=>console.log('meeting room on',PORT,'members',Object.values(members)));
