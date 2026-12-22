'use strict';
/* ============================================================================
   DOWNHILL MAYHEM — multiplayer. Loaded by index.html only when somebody opens
   the lobby; the single-player game never fetches or needs this file.

   No game server. Browsers talk to each other directly over WebRTC; Trystero
   (trystero.min.js) uses public Nostr relays purely to introduce them, and
   those relays only ever see encrypted connection offers — plus, for rooms the
   host opens to anyone, a small public notice saying the room exists.

   Who decides what:
     · every machine simulates its OWN rider, so your controls never lag
     · the HOST also simulates the AI riders and runs the lobby
     · everyone streams rider snapshots 20×/s; remote riders are projected
       forward to "now", so two riders side by side look side by side to both
     · a punch is judged by whoever threw it and applied by whoever takes it
     · everything also passes through the host, so two players who cannot reach
       each other directly still race, as long as both can reach the host
     · if the host vanishes, the remaining player with the lowest id takes over
       the AI and the lobby, mid-race included

   Shares the page's global scope with index.html (riders, player, state, …)
   and plugs in through the two hooks declared there: MP and NET.
============================================================================ */
(function(){
// ------------------------------------------------------------ config -------
const PROTO=1;   // players on different protocol versions never meet: bump on any wire change
const APP_ID='pranshuparmar/downhill-mayhem/p'+PROTO;
const PUBLIC_URL='https://pranshuparmar.github.io/downhill-mayhem/';
// Optional relay for the ~1 in 10 connections that strict networks refuse to
// make directly. Empty = direct connections only. Anything put here is public,
// so use a free plan with no card attached. Example:
//   { urls:['turn:relay.example.com:3478'], username:'…', credential:'…' }
const TURN_SERVERS=[];
// Public relays that introduce players. Everybody must share at least one, so
// when replacing dead ones keep some of the old list for a release: people with
// a cached copy still use it. (The library's own pick had 3 dead out of 5.)
const RELAYS=['wss://relay.minibolt.info','wss://yabu.me','wss://relay.primal.net','wss://relay.snort.social',
  'wss://bucket.coracle.social','wss://nostr.azzamo.net','wss://relay.ditto.pub'];
const CFG=window.MP_CONFIG||{};            // test overrides (local signalling relay etc.)
const MAX_RIDERS=6, CODE_LEN=6, CODE_CHARS='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SEND_EVERY=0.05;                     // seconds between snapshots (20 Hz)
const START_DELAY=4200;                    // ms from START to GO: room for the course to build
const SILENT=5000;                         // ms without a word before somebody is presumed gone
const AUTO_FIRST=20000, AUTO_NEXT=15000, AUTO_SETTLE=8000;   // ms: open rooms start themselves
const AFK_FINISH=60000;                    // ms after the first human is home that an open room stops waiting
const MODES=['classic','timber','rock','daily'];
const NAME_KEY='downhill-mayhem-name';
const ALL=riders.slice();                  // the six rider models; `riders` shrinks to who is racing
const HOME_DEFS=ALL.map(r=>r.def);

// ------------------------------------------------------------ helpers ------
const $=id=>document.getElementById(id);
const now=()=>performance.now();
const isInt=(v,a,b)=>Number.isInteger(v)&&v>=a&&v<=b;
const isNum=v=>typeof v==='number'&&Number.isFinite(v);
// names travel between machines and end up in the page: letters, digits and a
// little punctuation only, so they can never carry markup
function cleanName(s){ return String(s==null?'':s).toUpperCase().replace(/[^\p{L}\p{N} _.\-]/gu,'').replace(/\s+/g,' ').trim().slice(0,10).trim(); }
function cleanCode(s){ return String(s||'').toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,12); }
function shuffle(a){ for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; }
function newCode(){ const b=crypto.getRandomValues(new Uint32Array(CODE_LEN)); return Array.from(b,v=>CODE_CHARS[v%CODE_CHARS.length]).join(''); }
function savedName(){ let n=''; try{ n=cleanName(localStorage.getItem(NAME_KEY)); }catch(e){} return n||('RIDER '+(10+Math.floor(Math.random()*90))); }
let myName=savedName();

// ------------------------------------------------------------ room ---------
let room=null, me='', code='', say=null, sayState=null, ticker=null, slowTick=null;
let joinedAt=0, problem='', relayDown=false, gen=0;
let host='', term=0;              // who runs the lobby, and how recent that claim is
let lob=null;                     // the lobby as the host last described it
let clockOff=0, clockRtt=1e9, clockAt=0;   // host clock minus ours, from the best recent ping
const peers=new Map();            // id -> { id, name, heard, rtt, ch }
const netNow=()=>now()+clockOff;
const iHost=()=>!!host&&host===me;
const banned=new Set();           // peers this host has removed from the room

function post(msg,to){ if(!say) return;
  if(to===undefined&&!peers.size) return;
  try{ say.send(msg,to===undefined?undefined:{target:to}).catch(()=>{}); }catch(e){} }

async function enterRoom(c,asHost){
  await leaveRoom();
  const g=++gen;
  code=c; problem=''; relayDown=false; joinedAt=now(); clockOff=0; clockRtt=1e9;
  try{ history.replaceState(null,'',location.pathname+location.search+'#room='+c); }catch(e){}
  paint();
  try{
    const r=Trystero.joinRoom({ appId:APP_ID, identity:'none',   // no persistent id is ever stored
      turnConfig:CFG.turn||TURN_SERVERS, rtcConfig:CFG.rtc,
      relayConfig:{warnOnRelayFailure:false,urls:CFG.relays||RELAYS} },c);
    room=r;
    say=r.makeAction('m'); sayState=r.makeAction('s');
    say.onMessage((d,x)=>{ if(g===gen) hear(d,x.peerId); });
    sayState.onMessage((d,x)=>{ if(g===gen) hearState(d,x.peerId); });
    r.onError(e=>{ if(g===gen) trouble(e); });
    r.onPeerLeave(({peerId})=>{ if(g===gen) peerGone(peerId); });
    const self=await r.getSelf();
    if(g!==gen) return;
    me=self.peerId;
    if(asHost){ host=me; term=1; lob=freshLobby(); }
    r.onPeerJoin(({peerId})=>{ if(g===gen) peerHere(peerId); },{replay:true});
  }catch(e){
    if(g===gen){ console.warn('multiplayer:',e); problem='THIS BROWSER COULDN’T OPEN A CONNECTION'; }
  }
  // timers in a hidden tab crawl; a worker's do not. The host's AI (and
  // everybody's own rider) keep moving when somebody alt-tabs.
  try{
    const u=URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),50)'],{type:'text/javascript'}));
    ticker=new Worker(u); URL.revokeObjectURL(u);
    let n=0; ticker.onmessage=()=>{ if(!document.hidden) return;
      if(NET){ const t=now(), gap=(t-lastT)/1000; lastT=t; NET.advance(gap,t); }
      if(++n%10===0) tick(); };
  }catch(e){ ticker=null; }
  slowTick=setInterval(()=>{ if(!document.hidden||!ticker) tick(); },500);
  paint();
}
async function leaveRoom(){
  gen++;
  if(slowTick){ clearInterval(slowTick); slowTick=null; }
  if(ticker){ ticker.terminate(); ticker=null; }
  const r=room; room=null; say=sayState=null; me=host=code=''; term=0; lob=null; peers.clear(); banned.clear();
  boardSoon();
  if(r){ TRACKED_JOIN=false;
    try{ history.replaceState(null,'',location.pathname+location.search); }catch(e){}
    try{ await r.leave(); }catch(e){} }
}
let TRACKED_JOIN=false;

