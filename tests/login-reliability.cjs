// node tests/login-reliability.cjs ; LOGIN_SITE selects a different site root.
// LOGIN_MODULES selects the unchanged JS modules when testing just a release overlay.
const test = require('node:test');
const assert = require('node:assert/strict');
const {fixture, USER, OTHER, makeError, tick} = require('./login-fixture.cjs');
const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function submit(page) {await page.submit(); await delay(35);}
const gateway = ()=>makeError('fixture TLS gateway',526);
const names = {guest:'guest-only',[OTHER.id]:'other-only',[USER.id]:'mine-only'};
test('sync settings yields to the login drawer and returns on cancel or success',async()=>{
  const page=fixture();
  page.run("openSettingsDrawer('sync')");
  const settings=page.get('settingsDrawer').classList, login=page.get('authDrawer').classList;
  await page.get('openAuthDrawerBtn').fire('click');
  assert.equal(settings.contains('open'),false);assert.equal(login.contains('open'),true);
  await page.get('authDrawerClose').fire('click');
  assert.equal(settings.contains('open'),true);assert.equal(login.contains('open'),false);
  await page.get('openAuthDrawerBtn').fire('click');await submit(page);
  assert.equal(settings.contains('open'),true);assert.equal(login.contains('open'),false);
  assert.equal(page.get('settingsDrawerTitle').textContent,'云端同步');assert.equal(page.user(),USER.id);
});

