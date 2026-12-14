const assert = require('node:assert/strict');
const {test} = require('node:test');
const {setTimeout: sleep} = require('node:timers/promises');
const {createHash} = require('node:crypto');
const {Store} = require('../src/core/store.cjs');
const {MobileConsole} = require('../src/main/mobile-console.cjs');
const {SoulMatch} = require('../src/main/soul-match.cjs');
const {UserError} = require('../src/core/privacy.cjs');

const device = 'soul-test-phone';
const issue = (code, uncertain = false) => Object.assign(new UserError(code),{code,uncertain});
const fingerprint = text => createHash('sha256').update(text,'utf8').digest('hex');

function setup(t) {
  const store = new Store();
  store.saveConfig({provider:'local',model:'scenario',baseUrl:'http://127.0.0.1:1/v1'});
  const sent = [], calls = [], modeled = [], rows = [], errors = {};
  let active;
  let pid = 100;
  const convo = (alias,{unread = true,draft = ''} = {}) => {
    const row = {alias,unread,draft,version:1,body:alias+'刚发来了一条来信'};
    rows.push(row);
    return row;
  };
  function view(row) {
    const kind = row.sent ? 'text' : row.kind || 'text';
    const item = {event:row.alias+'-'+row.version,role:row.sent?'self':'peer',kind,
      body:kind==='voice' ? row.transcript || '' : row.body,verified:true};
    const earlier = {event:row.alias+'-prior',role:'self',body:'上一轮仍在聊'+row.alias+'的照片'};
    return {title:row.alias,pid,draft:row.draft,anchors:[row.alias+'-key'],guard:row.alias+'-guard-'+row.version,
      latest:item,incoming:item.role==='peer'?[item]:[],history:[earlier,item]};
  }
  const rowId = row => row.alias+'-row-'+row.version;
  const runtime = {list:async()=>[{id:device,status:'device'}],bridge:async req => {
    assert.equal(req.device,device);
    calls.push(req.action);
    if (req.action==='prepare' || req.action==='preflight') return {version:'6.12.0'};
    if (req.action==='clearOverlay') return {cleared:errors.clear?.() === true};
    if (req.action==='restart') {
      errors.restart?.();
      pid++;
      active = undefined;
      return {version:'6.12.0'};
    }
    if (req.action==='watchDirectory') {
      errors.directory?.();
      active = undefined;
      return {complete:true,items:rows.map(row=>({alias:row.alias,id:rowId(row),unread:row.unread,
        preview:row.preview ?? row.body,draftPreview:row.draftPreview,ambiguous:row.ambiguous}))};
    }
    if (req.action==='encounterAccept') {
      assert.equal(req.encounters,true);
      return errors.encounter();
    }
    if (req.action==='encounterGreet') {
      sent.push({alias:req.title,body:req.draft});
      return {title:req.title,latest:{role:'self',body:req.draft}};
    }
    if (req.action==='openWatched') {
      const row=rows.find(row=>row.alias===req.alias);
      assert.equal(req.fingerprint,rowId(row));
      errors.open?.(row);
      active=row;
      row.unread=false;
      return view(row);
    }
    if (req.action==='transcribeVoice') {
      assert.equal(req.title,active.alias);
      assert.equal(req.guard,view(active).guard);
      assert.equal(req.event,view(active).latest.event);
      errors.transcribe?.(active);
      active.transcript=active.body;
      return view(active);
    }
    if (req.action==='send') {
      assert.ok(active);
      assert.equal(req.title,active.alias);
      assert.equal(req.guard,view(active).guard);
      errors.before?.(active);
      assert.equal(req.expectedDraftHash,fingerprint(active.draft));
      sent.push({alias:active.alias,body:req.draft});
      active.draft='';
      active.body=req.draft;
      active.sent=true;
      active.version++;
      errors.after?.(active);
      return view(active);
    }
    assert.fail(req.action);
  }};
  const dialogue={execute:async(id,stage,options)=>{
    const contact=store.contact(id);
    assert.equal(stage,'reply');
    assert.equal(options.requireReply,true);
    assert.equal(options.phoneHistory[0].body,'上一轮仍在聊'+contact.name+'的照片');
    assert.equal(options.phoneHistory.at(-1).body,rows.find(row=>row.alias===contact.name).body);
    modeled.push(contact.name);
    errors.model?.(contact);
    store.updateRevision(id);
    if (errors.modelWait) return {content:{inputRevision:contact.revision,plan:{move:'wait',canWait:true}},candidates:[]};
    return {content:{inputRevision:contact.revision},candidates:[{tone:'自然型',body:'想看看你刚提到的那张照片'}]};
  }};
  const mobile = new MobileConsole(store,dialogue,runtime,{allowLoopback:false});
  mobile.session.pollMs=2;
  const start=extra=>mobile.start({mode:'soul-all',maxSends:3,minutes:1,device,...extra});
  t.after(async()=>{await mobile.close();store.close();});
  return {store,mobile,rows,convo,start,errors,sent,calls,modeled};
}