function trouble(e){
  if(e.code==='relay-failed'){ relayDown=true; paint(); }
  else if(e.code==='peer-connect-failed'&&!iHost()&&!host&&quick){ quick.failed=true; TRACK('mp-connect-failed'); }
  else if(e.code==='peer-connect-failed'&&!iHost()&&!host){
    problem='FOUND THE ROOM, BUT ONE OF YOUR NETWORKS BLOCKS DIRECT CONNECTIONS. TRY ANOTHER WI-FI OR MOBILE DATA.';
    TRACK('mp-connect-failed'); paint(); }
}
function peerHere(id){
  const p={ id, name:'', heard:now(), rtt:null, ch:null };
  peers.set(id,p);
  openFast(p);
  post({k:'hi',n:myName},id);
  if(iHost()) post(lobbyMsg(),id);
  else paint();
}
// positions go over their own lossy channel: a lost snapshot is stale news, and
// waiting for its resend (what an ordered channel does) would freeze everybody
function openFast(p){
  try{
    const info=room.getPeers()[p.id], pc=info&&info.connection; if(!pc) return;
    const ch=pc.createDataChannel('dm-state',{negotiated:true,id:77,ordered:false,maxRetransmits:0});
    ch.binaryType='arraybuffer';
    ch.onmessage=e=>{ if(peers.get(p.id)===p) hearState(e.data,p.id); };
    p.ch=ch;
  }catch(e){}   // sendState falls back to the ordinary channel
}
function peerGone(id){
  peers.delete(id);
  if(iHost()){ lob.players=lob.players.filter(p=>p.id!==id); seatWaiting(); if(NET) NET.lost(id); pushLobby(); }
  else if(id===host) electIfNeeded();
  paint();
}
function tick(){
  if(!room||!me) return;
  const t=now();
  post({k:'ping',t});
  if(iHost()){
    if(NET) NET.dropSilent();
    if(autoStart()) return;
    advertise();
    post(lobbyMsg());                // cheap, and heals anything a client missed
  }
  else electIfNeeded();
  if(MP.open) paint();
}
function electIfNeeded(){
  if(!host||host===me) return;
  const t=now(), h=peers.get(host);
  if(h&&t-h.heard<SILENT) return;
  const alive=[me]; for(const p of peers.values()) if(p.id!==host&&t-p.heard<3000) alive.push(p.id);
  if(alive.sort()[0]===me) becomeHost(term+1);
}
function becomeHost(newTerm){
  const old=host;
  host=me; term=newTerm;
  if(!lob) lob=freshLobby();
  lob.players=lob.players.filter(p=>p.id===me||peers.has(p.id));
  seat(me,myName);
  seatWaiting();
  if(NET) NET.takeOver(old); else lob.racing=0;
  if(lob.open) boardOn();             // the listing moves with the job
  pushLobby();
}

// ---- lobby state (written by the host, mirrored by everyone else) ----
function freshLobby(){
  const l={ mode:MODE, seed:CUR_SEED, diff:DIFF_ID, fill:true, open:false, auto:0, racing:0, raceNo:0, players:[] };
  l.players.push({id:me,name:myName,color:JERSEY_POOL[Math.floor(Math.random()*JERSEY_POOL.length)]});
  return l;
}
function seat(id,name){
  if(banned.has(id)) return;
  const p=lob.players.find(q=>q.id===id);
  if(p){ p.name=name; return; }
  settle();
  if(lob.players.length>=MAX_RIDERS) return;      // full: they can watch the lobby and wait
  const free=JERSEY_POOL.filter(c=>!lob.players.some(q=>q.color===c));
  lob.players.push({id,name,color:free[Math.floor(Math.random()*free.length)]});
}
function seatWaiting(){ for(const p of peers.values()) if(p.name) seat(p.id,p.name); }
function lobbyMsg(){
  return { k:'lob', term, mode:lob.mode, seed:lob.seed, diff:lob.diff, fill:lob.fill, open:lob.open, auto:lob.auto, racing:lob.racing,
    raceNo:lob.raceNo, players:lob.players, seats:NET&&lob.racing?NET.seats():null };
}
function pushLobby(){ post(lobbyMsg()); advertise(); paint(); }
function validCourse(d){
  if(!MODES.includes(d.mode)||!Object.prototype.hasOwnProperty.call(DIFFS,d.diff)) return false;
  return d.mode==='daily'?isInt(d.seed,20000101,29991231):d.seed===TERRAINS[d.mode].seed;
}
function applyCourse(d){
  if(d.mode!==MODE||d.seed!==CUR_SEED) setMode(d.mode,d.seed);
  setDiff(d.diff);
}
function validPlayers(a){
  if(!Array.isArray(a)||a.length>MAX_RIDERS) return null;
  const out=[];
  for(const p of a){ if(!p||typeof p.id!=='string'||!isInt(p.color,0,0xffffff)) return null;
    out.push({id:p.id,name:cleanName(p.name)||'RIDER',color:p.color}); }
  return out;
}
// two machines can both believe they host (a phone waking up, two people
// opening the same empty room): the newer claim wins, then the lower id
function outranks(t,id){ return t>term||(t===term&&(!host||id<=host)); }

// ---- incoming ----
function hear(d,from){
  const p=peers.get(from); if(!p||!d||typeof d!=='object') return;
  const t=now(); p.heard=t;
  switch(d.k){
    case 'ping': if(isNum(d.t)) post({k:'pong',t:d.t,n:netNow()},from); break;
    case 'pong': if(isNum(d.t)&&isNum(d.n)){
      const rtt=t-d.t; if(rtt<0||rtt>10000) break;
      p.rtt=p.rtt==null?rtt:p.rtt*0.7+rtt*0.3;
      // the quickest recent round trip gives the truest clock; re-learn it
      // every 20 s so a phone that slept does not stay on a stale one
      if(from===host&&(rtt<=clockRtt||t-clockAt>20000)){ clockOff=d.n+rtt/2-t; clockRtt=rtt; clockAt=t; }
    } break;
    case 'hi': p.name=cleanName(d.n)||'RIDER';
      if(iHost()){ seat(from,p.name); pushLobby(); } break;
    case 'lob': hearLobby(d,from); break;
    case 'go': if(from===host&&validGo(d)) beginRace(d); break;
    case 'kick': if(from===host){ quick=null; if(NET) NET.out(); leaveRoom(); problem='THE HOST REMOVED YOU FROM THE ROOM'; paint(); } break;
    case 'quit': if(iHost()&&NET&&d.r===NET.id){ NET.lost(from); pushLobby(); } break;
    case 'ev': if(NET) NET.hearEvent(d,from); break;
  }
}
function hearLobby(d,from){
  if(!isInt(d.term,1,1e6)||!validCourse(d)) return;
  const players=validPlayers(d.players); if(!players) return;
  if(!outranks(d.term,from)){ if(iHost()) post(lobbyMsg(),from); return; }
  if(from!==host){
    const wasMine=iHost();
    host=from; clockRtt=1e9; post({k:'ping',t:now()},from); post({k:'hi',n:myName},from);
    if(wasMine&&NET) NET.standDown();
    boardSoon();
  }
  term=d.term; problem='';
  if(quick&&players.some(p=>p.id===me)) { quick=null; boardSoon(); }      // found a race
  if(!TRACKED_JOIN){ TRACKED_JOIN=true; TRACK('mp-room-joined'); }
  lob={ mode:d.mode, seed:d.seed, diff:d.diff, fill:!!d.fill, open:!!d.open, auto:isNum(d.auto)?d.auto:0, racing:isInt(d.racing,0,1e6)?d.racing:0,
    raceNo:isInt(d.raceNo,0,1e6)?d.raceNo:0, players };
  if(NET) NET.reconcile(d);
  else applyCourse(lob);            // build the mountain now, so START is instant
  paint();
}
function hearState(buf,from){ const p=peers.get(from); if(!p) return; p.heard=now(); if(NET) NET.hearState(buf,from); }
function sendState(u8){
  for(const p of peers.values()){
    if(p.ch&&p.ch.readyState==='open'){ if(p.ch.bufferedAmount<8192) try{ p.ch.send(u8); }catch(e){} }
    else if(sayState) try{ sayState.send(u8,{target:p.id}).catch(()=>{}); }catch(e){}
  }
}

// ------------------------------------------------------------ open rooms ---
// Rooms opened to anyone are advertised as short-lived signed notices on the
// same public relays that introduce players. Browsing only reads notices: no
// connection to another person exists until you actually join their room.
const BOARD=APP_ID+'/open-rooms', LIST_EVERY=15000, LIST_TTL=35000, LIST_MAX=60;
let board=null, notices=new Map();         // notices: publisher key -> { c, n, p, m, s, d, r, at }
let lastAd=-1e9, adKey='', adTimer=0;
let quick=null, autoRoom=false;            // "race anyone": the search, and a room that came out of one

