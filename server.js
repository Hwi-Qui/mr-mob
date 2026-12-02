// Serveur Mr MOB — amis, messages enregistrés, notifications temps réel (SSE), classement mondial.
// Aucune dépendance : `node server.js`. Sert aussi le jeu (même dossier) sur le même port.
const http=require('http'),fs=require('fs'),path=require('path');
const PORT=process.env.PORT||3000,ROOT=__dirname,DB=process.env.DB_FILE||path.join(ROOT,'data.json');
let db={users:{},msgs:{}};try{db=JSON.parse(fs.readFileSync(DB,'utf8'))}catch(e){}
let dirty=false;const save=()=>{dirty=true};setInterval(()=>{if(dirty){dirty=false;fs.writeFile(DB,JSON.stringify(db),()=>{})}},2000);
const streams={},MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.webp':'image/webp','.png':'image/png','.mp4':'video/mp4','.mp3':'audio/mpeg','.webmanifest':'application/manifest+json'};
const BLOCK=new Set(['server.js','data.json','package.json','README_SERVEUR.md']);
const H={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'content-type,x-id,x-token','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
const json=(res,c,o)=>{res.writeHead(c,{...H,'Content-Type':'application/json'});res.end(JSON.stringify(o))};
const err=(res,m,c)=>json(res,c||400,{err:m});
const online=id=>!!(streams[id]&&streams[id].size);
const push=(id,ev)=>(streams[id]||[]).forEach(r=>r.write('data: '+JSON.stringify(ev)+'\n\n'));
const pub=u=>({id:u.id,name:u.name});
const key=(a,b)=>[a,b].sort().join('|');
const ID=/^MOB-[A-Z0-9]{6}$/;
function body(req){return new Promise(r=>{let s='';req.on('data',d=>{s+=d;if(s.length>20000)req.destroy()});req.on('end',()=>{try{r(JSON.parse(s||'{}'))}catch(e){r({})}})})}
function presence(u){u.friends.forEach(f=>push(f,{type:'presence',id:u.id}))}
http.createServer(async(req,res)=>{
 const url=new URL(req.url,'http://x'),p=url.pathname;
 if(req.method==='OPTIONS'){res.writeHead(204,H);return res.end()}
 if(p.startsWith('/api/')){
  if(p==='/api/ping')return json(res,200,{ok:1});
  const b=req.method==='POST'?await body(req):{};
  const id=String(req.headers['x-id']||url.searchParams.get('id')||'').toUpperCase(),tk=String(req.headers['x-token']||url.searchParams.get('token')||'');
  if(p==='/api/register'){const name=String(b.name||'Joueur').slice(0,16);
   if(!ID.test(id)||tk.length<16)return err(res,'ID ou jeton invalide');
   let u=db.users[id];if(u&&u.token!==tk)return err(res,'ID déjà utilisé',403);
   if(!u)u=db.users[id]={id,token:tk,name,friends:[],inReq:[],outReq:[],seen:{},pts:0,games:0,wins:0};u.name=name;save();return json(res,200,{ok:1})}
  const me=db.users[id];if(!me||me.token!==tk)return err(res,'Non connecté',401);
  if(p==='/api/events'){res.writeHead(200,{...H,'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});res.write(': ok\n\n');
   (streams[id]=streams[id]||new Set()).add(res);presence(me);const hb=setInterval(()=>res.write(': hb\n\n'),25000);
   req.on('close',()=>{clearInterval(hb);streams[id].delete(res);presence(me)});return}
  if(p==='/api/friends'){const f=me.friends.map(x=>db.users[x]).filter(Boolean);
   return json(res,200,{friends:f.map(x=>({...pub(x),online:online(x.id),unread:(db.msgs[key(id,x.id)]||[]).filter(m=>m.f===x.id&&m.ts>(me.seen[x.id]||0)).length})),
    inReq:me.inReq.map(x=>db.users[x]).filter(Boolean).map(pub),outReq:me.outReq.map(x=>db.users[x]).filter(Boolean).map(pub)})}
  if(p==='/api/friend/request'){const to=String(b.to||'').toUpperCase(),t=db.users[to];
   if(!t||to===id)return err(res,'Joueur introuvable');if(me.friends.includes(to))return err(res,'Déjà ami');
   if(me.inReq.includes(to)){me.inReq=me.inReq.filter(x=>x!==to);t.outReq=t.outReq.filter(x=>x!==id);me.friends.push(to);t.friends.push(id);save();push(to,{type:'fok',id,name:me.name});return json(res,200,{ok:1})}
   if(!me.outReq.includes(to)){me.outReq.push(to);t.inReq.push(id);save();push(to,{type:'freq',from:id,name:me.name})}return json(res,200,{ok:1})}
  if(p==='/api/friend/respond'){const from=String(b.from||'').toUpperCase(),t=db.users[from];if(!t||!me.inReq.includes(from))return err(res,'Demande introuvable');
   me.inReq=me.inReq.filter(x=>x!==from);t.outReq=t.outReq.filter(x=>x!==id);
   if(b.ok){me.friends.push(from);t.friends.push(id);push(from,{type:'fok',id,name:me.name})}save();return json(res,200,{ok:1})}
  if(p==='/api/msg'){const to=String(b.to||'').toUpperCase(),t=String(b.t||'').slice(0,300).trim();
   if(!t||!me.friends.includes(to))return err(res,'Message impossible',403);const k=key(id,to),ts=Date.now();
   const l=db.msgs[k]=db.msgs[k]||[];l.push({f:id,t,ts});if(l.length>200)l.shift();save();push(to,{type:'msg',from:id,name:me.name,t,ts});return json(res,200,{ok:1,ts})}
  if(p==='/api/msgs'){const w=String(url.searchParams.get('with')||'').toUpperCase();if(!me.friends.includes(w))return err(res,'Pas ami',403);
   me.seen[w]=Date.now();save();return json(res,200,{msgs:db.msgs[key(id,w)]||[]})}
  if(p==='/api/score'){const n=k=>Math.max(0,Math.min(1e6,+b[k]||0))|0;me.pts=n('pts');me.games=n('games');me.wins=n('wins');save();return json(res,200,{ok:1})}
  if(p==='/api/leaderboard'){const top=Object.values(db.users).filter(u=>u.games>0).sort((a,b)=>b.pts-a.pts||b.wins-a.wins).slice(0,50).map(u=>({id:u.id,name:u.name,pts:u.pts,wins:u.wins,games:u.games}));return json(res,200,{top})}
  return err(res,'Introuvable',404)}
 // fichiers statiques (le jeu)
 let f=path.normalize(decodeURIComponent(p==='/'?'/index.html':p)).replace(/^([/\\]\.\.)+/,'');const fp=path.join(ROOT,f);
 if(!fp.startsWith(ROOT)||BLOCK.has(path.basename(fp)))return err(res,'Interdit',403);
 fs.stat(fp,(e,st)=>{if(e||!st.isFile()){res.writeHead(404);return res.end('404')}
  const ct=MIME[path.extname(fp)]||'application/octet-stream',m=/bytes=(\d*)-(\d*)/.exec(req.headers.range||'');
  if(m){const a=+m[1]||0,z=m[2]?+m[2]:st.size-1;res.writeHead(206,{'Content-Type':ct,'Content-Range':`bytes ${a}-${z}/${st.size}`,'Accept-Ranges':'bytes','Content-Length':z-a+1});return fs.createReadStream(fp,{start:a,end:z}).pipe(res)}
  res.writeHead(200,{'Content-Type':ct,'Content-Length':st.size,'Accept-Ranges':'bytes'});fs.createReadStream(fp).pipe(res)})
}).listen(PORT,()=>console.log('Mr MOB : http://localhost:'+PORT));