async function until(condition, timeout = 6000) {
  const end = Date.now()+timeout;
  while (!condition() && Date.now()<end) await sleep(5);
  assert.ok(condition(),'scenario did not reach the expected state');
}

test('the whole startup unread queue retains priority even if a badge disappears and a new chat arrives',async t=>{
  const s=setup(t);
  const a=s.convo('甲'),b=s.convo('乙');
  s.errors.after=row=>{
    if (row===a) {b.unread=false;s.convo('丙');}
  };
  await s.start();
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(x=>x.alias),['甲','乙','丙']);
});

test('a new arrival without an unread badge is still seen while monitoring a known list row',async t=>{
  const s=setup(t);
  const a=s.convo('甲',{unread:false});
  a.sent=true;
  await s.start({maxSends:1});
  await until(()=>s.calls.filter(x=>x==='watchDirectory').length>=2);
  a.sent=false;
  a.body='已经拍到了新的照片';
  a.version++;
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(x=>x.alias),['甲']);
});

test('changing only the row timestamp does not open an already read chat',async t=>{
  const s=setup(t);
  const a=s.convo('甲',{unread:false});
  await s.start({maxSends:1});
  await until(()=>s.calls.filter(x=>x==='watchDirectory').length>=2);
  const scans=s.calls.filter(x=>x==='watchDirectory').length;
  a.version++;
  await until(()=>s.calls.filter(x=>x==='watchDirectory').length>=scans+2||s.calls.includes('openWatched'));
  assert.equal(s.calls.includes('openWatched'),false);
});

test('adding and clearing a draft preview does not open a chat without an unread badge',async t=>{
  const s=setup(t);
  const a=s.convo('甲',{unread:false});
  const scans=()=>s.calls.filter(x=>x==='watchDirectory').length;
  await s.start();
  await until(()=>scans()>=2);
  let before=scans();
  a.preview='[草稿]手动编辑的内容';
  a.draftPreview=true;
  a.version++;
  await until(()=>scans()>=before+2||s.calls.includes('openWatched'));
  before=scans();
  a.preview=undefined;
  a.draftPreview=false;
  a.version++;
  await until(()=>scans()>=before+2||s.calls.includes('openWatched'));
  assert.equal(s.calls.includes('openWatched'),false);
});

test('start and resume skip legacy read bindings, but remember previews for a later badge-less arrival',async t=>{
  const s=setup(t);
  const a=s.convo('甲',{unread:false});
  const scope=fingerprint(JSON.stringify(['soul-discovery',device,a.alias]));
  s.store.saveWatchBinding(scope,s.store.saveContact({name:a.alias}),['甲-key']);
  await s.start({maxSends:1});
  await until(()=>s.calls.filter(x=>x==='watchDirectory').length>=2||s.calls.includes('openWatched'));
  assert.equal(s.calls.includes('openWatched'),false);
  assert.ok(s.store.watchBinding(scope).preview_key);
  await s.mobile.session.close();
  const scans=s.calls.filter(x=>x==='watchDirectory').length;
  await s.start({maxSends:1,mode:'soul-resume'});
  await until(()=>s.calls.filter(x=>x==='watchDirectory').length>=scans+2||s.calls.includes('openWatched'));
  assert.equal(s.calls.includes('openWatched'),false);
  await s.mobile.session.close();
  a.version++;
  a.body='监控停止时收到的一条不同内容';
  await s.start({maxSends:1});
  await s.mobile.session.current.done;
  assert.equal(s.calls.filter(x=>x==='openWatched').length,1);
  assert.equal(s.sent.length,1);
});