const boardWanted=()=>!!quick||(MP&&MP.open&&!code)||(iHost()&&!!lob&&lob.open);
function boardSoon(){ setTimeout(()=>{ if(boardWanted()) boardOn(); else boardOff(); },0); }
function boardOn(){
  if(board) return;
  const b=board={ since:now(), upAt:0, signer:Trystero.createSigner(), seen:new Set(), clients:[] };
  const sub='dm'+newCode();
  const hello=c=>{
    c.send(JSON.stringify(['REQ',sub,{kinds:[Trystero.topicToKind(BOARD)],since:Trystero.subscribeSince(),'#x':[BOARD]}]));
    if(!b.upAt) b.upAt=now();
    if(iHost()) advertise(true); else notice({k:'who'},[c]);
  };
  for(const url of CFG.relays||RELAYS){
    const c=Trystero.makeSocket(url,raw=>{ if(board===b) hearNotice(raw,sub); },()=>{ if(board===b) hello(c); });
    b.clients.push(c); c.ready.then(()=>{ if(board===b) hello(c); }).catch(()=>{});
  }
  b.timer=setInterval(boardTick,500);
}
function boardOff(){
  if(!board) return;
  clearInterval(board.timer); clearTimeout(adTimer); adTimer=0; for(const c of board.clients) try{ c.close(); }catch(e){}
  board=null; notices.clear(); adKey='';
}
async function notice(o,to){
  const b=board; if(!b) return;
  try{ const e=await Trystero.createEvent(BOARD,JSON.stringify(o),b.signer);
    for(const c of to||b.clients) c.send(e); }catch(e){}
}
function hearNotice(raw,sub){
  if(typeof raw!=='string'||raw.length>2000) return;
  let e,o; try{ const m=JSON.parse(raw); if(m[0]!=='EVENT'||m[1]!==sub) return; e=m[2]; o=JSON.parse(e.content); }catch(x){ return; }
  if(!o||typeof o!=='object'||typeof e.pubkey!=='string'||typeof e.id!=='string'||board.seen.has(e.id)) return;
  if(board.seen.size>3000) board.seen.clear();
  board.seen.add(e.id);                    // every relay delivers its own copy
  if(e.pubkey===board.signer.pubkey||Math.abs(Date.now()/1000-e.created_at)>120) return;
  if(o.k==='who'){ if(iHost()) advertise(true); }
  else if(o.k==='gone') notices.delete(e.pubkey);
  else if(o.k==='room'&&typeof o.c==='string'&&o.c===cleanCode(o.c)&&o.c.length>=4&&isInt(o.p,1,MAX_RIDERS)
      &&validCourse({mode:o.m,seed:o.s,diff:o.d})&&(notices.has(e.pubkey)||notices.size<LIST_MAX))
    notices.set(e.pubkey,{c:o.c,n:cleanName(o.n)||'RIDER',p:o.p,m:o.m,s:o.s,d:o.d,r:!!o.r,at:now()});
}
// host: keep our own notice up to date — on change, when somebody asks, and
// every 15 s; never more than one per 1.5 s
function advertise(asked){
  if(!board||!iHost()) return;
  if(!lob.open){ if(adKey){ adKey=''; notice({k:'gone'}); } return; }
  const o={k:'room',c:code,n:myName,p:Math.max(1,lob.players.length),m:lob.mode,s:lob.seed,d:lob.diff,r:lob.racing?1:0};
  const key=JSON.stringify(o), t=now();
  if(!asked&&key===adKey&&t-lastAd<LIST_EVERY) return;
  if(t-lastAd<1500){ if(!adTimer) adTimer=setTimeout(()=>{ adTimer=0; advertise(true); },1500-(t-lastAd)); return; }
  lastAd=t; adKey=key; notice(o);
}
// joinable rooms, best first: about to start before mid-race, then fullest
function openRooms(){
  const t=now(), by=new Map();
  for(const [k,r] of notices){ if(t-r.at>LIST_TTL){ notices.delete(k); continue; }
    if(r.p<MAX_RIDERS&&r.c!==code&&(!by.has(r.c)||by.get(r.c).at<r.at)) by.set(r.c,r); }
  return [...by.values()].sort((a,b)=>a.r-b.r||b.p-a.p||(a.c<b.c?-1:1));
}
function raceAnyone(){ takeName(); problem=''; TRACK('mp-race-anyone');
  quick={tried:new Set(),from:now(),joining:0}; boardOn(); notice({k:'who'}); paint(); }
function boardTick(){
  const t=now();
  if(quick&&quick.joining){                // trying a room: 12 s to get a seat, then the next one
    const cut=peers.size===0&&quick.failed;
    if(cut||t-quick.joining>12000){ quick.tried.add(code); quick.joining=0; quick.failed=false; quick.from=t-2000; leaveRoom(); }
  } else if(quick){
    const pick=openRooms().find(r=>!quick.tried.has(r.c)), up=board.upAt, waited=t-Math.max(up||t,quick.from);
    if(pick&&waited>900){ quick.joining=t; enterRoom(pick.c,false); }
    else if(up&&waited>3500){ quick=null; openOwn(); }
    else if(!up&&t-quick.from>12000){ quick=null; problem='CAN’T REACH THE MATCHMAKING RELAYS. CHECK YOUR CONNECTION, OR AN AD BLOCKER MAY BE IN THE WAY.'; }
  } else if(autoRoom&&iHost()&&!lob.racing&&lob.players.length===1){
    // two people who searched at the same moment each opened a room: one moves over
    const r=openRooms().find(q=>q.p>1||q.c<code);
    if(r){ autoRoom=false; quick={tried:new Set(),from:t,joining:t}; notice({k:'gone'}); enterRoom(r.c,false); }
  }
  paint();
}
async function openOwn(){ await enterRoom(newCode(),true); if(!iHost()) return;
  autoRoom=true; lob.open=true; TRACK('mp-room-opened'); boardOn(); pushLobby(); }
// Strangers can't nudge a host who wandered off, so an open room runs itself:
// 20 s after a second rider shows up, and 15 s after everybody is home.
function autoStart(){
  if(!lob.open||lob.players.length<2){ lob.auto=0; return false; }
  const t=netNow();
  if(NET||!lob.racing){
    const due=NET?NET.restedAt():t;
    if(due==null){ lob.auto=0; return false; }
    if(!lob.auto) lob.auto=(NET?Math.max(due,t-5000)+AUTO_NEXT:t+AUTO_FIRST);
    if(t>=lob.auto){ startRace(); return true; }
  }
  return false;
}
function settle(){ if(lob.auto) lob.auto=Math.max(lob.auto,netNow()+AUTO_SETTLE); }   // time to load, or to read a rule change
const autoLeft=()=>lob&&lob.auto?Math.max(0,Math.ceil((lob.auto-netNow())/1000)):null;

// ------------------------------------------------------------ race ---------
function startRace(){
  if(!iHost()) return;
  const n=++lob.raceNo; lob.racing=n; lob.auto=0; autoRoom=false;
  const slots=lob.players.map(p=>({h:p.id,n:p.name,c:p.color,d:0}));
  if(lob.fill){
    const names=shuffle(RIVAL_NAMES.filter(x=>!slots.some(s=>s.n===x)));
    const colors=shuffle(JERSEY_POOL.filter(c=>!slots.some(s=>s.c===c)));
    const kinds=shuffle([1,2,3,4,5]);
    while(slots.length<MAX_RIDERS) slots.push({h:'',n:names.pop(),c:colors.pop(),d:kinds.pop()});
  }
  shuffle(slots);
  const go={k:'go',r:n,at:netNow()+START_DELAY,mode:lob.mode,seed:lob.seed,diff:lob.diff,slots};
  post(go); beginRace(go); pushLobby();
}
function validGo(d){
  return isInt(d.r,1,1e6)&&isNum(d.at)&&validCourse(d)&&Array.isArray(d.slots)&&d.slots.length>0&&d.slots.length<=MAX_RIDERS
    &&d.slots.every(s=>s&&typeof s.h==='string'&&isInt(s.c,0,0xffffff)&&isInt(s.d,0,RIDER_DEFS.length-1));
}
function beginRace(go){
  if(!go.slots.some(s=>s.h===me)) return;      // seated for the next one
  if(NET) NET.dismantle();
  applyCourse(go);
  hidePanel();
  NET=makeRace(go);
  TRACK('mp-race-started');
  if(go.slots.some(s=>s.h&&s.h!==me)) TRACK('mp-race-with-people');   // not just a host and the AI
  TRACK(IS_TOUCH?'started-touch':'started-desktop'); TRACK('race-started-'+MODE); TRACK('race-started-'+DIFF_ID);
}