test('duplicate submits share one in-flight authentication and immediately disable the form',async()=>{
  let release;
  const page=fixture({loginGate:new Promise(resolve=>{release=resolve;})});
  const first=page.submit(), second=page.submit();
  try {
    assert.equal(page.get('signInBtn').disabled,true);
    assert.match(page.authMessage(),/正在/);
    await tick(); assert.equal(page.events.login,1);
  } finally {release();await Promise.all([first,second]);await tick();}
  assert.equal(page.events.peak,1);
  assert.equal(page.user(),USER.id);
});
test('one transient 526 is retried once and lands in the authenticated account',async()=>{
  const page=fixture({loginErrors:[gateway()]});
  await submit(page);
  assert.equal(page.events.login,2); assert.equal(page.user(),USER.id);
});
test('two 526s stop, report the gateway status, then allow manual retry',async()=>{
  const page=fixture({loginErrors:[gateway(),gateway()]});
  await submit(page);
  assert.equal(page.events.login,2); assert.equal(page.user(),undefined);
  assert.match(page.authMessage(),/526/); assert.equal(page.get('signInBtn').disabled,false);
  await submit(page); assert.equal(page.user(),USER.id); assert.equal(page.events.login,3);
});
for (const [name,error,feedback] of [
  ['offline',makeError('Failed to fetch'),/网络|连接/],
  ['invalid credentials',makeError('Invalid login credentials',400),/密码/],
  ['rate limit',makeError('Too many requests',429),/频繁|稍后/],
]) test(name+' permits another attempt without repeating the failed request',async()=>{
  const page=fixture({loginErrors:[error]});
  await submit(page);
  assert.equal(page.events.login,1);assert.equal(page.user(),undefined);
  assert.match(page.authMessage(),feedback);
  await submit(page);assert.equal(page.user(),USER.id);assert.equal(page.events.login,2);
});
test('failed SDK script load is recoverable without a page refresh',async()=>{
  const page=fixture({loadSDK:true,failSDK:1});
  await submit(page); assert.equal(page.user(),undefined); assert.equal(page.events.login,0);
  await submit(page); assert.equal(page.events.sdk,2); assert.equal(page.user(),USER.id);
});
test('an SDK request that never settles times out and can be loaded on the next submit',async()=>{
  const page=fixture({loadSDK:true,hangSDK:1});
  void page.submit(); await delay(290);
  assert.equal(page.user(),undefined); assert.match(page.authMessage(),/超时/);
  assert.equal(page.get('signInBtn').disabled,false);
  await submit(page);assert.equal(page.events.sdk,2);assert.equal(page.user(),USER.id);
});
test('sign-up never retries a gateway response automatically',async()=>{
  const page=fixture({signupError:gateway()});
  page.get('authEmail').value=USER.email;page.get('authPassword').value=require('node:crypto').randomUUID();
  await page.get('signUpBtn').fire('click');await delay(35);
  assert.equal(page.events.signup,1);assert.equal(page.events.login,0);
  assert.equal(page.user(),undefined);
});
test('refresh verifies the saved session, reads only that account and preserves other caches',async()=>{
  const page=fixture({sessionUser:USER,data:names});
  await tick();await tick();
  assert.equal(page.events.verify,1);assert.equal(page.user(),USER.id);assert.deepEqual(page.markers(),['mine-only']);
  assert.deepEqual([...new Set(page.events.reads)],[USER.id]);
  for(const write of page.events.writes) {
    assert.equal(write.user_id,USER.id); assert.deepEqual(Array.from(write.data.customExpensePlatforms),['mine-only']);
  }
  assert.deepEqual(JSON.parse(page.store.get('slow-buy-v1')).customExpensePlatforms,['guest-only']);
  assert.deepEqual(JSON.parse(page.store.get('slow-buy-v1:account:'+OTHER.id)).customExpensePlatforms,['other-only']);
});
test('restoring a new-to-this-device account never claims guest records',async()=>{
  const page=fixture({sessionUser:USER,data:{guest:'guest-only',[OTHER.id]:'other-only'}});
  await tick();await tick();
  assert.equal(page.user(),USER.id); assert.deepEqual(page.markers(),[]); assert.equal(page.events.writes.length,0);
  assert.deepEqual(JSON.parse(page.store.get('slow-buy-v1')).customExpensePlatforms,['guest-only']);
});
test('failed session verification preserves cache and session hint and can be retried',async()=>{
  const options={sessionUser:USER,verifyError:gateway(),data:names};
  const page=fixture(options);await tick();
  assert.equal(page.user(),undefined); assert.equal(page.events.reads.length,0);assert.equal(page.events.writes.length,0);
  assert.match(page.status(),/待确认|重试/); assert.equal(page.get('retryAccountBtn').hidden,false);
  assert.deepEqual(JSON.parse(page.store.get('slow-buy-v1:account:'+USER.id)).customExpensePlatforms,['mine-only']);
  assert.ok([...page.store.keys()].some(key=>/^sb-.+-auth-token$/.test(key)));
  options.verifyError=null;await page.get('retryAccountBtn').fire('click');await tick();assert.equal(page.user(),USER.id);
});
test('saved-session backoff is bounded and never replays a password',async()=>{
  const page=fixture({sessionUser:USER,verifyError:gateway(),manualTime:true});
  await tick();
  for(const ms of [5000,20000,60000,60000]) {
    assert.deepEqual(page.pendingDelays(),[ms]);await page.advanceTimer();
  }
  assert.deepEqual(page.pendingDelays(),[]);assert.equal(page.events.verify,5);
  assert.equal(page.events.login,0);assert.equal(page.events.writes.length,0);
});
test('an existing session recovers on the first scheduled retry after connectivity returns',async()=>{
  const page=fixture({sessionUser:USER,verifyError:gateway(),manualTime:true,data:names});
  await tick();assert.deepEqual(page.pendingDelays(),[5000]);
  page.options.verifyError=null;await page.advanceTimer();
  assert.equal(page.events.verify,2);assert.equal(page.events.login,0);assert.equal(page.user(),USER.id);
  assert.deepEqual(page.markers(),['mine-only']);assert.deepEqual(page.pendingDelays(),[]);
});
test('failed first cloud read preserves login, its actionable status and writes no local-only snapshot',async()=>{
  const page=fixture({readError:makeError('read offline',503),data:names});
  await submit(page);
  assert.equal(page.user(),USER.id);
  assert.doesNotMatch(page.authMessage()+' '+page.status(),/登录失败|登录未完成/);
  assert.match(page.status(),/同步.*(暂|未|失败)|云端.*(暂|未|失败)/);
  const before=page.status(); page.run('renderAll()'); assert.equal(page.status(),before);
  page.run('queueCloudSave()');await delay(40);assert.equal(page.events.writes.length,0);
  page.options.readError=null; await page.get('retryAccountBtn').fire('click');await tick();
  assert.deepEqual([...new Set(page.events.reads)],[USER.id]); assert.ok(page.events.writes.length>0);
  assert.equal(page.user(),USER.id);
});
test('late cloud result from the previous account never enters the next account',async()=>{
  const page=fixture({data:names}); await submit(page);
  assert.equal(page.user(),USER.id);
  let release;
  page.options.remote={...page.run('structuredClone(defaultState)'),customExpensePlatforms:['remote-a-only']};
  page.options.readGate=new Promise(resolve=>{release=resolve;});
  const oldPull=page.run('runAutoSync()');await tick();
  page.options.remote=null;page.options.readGate=null;
  try {
    await page.get('signOutBtn').fire('click');page.options.loginUser=OTHER;
    await submit(page);
    assert.equal(page.user(),OTHER.id);
  } finally {release();await oldPull;}
  assert.deepEqual(page.markers(),['other-only']);
  assert.ok(page.events.writes.filter(w=>w.user_id===OTHER.id).every(
    w=>!w.data.customExpensePlatforms.includes('remote-a-only')));
});