test('the older preview and the outgoing preview do not reopen a just-replied chat',async t=>{
  const s=setup(t);
  const a=s.convo('甲');
  const scans=()=>s.calls.filter(x=>x==='watchDirectory').length;
  const previous=a.body;
  s.errors.after=()=>{a.preview=previous;};
  await s.start({maxSends:2});
  await until(()=>s.sent.length===1);
  let before=scans();
  await until(()=>scans()>=before+2);
  a.preview=undefined;
  before=scans();
  await until(()=>scans()>=before+2);
  assert.equal(s.calls.filter(x=>x==='openWatched').length,1);
});

test('a real unread badge still opens a chat when its preview is a draft',async t=>{
  const s=setup(t);
  const a=s.convo('甲',{draft:'已有草稿'});
  a.preview='[草稿]已有草稿';
  a.draftPreview=true;
  await s.start({maxSends:1});
  await s.mobile.session.current.done;
  assert.equal(s.sent.length,1);
  assert.equal(s.calls.filter(x=>x==='openWatched').length,1);
});

test('a confirmed incoming acknowledgment still sends when the reply planner supplies no draft',async t=>{
  const s=setup(t);
  s.convo('甲').body='嗯';
  s.errors.modelWait=true;
  await s.start({maxSends:1});
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent,[{alias:'甲',body:'好呀。'}]);
});

test('an untranscribed voice is retried after resuming and other unread messages are sent first',async t=>{
  const s=setup(t);
  const voice=s.convo('甲');
  voice.kind='voice';
  voice.body='公园的照片是用胶片相机拍的';
  voice.preview='[语音]';
  s.convo('乙');
  const scope=fingerprint(JSON.stringify(['soul-discovery',device,voice.alias]));
  s.errors.transcribe=()=>{throw issue('voice_pending');};
  await s.start({maxSends:2});
  await until(()=>s.sent.length===1);
  assert.deepEqual(s.modeled,['乙']);
  assert.equal(s.store.watchBinding(scope).voice_event,'甲-1');
  assert.equal(voice.unread,false);
  await s.mobile.session.close();
  s.errors.transcribe=undefined;
  await s.start({maxSends:1,mode:'soul-resume'});
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(row=>row.alias),['乙','甲']);
  assert.deepEqual(s.modeled,['乙','甲']);
  assert.equal(s.store.watchBinding(scope).voice_event,null);
  assert.equal(s.calls.filter(action=>action==='transcribeVoice').length,2);
});

test('a covered conversation is retried later without restarting or blocking a different unread thread',async t=>{
  const s=setup(t);
  s.convo('甲');s.convo('乙');
  s.errors.open=row=>{
    if (row.alias==='甲') {row.unread=false;throw issue('ui_obstructed');}
  };
  await s.start({maxSends:2});
  await until(()=>s.sent.length===1);
  assert.deepEqual(s.sent.map(x=>x.alias),['乙']);
  s.errors.open=undefined;
  s.mobile.soul.discovery.rechecks.get('甲').retryAt=0;
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(x=>x.alias),['乙','甲']);
  assert.equal(s.calls.includes('restart'),false);
});

test('a dismissible overlay is closed in place before retrying the same unread chat',async t=>{
  const s=setup(t);
  s.convo('甲');
  let covered=true;
  s.errors.open=()=>{if (covered) throw issue('ui_obstructed');};
  s.errors.clear=()=>{covered=false;return true;};
  await s.start({maxSends:1});
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(x=>x.alias),['甲']);
  assert.equal(s.calls.filter(x=>x==='clearOverlay').length,1);
  assert.equal(s.calls.includes('restart'),false);
});