// rider snapshot: 28 bytes, little-endian, times on the shared race clock
const REC=28, HEAD=4;
const TRICK_IDS=[null,'nohander','superman','backflip','heel'];
const F={ground:1,crash:2,boost:4,windup:8,kick:16,rage:32,left:64,pedal:128};
function writeRider(v,o,r,t){
  const q=(x,k,m)=>clamp(Math.round(x*k),-m,m);
  v.setUint8(o,r.slot);
  v.setUint8(o+1,(r.grounded?F.ground:0)|(r.crashed?F.crash:0)|(r.boosting?F.boost:0)|(r.windupT>=0?F.windup:0)
    |(r.strikeKind==='kick'?F.kick:0)|(r.revengeT>0?F.rage:0)|(r.strikeSide<0?F.left:0)|(r.inp.pedal>0?F.pedal:0));
  v.setUint8(o+2,Math.max(0,TRICK_IDS.indexOf(r.trick)));
  v.setInt8(o+3,q(r.steerPos,100,127));
  v.setUint32(o+4,Math.max(0,Math.round(t*1000)),true);
  v.setFloat32(o+8,r.s,true); v.setFloat32(o+12,r.y,true);
  v.setInt16(o+16,q(r.lat,1000,32767),true); v.setInt16(o+18,q(r.vs,256,32767),true);
  v.setInt16(o+20,q(r.vlat,256,32767),true); v.setInt16(o+22,q(r.vy,256,32767),true);
  v.setUint8(o+24,clamp(Math.round(r.trickT*100),0,255)); v.setUint8(o+25,clamp(Math.round(r.driftT*100),0,255));
  v.setUint8(o+26,clamp(Math.round(r.crashT*100),0,255)); v.setUint8(o+27,clamp(Math.round(r.invuln*50),0,255));
}
function readRider(v,o){
  const f=v.getUint8(o+1);
  const n={ slot:v.getUint8(o), f, trick:TRICK_IDS[v.getUint8(o+2)]||null, steer:v.getInt8(o+3)/100, t:v.getUint32(o+4,true)/1000,
    s:v.getFloat32(o+8,true), y:v.getFloat32(o+12,true), lat:v.getInt16(o+16,true)/1000, vs:v.getInt16(o+18,true)/256,
    vlat:v.getInt16(o+20,true)/256, vy:v.getInt16(o+22,true)/256, trickT:v.getUint8(o+24)/100, driftT:v.getUint8(o+25)/100,
    crashT:v.getUint8(o+26)/100, invuln:v.getUint8(o+27)/50 };
  return isNum(n.s)&&isNum(n.y)&&n.s>=S_MIN&&n.s<=S_MAX&&Math.abs(n.lat)<=LAT_CLAMP+1&&Math.abs(n.y)<1e5?n:null;
}

