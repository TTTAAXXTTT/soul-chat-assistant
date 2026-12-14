const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { MobileSession, modelConfig } = require('../core/mobile-session.cjs');
const { clean, fail } = require('../core/privacy.cjs');
const { androidRuntime } = require('./android-runtime.cjs');
const { SoulMonitor, parseSoulNicknames } = require('./soul-monitor.cjs');
const { canRecoverSoul, restartSoul } = require('./soul-recovery.cjs');
const { SoulHistory } = require('./soul-history.cjs');
const { SoulMatch } = require('./soul-match.cjs');

const fixturePackage = 'work.liaoran.fixture';
const fixtureContact = '安卓回环测试';
const resource = name => ({resourceId:fixturePackage + ':id/' + name});

function fixtureProfile(port, token) {
  return {
    package:fixturePackage, activity:'.MainActivity', loopback:{port,session:token},
    threadIdentity:token,
    selectors:{
      contactTitle:resource('chat_title'), threadIdentity:resource('thread_identity'),
      inbound:resource('inbound_body'), inboundId:resource('inbound_id'),
      outgoing:resource('last_outgoing_body'), outgoingId:resource('last_outgoing_id'),
      outgoingCount:resource('sent_count'), lastRole:resource('last_role'),
      draft:resource('draft'), send:resource('send')
    }
  };
}