test('the same unhandled obstruction escalates to a restart and continues the original unread',async t=>{
  const s=setup(t);
  s.convo('甲');
  s.errors.open=row=>{row.unread=false;throw issue('ui_obstructed');};
  s.errors.restart=()=>{s.errors.open=undefined;};
  await s.start({maxSends:1});
  await until(()=>s.mobile.soul.discovery.rechecks.has('甲'));
  s.mobile.soul.discovery.rechecks.get('甲').retryAt=0;
  await s.mobile.session.current.done;
  assert.equal(s.calls.filter(x=>x==='restart').length,1);
  assert.deepEqual(s.sent.map(x=>x.alias),['甲']);
});

test('an encounter takes priority and greets even when planet matching is disabled',async t=>{
  const s=setup(t);
  s.convo('列表未读');
  let alert=true;
  s.errors.directory=()=>{if (alert) throw issue('encounter_pending');};
  s.errors.encounter=()=>{
    alert=false;
    return {state:'accepted',view:{title:'奇遇对象',guard:'guard',encounter:true,history:[],draft:'',latest:{role:'unknown'}}};
  };
  await s.start({match:false,encounter:true,greeting:'你好，很高兴遇见你。',greetLimit:1,maxSends:2});
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(x=>x.alias),['奇遇对象','列表未读']);
  assert.equal(s.mobile.status().greeted,1);
  assert.equal(s.calls.includes('matchStart'),false);
});

test('an encounter during a reply leaves that reply pending and resumes it after greeting',async t=>{
  const s=setup(t);
  s.convo('原会话');
  let alert=false;
  s.errors.before=()=>{
    s.errors.before=undefined;
    alert=true;
    throw issue('encounter_pending');
  };
  s.errors.directory=()=>{if(alert) throw issue('encounter_pending');};
  s.errors.encounter=()=>{
    alert=false;
    return {state:'accepted',view:{title:'奇遇对象',guard:'guard',encounter:true,
      history:[{role:'self',body:'以前聊过'}],draft:'',latest:{role:'self'}}};
  };
  await s.start({match:false,encounter:true,greeting:'你好，很高兴又遇见你。',greetLimit:1,maxSends:2});
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(x=>x.alias),['奇遇对象','原会话']);
  assert.equal(s.store.one('SELECT state FROM mobile_events').state,'sent');
  assert.equal(s.calls.includes('restart'),false);
});

test('restarting the phone app manually resumes within the existing time and send limits',async t=>{
  const s=setup(t);
  s.convo('甲');
  await s.start({maxSends:2});
  await until(()=>s.sent.length===1);
  const original=s.mobile.session.current;
  const result=await s.mobile.restartApp({device});
  assert.equal(result.resumed,true);
  assert.notEqual(s.mobile.session.current,original);
  assert.equal(s.mobile.session.current.until,original.until);
  assert.equal(s.mobile.session.status().sent,1);
  s.convo('乙');
  await s.mobile.session.current.done;
  assert.equal(s.mobile.status().sent,2);
  assert.deepEqual(s.sent.map(x=>x.alias),['甲','乙']);
  assert.equal(s.calls.filter(x=>x==='restart').length,1);
});

test('identical names and already flagged ambiguous rows never reach the model',async t=>{
  const s=setup(t);
  s.convo('重名');
  s.convo('重名').version++;
  s.convo('存疑').ambiguous=true;
  s.convo('乙');
  await s.start({maxSends:1});
  await s.mobile.session.current.done;
  assert.deepEqual(s.modeled,['乙']);
});

test('a dropped USB connection before clicking keeps the send pending and resumes once',async t=>{
  const s=setup(t);
  s.convo('甲',{draft:'原来的手动草稿'});
  s.errors.before=()=>{
    s.errors.before=undefined;
    throw issue('device_not_authorized');
  };
  await s.start({maxSends:1});
  await until(()=>s.mobile.status().step.includes('重新连接'));
  assert.equal(s.sent.length,0);
  await s.mobile.session.current.done;
  assert.equal(s.sent.length,1);
  assert.equal(s.calls.filter(x=>x==='restart').length,1);
});

test('a genuine bridge failure relaunches Soul, reloads the chat, and sends once',async t=>{
  const s=setup(t);
  s.convo('甲');
  s.errors.before=()=>{
    s.errors.before=undefined;
    throw issue('android_unavailable');
  };
  await s.start({maxSends:1});
  await s.mobile.session.current.done;
  assert.equal(s.calls.filter(x=>x==='restart').length,1);
  assert.deepEqual(s.sent.map(x=>x.alias),['甲']);
});