function makeRace(go){
  const id=go.r, fill=lob.fill, seen=new Set();
  let sent=0, lastClock=0, evNo=0, over=false, dead=false;
  let armed='', armedAt=-1e9;                       // press-twice confirmations
  const bySlot=[];

  // ---- grid ----
  DEMO=false; setPaused(false); resetRiders();
  const mySlot=go.slots.findIndex(s=>s.h===me);
  riders.length=0;
  let next=1;
  go.slots.forEach((s,i)=>{
    const r=i===mySlot?ALL[0]:ALL[next++];
    r.slot=i; r.owner=s.h; r.human=!!s.h; r.remote=s.h?s.h!==me:!iHost();
    r.def=Object.assign({},RIDER_DEFS[s.d],{name:cleanName(s.n)||'RIDER'});
    r.lat=START_LATS[i]; r.y=groundHeight(r.s,r.lat); r.meter=s.h?0:r.meter;
    r.steerPos=0; r.net={snap:null,es:0,el:0,ey:0,pred:-1,fwd:-1};
    recolorRider(r,s.c); bySlot[i]=r;
    if(r.human&&r.remote) r.tag=makeTag(r);
  });
  riders.push(ALL[0],...bySlot.filter(r=>r!==ALL[0]));
  syncField();
  countDur=START_DELAY/1000; state='countdown';
  $('title').classList.add('hidden'); $('hud').classList.remove('hidden');

  function syncField(){
    for(const r of ALL){ const on=riders.includes(r); r.viz.root.visible=on; r.viz.shadow.visible=on;
      if(!on&&r.tag) dropTag(r); }
    hudEls.dots.forEach((d,i)=>{ d.style.display=i<riders.length?'':'none';
      if(riders[i]) d.style.background='#'+riders[i].color.toString(16).padStart(6,'0'); });
    hudEls.pos.querySelector('.small').textContent=' /'+riders.length;
  }
  // The race clock steps once per frame, with the frame. Positions, snapshots and
  // projections all read the same instant; mixing in "right now" would bake in a
  // lag of however long this frame has been running.
  let frameAt=now();
  const clock=()=>(lastClock=Math.max(lastClock,(frameAt+clockOff-go.at)/1000,0));
  const mine=r=>!r.remote;
  const stillRiding=()=>riders.filter(r=>r.human&&!r.finished);
  let homeAt=null, firstHome=null;                  // when everybody / the first human was down (host clock)

  // ---- events: must arrive, in any order, exactly once ----
  function emit(e){ const d={k:'ev',r:id,i:me+':'+(++evNo),e}; seen.add(d.i); post(d); }
  function hearEvent(d,from){
    if(d.r!==id||typeof d.i!=='string'||seen.has(d.i)||!d.e||typeof d.e!=='object') return;
    const e=d.e, r=isInt(e.s,0,MAX_RIDERS-1)?bySlot[e.s]:null;
    if(!r||!riders.includes(r)) return;
    // the host may speak for anybody (it relays, and it rides the AI);
    // everybody else only for the rider they are actually on
    if(from!==host&&(r.owner!==from||!d.i.startsWith(from+':')||e.t==='drop'||e.t==='tell')) return;
    seen.add(d.i);
    if(iHost()) for(const p of peers.values()) if(p.id!==from) post(d,p.id);   // for pairs with no direct link
    if(e.t==='swing'&&r.remote){ r.strikeSide=e.l?-1:1; if(e.kick) r.kickAnimT=0; else r.punchAnimT=0;
      if(Math.abs(r.s-player.s)<40) AudioSys.whoosh(); }
    else if(e.t==='tell'){ if(r===player) AudioSys.tell(); }
    else if(e.t==='fin'&&r.remote&&isNum(e.at)) markFinished(r,e.at);
    else if(e.t==='hit') takeHit(r,isInt(e.v,0,MAX_RIDERS-1)?bySlot[e.v]:null,e);
    else if(e.t==='drop') applyDrop(r,!!e.bot);
  }
  function takeHit(from,v,e){
    if(!v||v.remote||!riders.includes(v)||Math.abs(from.s-v.s)>15) return;
    const kind=e.kick?'kick':'punch', side=e.l?-1:1;
    if(!crashRider(v,kind==='kick'?'kicked':'punched')) return;   // already down, or still blinking
    v.vlat+=side*(kind==='kick'?4.5:3);
    if(v.isPlayer){
      AudioSys.strikeLand(1,kind);
      if(e.pay) tookPayback(from);
      else if(from.human) setTimeout(()=>{ if(!dead) popup(from.def.name+' DECKED YOU!','down'); },500);
    } else if(from.human) holdGrudge(v,from);
  }
  function markFinished(r,at){
    if(r.finished) return;
    r.finished=true; r.finishTime=at; r.crashed=false; r.trick=null;
    if(r.human&&!player.finished) popup(r.def.name+' IS DOWN THE HILL','small');
  }
  // somebody left: the AI takes the bars, or — with AI riders off — they're gone
  function applyDrop(r,bot){
    const name=r.def.name;
    if(r===player) return;
    r.human=false; r.owner='';
    if(r.tag) dropTag(r);
    if(bot){
      if(iHost()) adopt(r);
      if(!r.finished) popup(name+' LEFT — AI TAKES OVER','small');
    } else if(!r.finished){
      const i=riders.indexOf(r); if(i>0) riders.splice(i,1);
      syncField(); popup(name+' LEFT','small');
    }
  }
  // start simulating a rider that used to live on another machine
  function adopt(r){
    r.remote=false; r.reactT=0; r.windupT=-1; r.windupTarget=null; r.punchCd=2; r.revengeT=0; r.boostLatch=false;
    if(r.def.trick===0) Object.assign(r.def,RIDER_DEFS[1+r.slot%5],{name:r.def.name});
  }

  // ---- snapshots ----
  function flush(){
    const recs=[], t=clock();
    for(const r of riders){
      if(mine(r)) recs.push(r);
      else if(iHost()&&r.net.snap&&r.net.snap.t>r.net.fwd){ recs.push(r); }
    }
    if(!recs.length||!peers.size) return;
    const u8=new Uint8Array(HEAD+REC*recs.length), v=new DataView(u8.buffer);
    v.setUint8(0,PROTO); v.setUint8(1,id&255); v.setUint8(2,recs.length);
    recs.forEach((r,i)=>{ const o=HEAD+i*REC;
      if(mine(r)) writeRider(v,o,r,t);
      else { u8.set(r.net.raw,o); r.net.fwd=r.net.snap.t; } });
    sendState(u8);
  }
  function hearState(buf,from){
    const u8=buf instanceof ArrayBuffer?new Uint8Array(buf):buf;
    if(!(u8 instanceof Uint8Array)||u8.length<HEAD||u8[0]!==PROTO||u8[1]!==(id&255)||u8.length<HEAD+u8[2]*REC) return;
    const v=new DataView(u8.buffer,u8.byteOffset,u8.byteLength);
    for(let i=0;i<u8[2];i++){
      const o=HEAD+i*REC, n=readRider(v,o), r=n&&bySlot[n.slot];
      if(!r||!r.remote||(from!==r.owner&&from!==host)) continue;      // you may only move your own riders
      if(r.net.snap&&n.t<=r.net.snap.t) continue;                     // late, or already had it the short way
      if(n.t>clock()+1) continue;
      const first=!r.net.snap;
      r.net.snap=n; r.net.raw=u8.slice(o,o+REC);
      // carry the visible error over and melt it away, instead of jumping
      const p=project(r,n);
      r.net.es=r.s-p.s; r.net.el=r.lat-p.lat; r.net.ey=r.y-p.y;
      if(first||Math.abs(r.net.es)>12) r.net.es=r.net.el=r.net.ey=0;
    }
  }
  // where a snapshot's rider is right now
  function project(r,n){
    const a=clamp(clock()-n.t,-0.1,0.6), crash=!!(n.f&F.crash);
    const s=n.s+(crash?Math.max(0,n.vs*a-3*a*a):n.vs*a), lat=clamp(n.lat+n.vlat*a*(crash?0.5:1),-LAT_CLAMP,LAT_CLAMP);
    const g=groundHeight(s,lat);
    if(n.f&F.ground) return {a,s,lat,y:g,ground:true,vy:n.vy};
    const y=n.y+n.vy*a-0.5*G*a*a;
    return y<=g?{a,s,lat,y:g,ground:true,vy:0}:{a,s,lat,y,ground:false,vy:n.vy-G*a};
  }
  function moveRemotes(dt){
    const melt=Math.exp(-dt*10);
    for(const r of riders){
      if(!r.remote) continue;
      const n=r.net.snap;
      if(r.punchCd>0) r.punchCd-=dt;
      if(!n) continue;
      const p=project(r,n);
      r.net.es*=melt; r.net.el*=melt; r.net.ey*=melt;
      r.s=p.s+r.net.es; r.lat=clamp(p.lat+r.net.el,-LAT_CLAMP,LAT_CLAMP);
      const g=groundHeight(r.s,r.lat);
      r.y=p.ground?Math.max(g,g+r.net.ey):Math.max(g,p.y+r.net.ey);
      r.grounded=p.ground; r.airTime=p.ground?0:r.airTime+dt;
      r.vs=n.vs; r.vlat=n.vlat; r.vy=p.vy; r.steerPos=n.steer; r.driftT=n.driftT;
      r.boosting=!!(n.f&F.boost); r.revengeT=n.f&F.rage?1:0; r.inp.pedal=n.f&F.pedal?1:0;
      if(n.f&F.windup){ r.windupT=0; r.strikeSide=n.f&F.left?-1:1; } else r.windupT=-1;
      r.invuln=Math.max(0,n.invuln-p.a);
      const tt=n.trickT+p.a;
      if(n.trick&&tt<TRICKS[n.trick].dur){ r.trick=n.trick; r.trickT=tt; } else r.trick=null;
      // a rider we just decked goes down at once, before their own machine confirms it
      const down=(!!(n.f&F.crash)||now()<r.net.pred)&&!r.finished;
      if(down&&!r.crashed){ floor(r); if(now()>=r.net.pred&&Math.abs(r.s-player.s)<45) crashVoice('punched',0.4); }
      else if(!down) r.crashed=false;
      if(r.crashed) r.crashT=n.f&F.crash?n.crashT+p.a:r.crashT+dt;
    }
  }
  function floor(r){ r.crashed=true; r.crashT=0; r.crashN++; r.trick=null; r.windupT=-1;
    r.crashSpinX=4+Math.random()*6; r.crashSpinY=(Math.random()-0.5)*8; }

  // ---- leaving, restarting ----
  function twice(what){ const t=now(), ok=armed===what&&t-armedAt<2500; armed=ok?'':what; armedAt=t; return ok; }
  function dismantle(){
    if(dead) return; dead=true;
    for(const r of ALL){ if(r.tag) dropTag(r); }
    riders.length=0; riders.push(...ALL);
    ALL.forEach((r,i)=>{ r.def=HOME_DEFS[i]; r.human=false; r.remote=false; r.owner=''; r.huntWho=null; r.windupTarget=null; });
    syncField();
    $('resAgain').innerHTML=RES_AGAIN; $('homeBtn').textContent='⌂ HOME';
    NET=null;
  }
  function toLobby(note){ dismantle(); AudioSys.stopMusic(); if(lob) applyCourse(lob); refreshTitle(); startDemoRace(); $('results').classList.add('hidden');
    problem=note||''; showPanel(); }

  return {
    id,
    clock, countT:()=>countDur-(go.at-netNow())/1000,
    seats:()=>bySlot.map(r=>({o:r.owner,f:r.finished?r.finishTime:null,in:riders.includes(r)})),
    // rAF hands over real elapsed time; a hitch is caught up in small steps so
    // it costs a stutter, not track position
    // since when an open room could reasonably start the next race; null = still racing
    restedAt(){
      const t=netNow(), left=stillRiding().length, any=riders.some(r=>r.human&&r.finished);
      if(any&&firstHome==null) firstHome=t;
      if(!left&&homeAt==null) homeAt=t;
      return !left?homeAt:firstHome!=null&&t-firstHome>AFK_FINISH?firstHome+AFK_FINISH:null;
    },
    advance(gap,at){
      frameAt=at;
      for(let left=clamp(gap,0,2);left>1e-4&&NET===this;left-=0.05) simFrame(Math.min(left,0.05));
      if(NET!==this) return;
      sent+=gap; if(sent>=SEND_EVERY){ sent=Math.min(sent-SEND_EVERY,SEND_EVERY); flush(); }
    },
    moveRemotes, hearState, hearEvent, dismantle, out:toLobby,
    // pair every AI rider with one human, spread evenly, so everybody has
    // company on the hill; a grudge overrides it
    rivalOf(r){
      if(r.revengeT>0&&r.huntWho&&riders.includes(r.huntWho)&&isHuman(r.huntWho)) return r.huntWho;
      const h=riders.filter(o=>isHuman(o)&&!o.finished).sort((a,b)=>a.slot-b.slot);
      return h.length?h[r.slot%h.length]:player;
    },
    swing(r,kind){ emit({t:'swing',s:r.slot,kick:kind==='kick'?1:0,l:r.strikeSide<0?1:0}); },
    tell(o){ emit({t:'tell',s:o.slot}); },
    strike(from,v,kind,side){
      v.net.pred=now()+450; floor(v);
      emit({t:'hit',s:from.slot,v:v.slot,kick:kind==='kick'?1:0,l:side<0?1:0,pay:from.revengeT>0&&v.human?1:0});
    },
    finished(r){ emit({t:'fin',s:r.slot,at:r.finishTime}); if(r.isPlayer) TRACK('mp-race-finished'); },
    // host only: a player's connection died, or they chose to leave the race
    lost(pid){ const r=riders.find(q=>q.owner===pid); if(!r) return;
      const bot=fill||r.finished; emit({t:'drop',s:r.slot,bot:bot?1:0}); applyDrop(r,bot); },
    // a dead connection can take half a minute to be reported, and a phone that
    // switched apps just goes quiet; neither may leave a rider parked on the hill
    dropSilent(){ const t=now();
      for(const r of riders.slice()) if(r.owner&&r.remote&&!r.finished){ const p=peers.get(r.owner);
        if(!p||t-p.heard>SILENT) this.lost(r.owner); } },
    takeOver(old){
      for(const r of riders) if(r.remote&&!r.owner) adopt(r);
      this.lost(old); this.dropSilent();
      if(!over) popup('YOU’RE THE HOST NOW','small');
    },
    standDown(){ for(const r of riders) if(!r.isPlayer&&!r.owner) r.remote=true; },
    // the host's periodic lobby message doubles as the truth about the race
    reconcile(d){
      if(d.racing!==id){
        if(d.racing===0&&!player.finished) toLobby('THE HOST ENDED THE RACE');
        else if(d.racing===0) over=true;
        return;
      }
      if(!Array.isArray(d.seats)||d.seats.length!==bySlot.length) return;
      if(d.seats[mySlot]&&d.seats[mySlot].o!==me&&!player.finished){ toLobby('YOU DROPPED OUT OF THAT ONE — BACK IN FOR THE NEXT RACE'); return; }
      d.seats.forEach((q,i)=>{ const r=bySlot[i];
        if(!q||r===player||!riders.includes(r)) return;
        if(r.remote&&isNum(q.f)) markFinished(r,q.f);
        if(r.owner&&q.o!==r.owner) applyDrop(r,!!q.in); });
    },
    quit(){
      if(iHost()&&!over){
        const n=stillRiding().filter(r=>r!==player).length;
        if((n||!player.finished)&&!twice('quit')){ popup('AGAIN TO END THE RACE FOR EVERYONE','small'); return; }
        lob.racing=0; toLobby(); pushLobby();
      } else {
        if(!player.finished&&!twice('quit')){ popup('AGAIN TO LEAVE THE RACE','small'); return; }
        if(!player.finished) post({k:'quit',r:id});
        toLobby();
      }
    },
    again(){
      if(!iHost()){ if(over) toLobby(); return; }
      if(stillRiding().length&&!twice('again')){ popup('AGAIN TO RESTART FOR EVERYONE','small'); return; }
      startRace();
    },
    paintResults(){
      const n=stillRiding().length, el=$('resAgain'), key=IS_TOUCH?'TAP':'R', hot=now()-armedAt<2500;
      const auto=autoLeft(), soon=auto!=null?'NEXT RACE IN '+auto:'';
      const left=n+(n===1?' RIDER':' RIDERS')+' STILL ON THE HILL';
      const txt=iHost()?(hot&&armed==='quit'?left+' — ⌂ AGAIN TO END IT FOR EVERYONE'
          :hot&&armed==='again'?left+' — '+key+' AGAIN TO RESTART ANYWAY'
          :n&&!soon?left+'…':(soon?soon+' · ':'')+key+' — RACE '+(soon?'NOW':'AGAIN'))
        :soon?soon:over?'BACK TO THE LOBBY WITH ⌂':n?left+'…':'WAITING FOR THE HOST TO START THE NEXT ONE';
      if(el.textContent!==txt) el.textContent=txt;
      if($('homeBtn').textContent!=='⌂ LOBBY') $('homeBtn').textContent='⌂ LOBBY';
    },
    drawTags(){
      for(const r of riders){ const s=r.tag; if(!s) continue;
        const d=camera.position.distanceTo(r.viz.root.position);
        s.visible=d<140&&d>2;
        if(!s.visible) continue;
        s.position.copy(r.viz.root.position); s.position.y+=2.35+d*0.012;
        const k=0.55+d*0.05; s.scale.set(k*4,k,1);          // legible far off, modest up close
      }
    },
  };
}
const RES_AGAIN=$('resAgain').innerHTML;

