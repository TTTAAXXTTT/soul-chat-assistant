const assert = require('node:assert/strict');
const {test} = require('node:test');
const {Store} = require('../src/core/store.cjs');
const {MobileSession} = require('../src/core/mobile-session.cjs');
const {SoulMonitor} = require('../src/main/soul-monitor.cjs');
const {SoulMatch} = require('../src/main/soul-match.cjs');
const {UserError} = require('../src/core/privacy.cjs');

const greeting = '嗨，很高兴遇到你。';
const reply = '你上次说在木桥旁拍到了白鹭，后来还遇到它们吗？';
const matched = {title:'新朋友',matched:true,draft:'',history:[],latest:{role:'unknown'}};
const context = {stopped:() => false, pause:async () => {},step:() => {}};
const receipt = {title:matched.title, latest:{role:'self',body:greeting,event:'greeting-1'}};

function storeFor(testContext) {
  const store = new Store();
  testContext.after(() => store.close());
  store.saveConfig({model:'local-model',baseUrl:'http://127.0.0.1:3000/v1'});
  return store;
}

test('matched chat sends one greeting and remembers the verified receipt across runs', async t => {
  const store = storeFor(t);
  let sends = 0;
  const monitor = {device:'usb-test',call:async (action,input) => {
    assert.equal(action,'matchGreet');
    assert.equal(input.draft,greeting);
    sends++;
    return receipt;
  }};
  const create = () => new SoulMatch(monitor,store,{greeting,limit:4});
  assert.deepEqual(await create().greet(matched,context.stopped,context.step),{greeted:true});
  assert.equal(await create().greet(matched,context.stopped,context.step),undefined);
  assert.equal(sends,1);
});

test('the match loop waits for native match markers before greeting a newly opened chat', async t => {
  const store = storeFor(t);
  const calls = [];
  let polls = 0;
  const monitor = {device:'usb-test',waitingNotice:()=>null,call:async action => {
    calls.push(action);
    if (action === 'matchStart') return {state:'waiting'};
    if (action === 'matchStatus') return ++polls === 1 ? {state:'opening'} : {state:'matched',view:matched};
    assert.equal(action,'matchGreet');
    return receipt;
  }};
  const match = new SoulMatch(monitor,store,{greeting,limit:1});
  assert.deepEqual(await match.process({...context,pause:async()=>{}}),{greeted:true});
  assert.deepEqual(calls,['matchStart','matchStatus','matchStatus','matchGreet']);
});

test('an uncertain greeting is never resent, including after a fresh run', async t => {
  const store = storeFor(t);
  let sends = 0;
  const monitor = {device:'usb-test',call:async () => {
    sends++;
    throw Object.assign(new UserError('receipt unavailable'),{uncertain:true});
  }};
  const first = new SoulMatch(monitor,store,{greeting,limit:4});
  await assert.rejects(first.greet(matched,context.stopped,context.step),/receipt unavailable/);
  assert.match(first.notice,/待核对/);
  await new SoulMatch(monitor,store,{greeting,limit:4}).greet(matched,context.stopped,context.step);
  assert.equal(sends,1);
});

test('unread chat is replied to with context before the next matching greeting', async t => {
  const store = storeFor(t);
  const latest = {role:'peer',event:'unread-2',body:'',verified:true};
  const history = [{role:'peer',event:'peer-1',body:'我上次在木桥旁拍到了白鹭。'},latest];
  const unread = {title:'已聊对象',latest,history,incoming:history,pid:1,draft:'旧草稿',anchors:['anchor'],guard:'read-guard'};
  const row = {alias:unread.title,id:'list-row-1',unread:true};
  const commands = [];
  let scans = 0;
  const runtime = {bridge:async ({action,...input}) => {
    commands.push(action);
    switch (action) {
      case 'prepare': return {version:'6.12.0'};
      case 'watchDirectory': return {complete:true,items:[{...row,unread:++scans===1}]};
      case 'openWatched': return unread;
      case 'send':
        assert.equal(input.guard,unread.guard);
        assert.notEqual(input.expectedDraftHash,undefined);
        return {title:unread.title,latest:{role:'self',event:'reply-1',body:reply},anchors:['anchor','out']};
      case 'matchStart': return {state:'waiting'};
      case 'matchStatus': return {state:'matched',view:matched};
      case 'matchGreet': return receipt;
      default: assert.fail(action);
    }
  }};
  const monitor = new SoulMonitor(runtime,store,'usb-test');
  const targets = await monitor.startDiscovery(null);
  const match = new SoulMatch(monitor,store,{greeting,limit:4});
  const dialogue = {execute:async (id,phase,options) => {
    assert.equal(phase,'reply');
    assert.equal(options.unreadableLatest,true);
    assert.deepEqual(options.phoneHistory,[{id:'peer-1',role:'peer',body:history[0].body}]);
    const inputRevision = store.contact(id).revision;
    store.updateRevision(id);
    return {content:{inputRevision},candidates:[{tone:'自然型',body:reply}]};
  }};
  const session = new MobileSession(store,dialogue,req => monitor.bridge(req),{pollMs:1});
  session.start({targets,watch:() => monitor.watch(),dynamic:true,maxSends:2,minutes:1,onIdle:input => match.process(input)});
  await session.current.done;
  assert.deepEqual(commands,['prepare','watchDirectory','openWatched','send','watchDirectory','matchStart','matchStatus','matchGreet']);
  assert.equal(session.status().phase,'completed');
  assert.equal(session.status().greeted,1);
  assert.equal(session.status().sent,2);
});

test('a matched peer who already sent a message is passed to the reply monitor', async t => {
  const store = storeFor(t);
  const latest = {role:'peer',event:'matched-input',body:'你好'};
  const view = {...matched,latest,anchors:['first-message'],history:[latest],pid:1};
  const monitor = new SoulMonitor({bridge:() => assert.fail('no greeting click')},store,'usb-test');
  const match = new SoulMatch(monitor,store,{greeting,limit:4});
  const result = await match.greet(view,context.stopped,context.step);
  assert.equal(result.target.expectedContact,matched.title);
  assert.equal(result.target.prepared.latest.event,latest.event);
});