test('an already attempted send with a lost receipt is isolated from the next unread conversation',async t=>{
  const s=setup(t);
  s.convo('甲');s.convo('乙');
  s.errors.after=row=>{
    if (row.alias==='甲') throw issue('send_uncertain',true);
  };
  await s.start({maxSends:1});
  await s.mobile.session.current.done;
  assert.deepEqual(s.sent.map(x=>x.alias),['甲','乙']);
  assert.deepEqual(s.store.all('SELECT state FROM mobile_events ORDER BY rowid').map(row=>row.state),['uncertain','sent']);
});

test('a failed model call keeps the incoming event pending and retries in the same run',async t=>{
  const s=setup(t);
  s.convo('甲');
  s.errors.model=()=>{throw new UserError('模型授权失败');};
  s.errors.restart=()=>{
    assert.equal(s.sent.length,0);
    assert.equal(s.store.one('SELECT state FROM mobile_events').state,'pending');
    s.errors.model=undefined;
  };
  await s.start({maxSends:1,mode:'soul-names',contacts:'甲'});
  const run=s.mobile.session.current;
  await s.mobile.session.current.done;
  assert.equal(s.mobile.session.current,run);
  assert.equal(s.mobile.status().phase,'completed');
  assert.equal(s.calls.filter(action=>action==='restart').length,1);
  assert.equal(s.sent.length,1);
});

test('standalone matching greets after recovering from repeated failures without a model or inbox scan',async t=>{
  const store=new Store();
  const actions=[];
  const greeting='很高兴匹配到你。';
  const latest={role:'peer',event:'peer-first',body:'你好'};
  const matched={title:'刚匹配的对象',guard:'match-guard',matched:true,latest,history:[latest]};
  let starts=0,restarts=0;
  const runtime={list:async()=>[{id:device,status:'device'}],bridge:async req=>{
    actions.push(req.action);
    if (req.action==='prepare') {
      assert.equal(req.tab,'planet');
      return {version:'6.12.0'};
    }
    if (req.action==='matchStart') {
      assert.equal(req.ignoreUnread,true);
      if (++starts===1) throw new Error('unknown runtime error');
      return {state:'waiting'};
    }
    if (req.action==='restart') {
      assert.equal(req.tab,'planet');
      if (++restarts<=2) throw issue('something_new');
      return {version:'6.12.0'};
    }
    if (req.action==='matchStatus') {
      assert.equal(req.ignoreUnread,true);
      return {state:'matched',view:matched};
    }
    if (req.action==='matchGreet') {
      assert.equal(req.standalone,true);
      assert.equal(req.guard,matched.guard);
      assert.equal(req.draft,greeting);
      return {title:req.title,latest:{role:'self',body:greeting}};
    }
    assert.fail(req.action);
  }};
  const mobile=new MobileConsole(store,{execute:()=>assert.fail('no reply model')},runtime,{allowLoopback:false});
  t.after(async()=>{await mobile.close();store.close();});
  await mobile.start({mode:'soul-match',device,maxSends:1,minutes:1,greeting});
  await mobile.session.current.done;
  const {matched:count,greeted,phase,contacts}=mobile.status();
  assert.deepEqual({count,greeted,phase,contacts},{count:1,greeted:1,phase:'completed',contacts:[]});
  assert.equal(restarts,3);
  assert.deepEqual(actions,['prepare','matchStart','restart','restart','restart','matchStart','matchStatus','matchGreet']);
});

test('stopping between matching and the result prevents an outgoing greeting',async t=>{
  const s=setup(t);
  let stopped=false;
  const match=new SoulMatch({device,waitingNotice:()=>null,call:async action=>{
    if (action==='matchStart') return {unreadBefore:'initial-indicator'};
    if (action==='matchStatus') {stopped=true;return {state:'matched',view:{}};}
    assert.fail(action);
  }},s.store,{greeting:'很高兴遇见你',limit:1});
  assert.equal(await match.process({stopped:()=>stopped,pause:async()=>{},step:()=>{}}),undefined);
});