// floating name over every other human
function makeTag(r){
  const c=document.createElement('canvas'); c.width=256; c.height=64;
  const g=c.getContext('2d'); g.font='italic 900 36px Arial'; g.textAlign='center'; g.textBaseline='middle';
  g.lineJoin='round'; g.lineWidth=9; g.strokeStyle='rgba(0,0,0,.85)'; g.strokeText(r.def.name,128,34,240);
  g.fillStyle='#'+r.color.toString(16).padStart(6,'0'); g.fillText(r.def.name,128,34,240);
  const s=new THREE.Sprite(new THREE.SpriteMaterial({map:new THREE.CanvasTexture(c),transparent:true,depthTest:false,depthWrite:false,fog:false}));
  s.renderOrder=6; s.visible=false; scene.add(s); return s;
}
function dropTag(r){ scene.remove(r.tag); r.tag.material.map.dispose(); r.tag.material.dispose(); r.tag=null; }

// ------------------------------------------------------------ lobby UI -----
const css=document.createElement('style');
css.textContent=`
  body.mp-open #title, body.mp-open #touchUI, body.mp-open #hud { display:none !important; }
  #mp { position:absolute; inset:0; z-index:7; display:flex; overflow-y:auto; color:#fff; font-style:italic;
    background:linear-gradient(180deg, rgba(8,12,20,.45), rgba(8,12,20,.75)); touch-action:pan-y; padding:14px; box-sizing:border-box; }
  #mp .box { margin:auto; width:min(660px,100%); box-sizing:border-box; background:rgba(0,0,0,.74); border:3px solid #fff;
    box-shadow:6px 6px 0 rgba(0,0,0,.7); padding:20px 26px; }
  #mp h2 { margin:0 0 12px; font-size:32px; line-height:1; color:#ffd23f; text-shadow:3px 3px 0 #000; letter-spacing:1px; }
  #mp .cols { display:grid; grid-template-columns:1fr 1fr; gap:22px; }
  #mp label, #mp .lab { display:block; font-size:12px; color:#9fd; letter-spacing:1px; margin:0 0 5px; }
  #mp input { width:100%; box-sizing:border-box; padding:9px 12px; font:italic 900 18px Arial,sans-serif; color:#fff; letter-spacing:1px;
    background:rgba(20,34,56,.9); border:2px solid rgba(255,255,255,.55); border-radius:0; text-transform:uppercase;
    user-select:text; -webkit-user-select:text; touch-action:manipulation; }
  #mp input:focus { outline:none; border-color:#ffd23f; }
  #mp button { padding:10px 16px; font:italic 900 15px Arial,sans-serif; color:#fff; background:rgba(80,140,255,.30);
    border:2px solid #fff; box-shadow:3px 3px 0 rgba(0,0,0,.7); cursor:pointer; letter-spacing:.5px; touch-action:manipulation; }
  #mp button:hover { background:rgba(80,140,255,.55); }
  #mp button:focus-visible { outline:3px solid #ffd23f; outline-offset:2px; }
  #mp button.go { background:rgba(255,140,0,.45); }  #mp button.go:hover { background:rgba(255,140,0,.75); }
  #mp button:disabled { opacity:.4; cursor:default; }
  #mp .wide { width:100%; }
  #mp .code { font-size:40px; line-height:1; letter-spacing:6px; color:#ffd23f; text-shadow:3px 3px 0 #000; user-select:text; -webkit-user-select:text; }
  #mp .seat { display:flex; align-items:center; gap:9px; height:32px; font-size:16px; border-bottom:1px solid rgba(255,255,255,.18); white-space:nowrap; }
  #mp .seat i { width:14px; height:14px; border:1px solid #000; flex:none; }
  #mp .seat span { flex:1; overflow:hidden; text-overflow:ellipsis; }
  #mp .seat small { font-size:11px; color:#9fb4c8; }
  #mp .seat.me span { color:#ffd23f; }  #mp .seat.free { color:#8a97a5; }
  #mp .opt { display:flex; align-items:center; justify-content:space-between; gap:8px; width:100%; margin-bottom:9px; text-align:left; }
  #mp .opt b { color:#ffd23f; }
  #mp .foot { display:flex; gap:12px; margin-top:16px; }  #mp .foot .go { flex:1; font-size:19px; }
  #mp .top { display:flex; align-items:flex-end; justify-content:space-between; gap:22px; margin-bottom:16px; }  #mp .top h2 { margin:0; }
  #mp .top .nm { width:calc(50% - 11px); }
  #mp .open { display:flex; align-items:center; gap:8px; width:100%; margin-bottom:7px; padding:8px 11px; font-size:13px; text-align:left; white-space:nowrap; }
  #mp .open span { flex:1; overflow:hidden; text-overflow:ellipsis; }  #mp .open b { color:#ffd23f; }  #mp .open small { color:#cfe3ff; }
  #mp .none { font-size:13px; line-height:1.4; color:#9fb4c8; }
  #mp .fine { flex:1; align-self:center; font-size:11px; line-height:1.35; color:#9fb4c8; font-style:normal; }
  #mp .seat button { padding:1px 7px; font-size:12px; border-width:1px; box-shadow:none; background:rgba(200,60,50,.35); }
  #mp .msg { min-height:18px; margin-top:12px; font-size:13px; line-height:1.4; color:#cfe3ff; }  #mp .msg.bad { color:#ff9a8f; }
  @media (max-width:560px){ #mp .cols { grid-template-columns:1fr; gap:16px; } #mp .box { padding:16px; } }
  @media (max-height:460px){ #mp { padding:6px; } #mp .box { padding:10px 16px; } #mp h2 { font-size:22px; margin-bottom:6px; }
    #mp .code { font-size:28px; } #mp .seat { height:25px; font-size:14px; } #mp button { padding:7px 12px; font-size:13px; }
    #mp input { padding:6px 10px; font-size:16px; } #mp .opt { margin-bottom:5px; } #mp .top { margin-bottom:8px; } #mp .open { padding:5px 10px; margin-bottom:5px; } #mp .foot { margin-top:8px; } #mp .msg { margin-top:6px; font-size:12px; } }
`;
document.head.appendChild(css);
const el=document.createElement('div'); el.id='mp'; el.className='hidden';
el.innerHTML=`
  <div class="box" id="mpDoor">
    <div class="top"><h2>MULTIPLAYER</h2><div class="nm"><label for="mpName">YOUR NAME</label><input id="mpName" maxlength="10" autocomplete="off" spellcheck="false"></div></div>
    <div class="cols">
      <div><div class="lab">WITH WHOEVER IS AROUND</div><button class="go wide" id="mpAny">RACE ANYONE</button>
        <div class="lab" style="margin-top:14px">OPEN ROOMS</div><div id="mpOpen"></div></div>
      <div><div class="lab">WITH FRIENDS</div><button class="wide" id="mpNew">CREATE PRIVATE ROOM</button>
        <label for="mpCode" style="margin-top:14px">GOT A CODE?</label>
        <div style="display:flex;gap:8px"><input id="mpCode" maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false"><button id="mpJoin">JOIN</button></div></div>
    </div>
    <div class="msg" id="mpDoorMsg" role="status"></div>
    <div class="foot"><button id="mpBack">◀ BACK</button><div class="fine">Riders connect directly to each other, so people in your room could see your IP address.</div></div>
  </div>
  <div class="box" id="mpRoom">
    <div class="cols">
      <div><div class="lab">ROOM CODE</div><div class="code" id="mpShow"></div></div>
      <div style="align-self:end"><button class="wide" id="mpInvite"></button></div>
    </div>
    <div class="cols" style="margin-top:14px">
      <div><div class="lab">ON THE GRID</div><div id="mpSeats"></div></div>
      <div><div class="lab" id="mpRules"></div>
        <button class="opt" id="mpMode"></button><button class="opt" id="mpDiff"></button><button class="opt" id="mpFill"></button><button class="opt" id="mpPub"></button></div>
    </div>
    <div class="msg" id="mpMsg" role="status"></div>
    <div class="foot"><button id="mpLeave">◀ LEAVE</button><button class="go" id="mpGo"></button></div>
  </div>`;