class MobileConsole {
  constructor(store,dialogue,runtime = androidRuntime(),{allowLoopback = true} = {}) {
    this.store = store;
    this.runtime = runtime;
    this.allowLoopback = allowLoopback;
    this.session = new MobileSession(store,dialogue,input => input.profile?.mode === 'soul'
      ? this.soul.bridge(input) : this.runtime.bridge(input));
    this.fixture = null;
    this.soul = null;
    this.history = new SoulHistory(runtime,store,dialogue.createRouter);
    this.match = null;
    this.starting = false;
    this.cancelled = false;
    this.restarting = null;
  }
  list() { return this.runtime.list(); }
  historyAction(method,input) {
    if (this.starting || this.restarting || this.session.status().active) fail('请先停止安卓自动监控再处理原会话。');
    return this.history.operate(() => this.performUi(this.history,method,input,'messages',['directory']));
  }
  async performUi(action,method,input,tab,repeatable) {
    try { return await action[method](input); }
    catch (error) {
      const device = input.device || action.device;
      if (device && (method === 'directory' || method === 'open') && error.code === 'ui_obstructed') {
        const result = await this.runtime.bridge({op:'soul',action:'clearOverlay',device}).catch(() => null);
        if (result?.cleared) return action[method](input);
      }
      if (!device || !canRecoverSoul(error)) throw error;
      try { await restartSoul(this.runtime,device,tab); }
      catch { fail(error.message + '。Soul重启失败，请检查手机连接和前台。'); }
      action.reset();
      if (!error.uncertain && repeatable.includes(method)) return action[method](input);
      fail(error.message + '。已重新打开 Soul。');
    }
  }
  status() {
    const info = this.starting ? {phase:'starting',active:true,step:this.starting,sent:0,held:0,historyBusy:this.history.busy} :
      {...this.session.status(),hasFixture:Boolean(this.fixture),
        historyBusy:this.history.busy,
        resumeDevice:this.soul && !this.match?.only && (this.soul.discovery || this.soul.targets.some(target => !target.closed))
          ? this.soul.device : null};
    if (info.active && info.step === '正在监控Soul新消息') {
      info.step = this.soul?.waitingNotice?.() || info.step;
    }
    const status = {...info,labEnabled:this.allowLoopback,soulVersion:this.soul?.version,matchNotice:this.match?.notice};
    return this.restarting ? {...status,active:true,phase:'restarting',step:'正在重启手机上的 Soul',error:undefined} : status;
  }
  runMonitor(monitor,match,{maxSends,minutes,continued,initialError}) {
    return this.session.start({targets:monitor.targets,watch:() => monitor.watch(),maxSends,minutes,dynamic:true,continued,
      matchOnly:match?.only,initialError,
      hasBacklog:() => monitor.hasBacklog(),
      recover:(error,context) => monitor.restore(error,context),
      retryable:() => true,
      onIdle:match?.planet ? context => match.process(context) : undefined,
      onEncounter:match?.encounter ? context => match.processEncounter(context) : undefined});
  }
  async start(input) {
    const device = clean(input.device,120,true);
    if (this.starting || this.restarting || this.session.status().active) fail('已有安卓会话正在运行。');
    if (this.history.busy) fail('请等当前Soul操作结束，再启动监控。');
    const resuming = input.mode === 'soul-resume';
    const discovery = input.mode === 'soul-all' || input.mode === 'soul-names';
    const matchOnly = input.mode === 'soul-match';
    const soulMode = resuming || discovery || matchOnly;
    if (!soulMode && !this.allowLoopback) fail('请选择Soul自动监控。');
    const maxSends = Number(input.maxSends);
    const limit = soulMode ? 100 : 10;
    if (!Number.isSafeInteger(maxSends) || maxSends < 1 || maxSends > limit) {
      fail(matchOnly ? '匹配次数上限须为 1 到 100 次。' : `发送上限须为 1 到 ${limit} 条。`);
    }
    const minutes = Number(input.minutes);
    let names;
    if (soulMode) {
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 240) fail('监控时长须为 1 到 240 分钟。');
      if (input.mode === 'soul-names') names = parseSoulNicknames(input.contacts);
    }
    if (!matchOnly) modelConfig(this.store);
    this.starting = matchOnly ? '正在打开 Soul 匹配' : resuming ? '正在继续Soul监控' :
      soulMode ? '正在打开Soul消息页' : '准备回环应用和本地连接';
    this.cancelled = false;
    let prepared;
    this.preparation = new Promise(resolve => { prepared = resolve; });
    try {
      await this.clearFixture();
      if (!(await this.runtime.list()).some(row => row.id === device && row.status === 'device')) {
        fail('此 Android 设备未连接或未授权。');
      }
      if (soulMode) {
        const monitor = resuming ? this.soul : new SoulMonitor(this.runtime,this.store,device);
        if (!monitor || (resuming && this.match?.only)) fail('没有可继续的Soul监控，请重新登记测试会话。');
        if (this.cancelled) fail('已取消启动。');
        const match = resuming ? this.match : matchOnly ? new SoulMatch(monitor,this.store,{only:true,greeting:input.greeting}) :
          input.match === true || input.encounter === true ?
          new SoulMatch(monitor,this.store,{greeting:input.greeting,limit:input.greetLimit,
            planet:input.match === true,encounter:input.encounter === true}) : null;
        monitor.acceptsEncounter = match ? () => match.acceptsEncounter() : undefined;
        match?.reset();
        let initialError;
        if (resuming) monitor.resume(device);
        else {
          try { await monitor.startDiscovery(names || null,matchOnly ? 'planet' : 'messages'); }
          catch (error) { initialError = error; }
        }
        if (this.cancelled) fail('已取消启动。');
        this.soul = monitor;
        this.match = match;
        return this.runMonitor(monitor,match,{maxSends,minutes,initialError});
      }
      this.soul = null;
      this.match = null;
      const directory = path.join(__dirname,'../mobile/fixture');
      const {startFixture} = require(path.join(directory,'server.cjs'));
      const server = await startFixture();
      this.fixture = {server,device,forwarded:false};
      const token = new URL(server.url).pathname.split('/').find(part => /^[0-9a-f]{32}$/.test(part));
      if (!token || !Number.isSafeInteger(server.port)) fail('回环测试会话建立失败。');
      await this.runtime.install(device,path.join(directory,'LiaoranAndroidFixture.apk'));
      if (this.cancelled) fail('已取消启动。');
      await this.runtime.reverse(device,server.port);
      this.fixture.forwarded = true;
      if (this.cancelled) fail('已取消启动。');
      const contactId = this.store.newMobileContact(randomUUID());
      const scope = createHash('sha256').update(fixturePackage+'\0'+device+'\0'+token).digest('hex');
      return this.session.start({device,profile:fixtureProfile(server.port,token),contactId,scope,
        expectedContact:fixtureContact,maxSends});
    } catch (error) {
      await this.clearFixture();
      throw error;
    } finally {
      this.starting = false;
      prepared();
      this.preparation = null;
    }
  }
  restartApp(input) {
    const device = clean(input.device,120,true);
    if (this.starting || this.restarting || this.history.busy) fail('请等当前安卓操作结束，再重启 Soul。');
    const run = this.session.current?.active ? this.session.current : null;
    const monitor = this.soul?.device === device ? this.soul : null;
    if (run && !monitor) fail('请在当前监控的手机上重启 Soul。');
    this.restartCancelled = false;
    const operation = Promise.resolve().then(async () => {
      if (!(await this.runtime.list()).some(row => row.id === device && row.status === 'device')) {
        fail('此 Android 设备未连接或未授权。');
      }
      if (run?.active) this.session.stop();
      if (run) await run.done;
      let version;
      let initialError;
      try {
        ({version} = await restartSoul(this.runtime,device,run ? monitor.tab : 'messages',
          {encounters:Boolean(run && monitor.acceptsEncounter?.())}));
      } catch (error) {
        if (!run) throw error;
        initialError = error;
      }
      if (monitor) {
        monitor.version = version || monitor.version;
        monitor.current = null;
        monitor.discovery.scanUnread = true;
        monitor.discovery.rechecks.clear();
        monitor.discovery.stalls.clear();
        monitor.restartAttempts = 0;
      }
      const resumed = Boolean(run && !this.restartCancelled && run.until > Date.now() &&
        (run.matchOnly ? run.matched : run.sent) < run.maxSends);
      if (resumed) this.runMonitor(monitor,this.match,{maxSends:run.maxSends,continued:run,initialError});
      return {version:version || monitor?.version,resumed};
    });
    this.restarting = operation;
    return operation.finally(() => { this.restarting = null; });
  }
  stop() {
    if (this.starting) this.cancelled = true;
    if (this.restarting) this.restartCancelled = true;
    return this.session.stop();
  }
  inject({body,id}) {
    if (!this.fixture || !this.session.status().active) fail('请先启动安卓回环会话。');
    const message = clean(body,1000,true);
    return this.fixture.server.inject(message,id == null ? undefined : clean(id,80,true));
  }
  inspectFixture() {
    if (!this.fixture) fail('当前没有安卓回环会话。');
    return this.fixture.server.state();
  }
  assertIdleContact(id) {
    if (!id && (this.starting || this.restarting)) fail('请先停止安卓会话。');
    if (!id && this.history.busy) fail('请等待当前Soul原会话操作结束。');
    this.session.assertIdleContact(id);
  }
  async resetLocalState() {
    this.session.current = null;
    this.soul = null;
    this.history.reset();
    this.match = null;
    await this.clearFixture();
  }
  async clearFixture() {
    const fixture = this.fixture;
    this.fixture = null;
    if (!fixture) return;
    try { if (fixture.forwarded) await this.runtime.reverse(fixture.device,fixture.server.port,true); }
    finally { await fixture.server.close(); }
  }
  async close() {
    this.stop();
    await this.preparation;
    await this.restarting?.catch(() => {});
    await this.session.close();
    await this.history.close();
    try { await this.clearFixture(); }
    finally { this.runtime.close?.(); }
  }
}

module.exports = {MobileConsole,fixtureProfile,fixtureContact};
