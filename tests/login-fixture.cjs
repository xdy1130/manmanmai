// Local-only harness. The page's own submit, restore, storage, sync and renderAll
// functions run in a fresh VM. Only unrelated visual sections and platform I/O are simulated.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const USER = {id:'fixture-a', email:'a@example.invalid'};
const OTHER = {id:'fixture-b', email:'b@example.invalid'};
const noop = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));
const dir = path.dirname(__dirname);
const site = path.resolve(process.env.LOGIN_SITE || (fs.existsSync(path.join(dir,'site')) ? path.join(dir,'site') : dir));
const localModules = process.env.LOGIN_MODULES ? path.resolve(process.env.LOGIN_MODULES)
  : (fs.existsSync(path.join(dir,'site')) ? path.resolve(dir,'../../live-minimal') : undefined);
const html = fs.readFileSync(path.join(site,'index.html'),'utf8');
const makeError = (message,status) => Object.assign(new Error(message),{status});

function element(id) {
  const listeners = new Map(), classes = new Set();
  return {id, value:'', textContent:'', disabled:false, style:{}, dataset:{},
    focus:noop, remove:noop, setAttribute:noop, removeAttribute:noop,
    querySelectorAll:() => [], querySelector:() => null,
    classList:{add:x=>classes.add(x), remove:x=>classes.delete(x), contains:x=>classes.has(x), toggle:noop},
    addEventListener(type, callback) { listeners.set(type,[...(listeners.get(type)||[]),callback]); },
    fire(type) { return Promise.all((listeners.get(type)||[]).map(fn=>fn({target:this,preventDefault:noop}))); },
  };
}
function fixture(options = {}) {
  const nodes = new Map(), get = id => { if(!nodes.has(id)) nodes.set(id,element(id)); return nodes.get(id); };
  const store = options.store || new Map();
  const localStorage = {getItem:k=>store.get(k)??null, setItem:(k,v)=>store.set(k,String(v)), removeItem:k=>store.delete(k),
    key:i=>[...store.keys()][i]??null, get length(){return store.size;}};
  const events = {login:0, signup:0, reads:[], writes:[], sdk:0, verify:0, pending:0, peak:0};
  const auth = {
    async signInWithPassword() {
      events.login++; events.pending++; events.peak=Math.max(events.peak,events.pending);
      try {
        if(options.loginGate) await options.loginGate;
        const error = options.loginErrors?.shift();
        if(error) return {data:{},error};
        const user=options.loginUser||USER;
        return {data:{user,session:{user}},error:null};
      } finally { events.pending--; }
    },
    async signUp() { events.signup++; return {data:{},error:options.signupError||null}; },
    async getUser() { events.verify++; if(options.verifyGate) await options.verifyGate; return {data:{user:options.sessionUser||null},error:options.verifyError||null}; },
    async getSession() {return {data:{session:options.sessionUser?{user:options.sessionUser}:null},error:null};},
    async signOut() {return {error:null};},
  };
  const sdk = {createClient:()=>({auth, from:table=>({
    select:()=>({eq:(_key,id)=>({maybeSingle:async()=>{
      events.reads.push(id);
      const error=options.readError, remote=options.remote;
      if(options.readGate) await options.readGate;
      return {data:remote?{data:remote}:null,error};
    }})}),
    upsert:async payload=>{events.writes.push(structuredClone(payload));return {error:null};},
    insert:async()=>({error:null}),
  })})};
  const timers = new Map();
  let now = Date.now();
  class FixtureDate extends Date { static now() { return options.manualTime ? now : Date.now(); } }
  function schedule(fn,ms,...args) {
    if(options.manualTime && ms>=5000) {
      const handle={};timers.set(handle,{ms,run:()=>fn(...args)});return handle;
    }
    const timer=setTimeout(fn,ms>2000?250:Math.min(ms,10),...args);timer.unref();return timer;
  }
  const doc = Object.assign(element('document'),{visibilityState:'visible',getElementById:get,querySelector:get,
    createElement:tag=>element(tag),body:{appendChild:noop},head:{appendChild(script){
      events.sdk++;
      if(options.hangSDK===events.sdk) return;
      queueMicrotask(()=>{if((options.failSDK||0)>=events.sdk) script.onerror(); else {ctx.supabase=sdk;script.onload();}});
    }}});
  const ctx=vm.createContext({console,structuredClone,URL,AbortController,Date:FixtureDate,Promise,queueMicrotask,localStorage,document:doc,
    navigator:{onLine:options.online!==false},location:{href:'https://fixture.invalid/',protocol:'https:'},
    setTimeout:schedule, clearTimeout:h=>{if(!timers.delete(h)) clearTimeout(h);},
    setInterval:()=>1,clearInterval:noop, addEventListener:noop, removeEventListener:noop});
  ctx.window=ctx;
  if(!options.loadSDK) ctx.supabase=sdk;
  const run = code=>vm.runInContext(code,ctx);
  const mounted=html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi);
  for(const [,attrs,inline] of mounted) {
    const src=/\bsrc=["']([^"']+)["']/.exec(attrs)?.[1];
    if(src) {
      if(/^https?:|^\/\/|(?:^|\/)vendor\//.test(src)) continue;
      const file=src.split('?')[0];
      const local=path.join(site,file), fallback=localModules&&path.join(localModules,file);
      const code=fs.readFileSync(fs.existsSync(local)?local:fallback||local,'utf8');
      vm.runInContext(code,ctx,{filename:file});
    } else if(inline.trim()) {
      const at=inline.indexOf('    prepareGuestBootState();');
      if(at<0) { run(inline); continue; }
      const excluded=['renderExpensePlatforms','renderHostSelect','renderCategorySelects','renderSummary','renderRecent','renderAttention','renderInventory','renderInventoryInputs','renderExpenses','renderHistory','renderHosts','renderChatHistory','renderWardrobe','loadInventoryImages','updateDecisionStep'];
      const prepare=excluded.map(name=>name+' = () => {};').join('\n');
      ctx.seedFixture=()=>{
        const sdkKey='sb-'+new URL(run('SUPABASE_PROJECT_URL')).hostname.split('.')[0]+'-auth-token';
        if(options.sessionUser) store.set(sdkKey,JSON.stringify({user:options.sessionUser}));
        if(options.data) {
          for(const [id,value] of Object.entries(options.data)) {
            const key=id==='guest'?run('STORE_KEY'):run('accountStoreKey('+JSON.stringify({id})+')');
            store.set(key,JSON.stringify({...run('structuredClone(defaultState)'),customExpensePlatforms:[value]}));
          }
          run('state = loadState(currentStoreKey)');
        }
      };
      vm.runInContext(inline.slice(0,at)+prepare+'\nseedFixture();\n'+inline.slice(at),ctx,{filename:'index.inline.js'});
    }
  }
  const submit = ()=>{
    get('authEmail').value=USER.email; get('authPassword').value=randomUUID();
    return get('authForm').fire('submit');
  };
  return {run,get,events,options,store,submit,tick,
    pendingDelays:()=>[...timers.values()].map(timer=>timer.ms),
    advanceTimer:async()=>{const [key,timer]=timers.entries().next().value;timers.delete(key);now+=timer.ms;timer.run();await tick();},
    markers:()=>Array.from(run('state.customExpensePlatforms')),
    user:()=>run('authUser?.id'), status:()=>get('syncStatus').textContent, authMessage:()=>get('authMessage').textContent};
}
module.exports={fixture,makeError,USER,OTHER,tick};