$('wrap').appendChild(el);
// taps in here must not reach the game's "tap anywhere to start"
el.addEventListener('pointerdown',e=>{ e.stopPropagation(); AudioSys.ensure(); });
el.addEventListener('dblclick',e=>e.stopPropagation());

function setText(id,t){ const n=$(id); if(n.textContent!==t) n.textContent=t; }
function opt(id,label,value,on){ const n=$(id), h=label+' <b>'+value+'</b>'; if(n.dataset.h!==h){ n.dataset.h=h; n.innerHTML=h; } n.disabled=!on; }
function paint(){
  if(!MP||!MP.open) return;
  const inRoom=!!code;
  $('mpDoor').classList.toggle('hidden',inRoom); $('mpRoom').classList.toggle('hidden',!inRoom);
  if(!inRoom){
    setText('mpDoorMsg',problem); $('mpDoorMsg').className='msg bad';
    setText('mpAny',quick?'LOOKING FOR RIDERS…':'RACE ANYONE'); $('mpAny').disabled=!!quick;
    paintOpen(); return;
  }
  setText('mpShow',code);
  if(!$('mpInvite').dataset.busy) setText('mpInvite',canShare()?'📨 SEND INVITE LINK':'📋 COPY INVITE LINK');
  const L=lob, hosting=iHost();
  // ---- seats
  const box=$('mpSeats'), key=JSON.stringify([L&&L.players,L&&L.fill,host,hosting,[...peers.values()].map(p=>p.rtt&&Math.round(p.rtt/10))]);
  if(box.dataset.k!==key){ box.dataset.k=key; box.textContent='';
    for(let i=0;i<MAX_RIDERS;i++){
      const p=L&&L.players[i], d=document.createElement('div'), chip=document.createElement('i'), n=document.createElement('span'), s=document.createElement('small');
      d.className='seat'+(p?(p.id===me?' me':''):' free');
      chip.style.background=p?'#'+p.color.toString(16).padStart(6,'0'):'transparent';
      n.textContent=p?p.name:L?(L.fill?'AI RIDER':'EMPTY'):'';
      const q=p&&peers.get(p.id);
      s.textContent=!p?'':[p.id===me?'YOU':'',p.id===host?'HOST':'',q&&q.rtt!=null?Math.round(q.rtt)+' ms':''].filter(Boolean).join(' · ');
      d.append(chip,n,s);
      if(hosting&&p&&p.id!==me){ const x=document.createElement('button'); x.textContent='✕'; x.title='Remove '+p.name;
        x.setAttribute('aria-label','Remove '+p.name); x.onclick=()=>kick(p.id); d.append(x); }
      box.append(d);
    } }
  // ---- rules
  const c=L||{mode:MODE,seed:CUR_SEED,diff:DIFF_ID,fill:true};
  setText('mpRules',hosting?'TAP TO CHANGE':'THE HOST PICKS');
  opt('mpMode','⛰ MOUNTAIN',terrLabel(c.mode)+(c.mode==='daily'?' '+seedLabel(c.seed):''),hosting&&!L.racing);
  opt('mpDiff','🔥 DIFFICULTY',DIFFS[c.diff].label,hosting&&!L.racing);
  opt('mpFill','🤖 AI FILLS EMPTY SPOTS',c.fill?'ON':'OFF',hosting&&!L.racing);
  opt('mpPub','🌍 OPEN TO ANYONE',c.open?'ON':'OFF',hosting);
  // ---- status + the big button
  const go=$('mpGo'), wait=now()-joinedAt; let msg=problem, bad=!!problem, label='WAITING FOR THE HOST', can=false;
  const seated=L&&L.players.some(p=>p.id===me);
  if(hosting){
    label=L.racing?'RACE IN PROGRESS':'START RACE'; can=!L.racing&&(L.fill||L.players.length>1);
    const left=autoLeft(); if(left!=null&&!L.racing) label='START NOW · '+left;
    if(!msg) msg=L.players.length>1?(L.open?'Open rooms start by themselves. More riders can still join.':'')
      :L.open?'You’re first here, and others can find this room now. Start with the AI any time: newcomers join the next race.'
      :'Send the link to your friends. They appear here as they arrive — up to '+MAX_RIDERS+' riders.';
    if(!msg&&relayDown) msg='';
    if(relayDown&&L.players.length<2){ msg='CAN’T REACH THE MATCHMAKING RELAYS. CHECK YOUR CONNECTION, OR AN AD BLOCKER MAY BE IN THE WAY.'; bad=true; }
  } else if(!host&&quick){ label='JOINING…'; msg='Found an open room. Connecting…';
  } else if(!host){
    label='LOOKING FOR THE ROOM…';
    if(relayDown){ msg='CAN’T REACH THE MATCHMAKING RELAYS. CHECK YOUR CONNECTION, OR AN AD BLOCKER MAY BE IN THE WAY.'; bad=true; }
    else if(wait>12000&&me){ label='OPEN THIS ROOM MYSELF'; can=true;
      if(!msg) msg='Nobody is answering in this room yet. Check the code, keep waiting, or open it yourself.'; }
    else if(!msg) msg='Connecting — this can take a few seconds.';
  } else if(!seated){ label='ROOM IS FULL'; if(!msg) msg='Six riders already. You’ll get a spot when somebody leaves.'; }
  else if(L.racing){ label='RACE IN PROGRESS'; if(!msg) msg='You’re in the next one.'; }
  else { const left=autoLeft(); if(left!=null) label='STARTING IN '+left; if(!msg) msg='You’re in. The race starts for everyone at once.'; }
  setText('mpGo',label); go.disabled=!can;
  setText('mpMsg',msg); $('mpMsg').className='msg'+(bad?' bad':'');
}
function paintOpen(){
  const box=$('mpOpen'), list=openRooms().slice(0,3), looking=!board||!board.upAt||now()-board.upAt<2500,
    lost=!!board&&!board.upAt&&now()-board.since>12000;
  const key=JSON.stringify([list.map(r=>[r.c,r.n,r.p,r.m,r.d,r.r]),looking,lost]);
  if(box.dataset.k===key) return;
  box.dataset.k=key; box.textContent='';
  if(!list.length){ const d=document.createElement('div'); d.className='none';
    d.textContent=lost?'Can’t reach the matchmaking relays right now.':looking?'Looking…':'Nobody has a room open right now. RACE ANYONE opens one for others to find.'; box.append(d); }
  for(const r of list){
    const b=document.createElement('button'), n=document.createElement('span'), s=document.createElement('small'), c=document.createElement('b');
    b.className='open'; n.textContent=r.n; s.textContent=(r.r?'RACING · ':'')+terrLabel(r.m)+' · '+DIFFS[r.d].label; c.textContent=r.p+'/'+MAX_RIDERS;
    b.append(n,s,c); b.onclick=()=>{ quick=null; join(r.c); }; box.append(b);
  }
}
function canShare(){ return IS_TOUCH&&!!navigator.share; }
function inviteLink(){
  // inside a portal's iframe, or from a file on disk, our own address is no use to anybody else
  let framed=true; try{ framed=window.top!==window; }catch(e){}
  const base=!framed&&/^https?:$/.test(location.protocol)?location.origin+location.pathname:PUBLIC_URL;
  return base+'#room='+code;
}
function showPanel(){ MP.open=true; for(const k in keys) keys[k]=false; pressQueue.enter=false; clearTouchBoost();
  document.body.classList.add('mp-open'); el.classList.remove('hidden'); boardSoon(); paint(); }
function hidePanel(){ MP.open=false; boardSoon(); document.body.classList.remove('mp-open'); el.classList.add('hidden');
  if(document.activeElement&&el.contains(document.activeElement)) document.activeElement.blur(); }
function takeName(){ const n=cleanName($('mpName').value)||myName; myName=n; $('mpName').value=n;
  try{ localStorage.setItem(NAME_KEY,n); }catch(e){} }
function create(){ quick=null; autoRoom=false; takeName(); TRACK('mp-room-created'); enterRoom(newCode(),true); }
function join(c){ c=cleanCode(c); if(c.length<4){ problem='THAT CODE LOOKS TOO SHORT'; paint(); return; } takeName(); enterRoom(c,false); }
function kick(id){ if(!iHost()) return; banned.add(id); post({k:'kick'},id);
  lob.players=lob.players.filter(p=>p.id!==id); seatWaiting(); pushLobby(); }
async function backOut(){
  if(quick&&!code){ quick=null; paint(); return; }     // first BACK just calls off the search
  quick=null; autoRoom=false; if(iHost()&&lob.open) notice({k:'gone'}); if(code){ const p=leaveRoom(); problem=''; paint(); await p; } else { problem=''; hidePanel(); refreshTitle(); } }
function change(fn){ if(!iHost()||lob.racing) return; AudioSys.uiTick(true); autoRoom=false; fn(); settle(); applyCourse(lob); pushLobby(); }

$('mpName').value=myName;
$('mpNew').onclick=create;
$('mpAny').onclick=raceAnyone;
$('mpPub').onclick=()=>{ if(!iHost()) return; AudioSys.uiTick(true); lob.open=!lob.open; lob.auto=0; autoRoom=false;
  if(lob.open){ TRACK('mp-room-opened'); boardOn(); pushLobby(); } else { pushLobby(); setTimeout(boardSoon,400); } };
$('mpJoin').onclick=()=>join($('mpCode').value);
$('mpBack').onclick=$('mpLeave').onclick=backOut;
$('mpMode').onclick=()=>change(()=>{ lob.mode=MODES[(MODES.indexOf(lob.mode)+1)%MODES.length];
  lob.seed=lob.mode==='daily'?dailySeed():TERRAINS[lob.mode].seed; });
$('mpDiff').onclick=()=>change(()=>{ lob.diff=DIFF_ORDER[(DIFF_ORDER.indexOf(lob.diff)+1)%DIFF_ORDER.length]; });
$('mpFill').onclick=()=>change(()=>{ lob.fill=!lob.fill; });
$('mpGo').onclick=()=>{
  if(iHost()){ if(IS_TOUCH) enterFullscreen(); startRace(); }
  else if(!host&&me){ problem=''; becomeHost(1); }
};
$('mpInvite').onclick=()=>{
  const link=inviteLink(), b=$('mpInvite');
  TRACK('mp-invite-sent');
  if(canShare()){ navigator.share({title:'DOWNHILL MAYHEM',text:'Race me down the mountain:',url:link}).catch(()=>{}); return; }
  const done=()=>{ b.dataset.busy='1'; b.textContent='COPIED! PASTE IT ANYWHERE'; setTimeout(()=>{ delete b.dataset.busy; paint(); },2000); };
  try{ navigator.clipboard.writeText(link).then(done).catch(()=>prompt('Copy your invite link:',link)); }
  catch(e){ prompt('Copy your invite link:',link); }
};
window.addEventListener('pagehide',()=>{ if(room) try{ room.leave(); }catch(e){} });

MP={
  open:false,
  show(c){ TRACK('mp-opened'); showPanel();
    if(c&&c!==code){ $('mpCode').value=c; enterRoom(cleanCode(c),false); }
    else if(!code&&!IS_TOUCH) $('mpName').focus(); },
  key(e){
    if(e.code==='Escape'){ e.preventDefault(); backOut(); }
    else if(e.code==='Enter'&&e.target.tagName==='INPUT'){ e.preventDefault(); if(e.target.id==='mpCode') join(e.target.value); else takeName(); }
  },
  // read-only view for tests and the curious
  get rooms(){ return openRooms(); },
  get info(){ return { code, me, host, term, lob, problem, clockOff, peers:[...peers.values()].map(p=>({id:p.id,name:p.name,rtt:p.rtt,fast:!!p.ch&&p.ch.readyState==='open'})) }; },
};
})();
