'use strict';

let mobileDevices = [];
let mobileDevice = '';
let mobileRefreshing = false;
let mobileLabEnabled = false;
let soulContacts = '';
let soulLimit = '20';
let soulMinutes = '60';
let soulScope = 'soul-all';
let matchEnabled = true;
let encounterEnabled = true;
let greetingText = '嗨，很高兴匹配到你。你今天过得怎么样？';
let greetLimit = '5';
let standaloneLimit = '5';
let standaloneMinutes = '60';
let standaloneGreeting = greetingText;

function soulSetup(available) {
  const device = select('soulDevice',available.map(row => [row.id,row.id]),mobileDevice,{id:'soul-device',required:true});
  device.addEventListener('change', () => { mobileDevice = device.value; });
  const scope = select('soulScope',[['soul-names','按昵称监控'],['soul-all','监控前两页会话']],soulScope,{id:'soul-scope'});
  const contacts = textField('soulContacts',soulContacts,{maxlength:4000,id:'soul-contacts',rows:4,
    placeholder:'每行一个Soul 聊天列表中的昵称'});
  const names = formField('Soul 昵称',contacts);
  function syncScope() {
    names.hidden = scope.value === 'soul-all';
    contacts.disabled = names.hidden;
    contacts.required = !names.hidden;
  }
  scope.addEventListener('change',() => {soulScope = scope.value; syncScope();});
  syncScope();
  contacts.addEventListener('input', () => { soulContacts = contacts.value; });
  const count = field('soulLimit',soulLimit,{type:'number',min:1,max:100,required:true,id:'soul-limit'});
  const minutes = field('soulMinutes',soulMinutes,{type:'number',min:1,max:240,required:true,id:'soul-minutes'});
  count.addEventListener('input', () => { soulLimit = count.value; });
  minutes.addEventListener('input', () => { soulMinutes = minutes.value; });
  const match = el('input',{type:'checkbox',id:'soul-match-enable',checked:matchEnabled});
  const encounter = el('input',{type:'checkbox',id:'soul-encounter-enable',checked:encounterEnabled});
  const greeting = field('greeting',greetingText,{id:'soul-greeting',maxlength:120,required:true});
  const greetCount = field('greetLimit',greetLimit,{type:'number',min:1,max:100,id:'soul-greet-limit',required:true});
  const matchFields = el('div',{class:'form-grid'},
    formField('招呼语',greeting),formField('本次招呼上限',greetCount));
  function syncMatch() {
    matchFields.hidden = !match.checked && !encounter.checked;
    greeting.disabled = greetCount.disabled = matchFields.hidden;
  }
  match.addEventListener('change',() => {matchEnabled = match.checked; syncMatch();});
  encounter.addEventListener('change',() => {encounterEnabled = encounter.checked; syncMatch();});
  greeting.addEventListener('input',() => {greetingText = greeting.value;});
  greetCount.addEventListener('input',() => {greetLimit = greetCount.value;});
  syncMatch();
  const start = el('button',{type:'submit',class:'primary',id:'soul-start',disabled:!mobileDevice},'开始自动会话');
  const error = el('p',{role:'alert',class:'error',id:'soul-error'});
  async function begin(mode) {
    error.textContent = '';
    try {
      await call('mobileStart',{mode,device:device.value,maxSends:count.value,minutes:minutes.value,
        contacts:contacts.value,match:match.checked,encounter:encounter.checked,
        greeting:greeting.value,greetLimit:greetCount.value});
      state.overview = await call('overview');
      report('Soul 自动会话已启动');
    } catch (failure) { error.textContent = failure.message; }
    await updateMobileStatus();
  }
  const resume = button('继续上次监控',() => begin('soul-resume'),'',{id:'soul-resume',disabled:true});
  return el('section',{class:'section'},el('h2',{},'回复与匹配'),
    el('p',{class:'muted'},'只查看 Soul 聊天列表前两页。先处理已有未读，再回复新的来信。消息队列空闲时，可以发起文字匹配并打招呼。'),
    el('form',{class:'stack',on:{submit:event => {
      event.preventDefault();
      action(() => begin(scope.value),start);
    }}},formField('已授权 Android 设备',device),formField('监控范围',scope),names,
    el('div',{class:'form-grid'},formField('本次发送总上限',count),formField('监控时长（分钟）',minutes)),
    el('label',{class:'checkline'},match,'空闲时自动匹配并打招呼'),
    el('label',{class:'checkline'},encounter,'自动接收奇遇铃并打招呼'),matchFields,
    el('div',{class:'actions left'},start,resume,button('刷新设备',refreshMobileDevices))),error);
}

function soulMatchSetup() {
  const count = field('standaloneLimit',standaloneLimit,{type:'number',min:1,max:100,required:true,id:'soul-match-only-limit'});
  const minutes = field('standaloneMinutes',standaloneMinutes,{type:'number',min:1,max:240,required:true,id:'soul-match-only-minutes'});
  const greeting = field('standaloneGreeting',standaloneGreeting,{maxlength:120,required:true,id:'soul-match-only-greeting'});
  count.addEventListener('input',() => {standaloneLimit = count.value;});
  minutes.addEventListener('input',() => {standaloneMinutes = minutes.value;});
  greeting.addEventListener('input',() => {standaloneGreeting = greeting.value;});
  const start = el('button',{type:'submit',class:'primary',id:'soul-match-only-start',disabled:!mobileDevice},'开始只匹配');
  const error = el('p',{class:'error',role:'alert'});
  return el('section',{class:'section'},el('h2',{},'只匹配'),
    el('p',{class:'muted'},'独立发起 Soul 文字匹配，成功后自动打招呼。'),
    el('form',{class:'stack',on:{submit:event => {
      event.preventDefault();
      action(async () => {
        error.textContent = '';
        try {
          await call('mobileStart',{mode:'soul-match',device:mobileDevice,maxSends:count.value,
            minutes:minutes.value,greeting:greeting.value});
          report('Soul 只匹配任务已启动');
        } catch (failure) { error.textContent = failure.message; }
        await updateMobileStatus();
      },start);
    }}},el('div',{class:'form-grid'},formField('本次匹配上限',count),formField('匹配时长（分钟）',minutes)),
    formField('匹配招呼语',greeting),el('div',{class:'actions left'},start),error));
}

function mobilePage() {
  const available = mobileDevices.filter(item => item.status === 'device');
  if (!available.some(row => row.id === mobileDevice)) mobileDevice = available[0]?.id || '';
  const device = select('device',available.map(row => [row.id,row.id]),mobileDevice,{id:'android-device',required:true});
  device.addEventListener('change', () => { mobileDevice = device.value; });
  const count = field('maxSends','3',{type:'number',min:1,max:10,required:true,id:'android-limit'});
  const start = el('button',{type:'submit',class:'primary',id:'android-start',disabled:!mobileDevice},'启动全自动测试');
  const error = el('p',{role:'alert',class:'error',id:'android-error'});
  const bootstrap = el('form',{class:'stack',on:{submit:event => {
    event.preventDefault();
    action(async () => {
      error.textContent = '';
      try {
        await call('mobileStart',{device:device.value,maxSends:count.value});
        state.overview = await call('overview');
        report('安卓回环已启动');
      } catch (failure) { error.textContent = failure.message; }
      await updateMobileStatus();
    },start);
  }}}, formField('已授权 Android 设备',device),
  formField('本次回复上限',count),
  el('div',{class:'actions left'},start,button('刷新设备',refreshMobileDevices)));
  const incoming = textField('message','',{required:true,maxlength:1000,id:'android-incoming',rows:3,
    placeholder:'例如 我刚在河边拍到了白鹭，这张照片我很喜欢。'});
  const inject = el('button',{type:'submit',class:'primary',id:'android-inject',disabled:true},'投放测试来信');
  const drop = el('form',{class:'stack',on:{submit:event => {
    event.preventDefault();
    action(async () => {
      try {
        await call('mobileInject',{body:incoming.value});
        incoming.value = '';
        report('已投放虚构来信');
      } catch (failure) { report(failure.message,true); }
      await updateMobileStatus();
    },inject);
  }}},formField('模拟对方来信',incoming),inject);
  const stop = button('停止自动会话',async () => { await call('mobileStop'); await updateMobileStatus(); },'',{id:'android-stop',disabled:true});
  const restart = button('重启 Soul',async () => {
    try {
      const result = await call('mobileRestart',{device:mobileDevice});
      report(result.resumed ? 'Soul 已重启，当前任务继续运行' : 'Soul 已重启');
    } finally { await updateMobileStatus(); }
  },'',{id:'soul-restart',disabled:!mobileDevice});
  const records = button('打开本地会话记录',async () => {
    const status = await call('mobileStatus');
    if (status.contactId) {
      state.overview = await call('overview');
      await openContact(status.contactId);
    }
  },'',{id:'android-open-records',disabled:true});
  return el('div',{class:'dashboard'},
    el('div',{class:'heading'},el('div',{},el('h1',{},'Soul 自动会话'),
      el('p',{class:'muted'},'连接已授权的 Android 手机。自动回复需要先在 AI 设置中配置模型。'))),
    el('div',{class:'dashboard-grid'},
      el('div',{class:'stack'},soulSetup(available),soulMatchSetup(),
        mobileLabEnabled ? el('section',{class:'section'},el('h2',{},'启动回环测试'),bootstrap,
          available.length ? null : empty('未发现已授权的设备。连接 Android 后刷新设备。'),error) : null),
      el('div',{class:'stack'},
        el('section',{class:'section'},el('h2',{},'会话状态'),
          el('p',{id:'android-step',role:'status','aria-live':'polite'},'待启动'),
          el('p',{id:'android-stats',class:'muted'},'已回复 0 · 已招呼 0 · 已等待 0'),
          el('p',{id:'soul-version',class:'muted'}),
          el('p',{id:'soul-match-notice',class:'muted',role:'status'}),
          el('div',{class:'stack',id:'soul-status-contacts'}),
          el('div',{class:'actions left'},stop,restart,mobileLabEnabled ? records : null)),
        mobileLabEnabled ? el('section',{class:'section'},el('h2',{},'测试对端'), drop) : null)),
    soulHistorySection(available));
}

async function refreshMobileDevices() {
  const [devices,status] = await Promise.all([call('mobileList'),call('mobileStatus')]);
  mobileDevices = devices;
  mobileLabEnabled = status.labEnabled === true;
  if (state.page === 'mobile') render('mobile');
  await updateMobileStatus();
}

async function updateMobileStatus() {
  if (state.page !== 'mobile' || mobileRefreshing) return;
  mobileRefreshing = true;
  try {
    const status = await call('mobileStatus');
    const step = document.querySelector('#android-step');
    if (!step || state.page !== 'mobile') return;
    const sentence = status.error || status.step;
    if (step.textContent !== sentence) step.textContent = sentence;
    const greeted = status.greeted || 0;
    document.querySelector('#android-stats').textContent = status.matchOnly ?
      '已匹配 ' + status.matched + ' · 已招呼 ' + greeted :
      '已回复 ' + (status.sent-greeted) + ' · 已招呼 ' + greeted + ' · 已等待 ' + status.held;
    document.querySelector('#soul-version').textContent = status.soulVersion ? '手机 Soul ' + status.soulVersion : '';
    document.querySelector('#soul-match-notice').textContent = status.matchNotice || '';
    updateSoulHistoryStatus(status.active);
    const blocked = status.active || status.historyBusy;
    document.querySelector('#soul-start').disabled = blocked || !mobileDevice;
    document.querySelector('#soul-match-only-start').disabled = blocked || !mobileDevice;
    for (const id of ['soul-match-only-limit','soul-match-only-minutes','soul-match-only-greeting']) {
      document.getElementById(id).disabled = blocked;
    }
    document.querySelector('#soul-resume').disabled = blocked || !mobileDevice || status.resumeDevice !== mobileDevice;
    document.querySelector('#android-stop').disabled = !status.active;
    document.querySelector('#soul-restart').disabled = !mobileDevice || status.historyBusy || status.hasFixture ||
      ['starting','restarting'].includes(status.phase);
    if (mobileLabEnabled) {
      const labStart = document.querySelector('#android-start');
      if (labStart) {
        labStart.disabled = blocked || !mobileDevice;
        document.querySelector('#android-inject').disabled = status.phase !== 'running' || !status.hasFixture;
        document.querySelector('#android-open-records').disabled = !status.contactId;
        document.querySelector('#android-device').disabled = !!status.active;
      }
    }
    document.querySelector('#soul-device').disabled = !!status.active;
    document.querySelector('#soul-scope').disabled = !!status.active;
    document.querySelector('#soul-match-enable').disabled = !!status.active;
    document.querySelector('#soul-encounter-enable').disabled = !!status.active;
    document.querySelector('#soul-greeting').disabled = !!status.active || (!matchEnabled && !encounterEnabled);
    document.querySelector('#soul-greet-limit').disabled = !!status.active || (!matchEnabled && !encounterEnabled);
    const contacts = document.querySelector('#soul-status-contacts');
    const values = status.contacts || [];
    const fingerprint = JSON.stringify(values);
    if (contacts.dataset.status !== fingerprint) {
      contacts.dataset.status = fingerprint;
      contacts.replaceChildren(...values.map(row => button(`${row.name} · ${row.closed ? '已结束' : `新来信 ${row.detected} · 已发送 ${row.sent}`}` +
        (row.received == null ? '' : ` · 收件已核对 ${row.received}`) +
        (row.unreadable ? ` · ${row.unreadable} 条待人工核对` : '') + (row.notice ? ' · ' + row.notice : '') +
        (!row.closed && !row.visible ? ' · 未在消息页定位' : ''),
        async () => { state.overview = await call('overview'); await openContact(row.id); },'subtle')));
    }
  } finally { mobileRefreshing = false; }
}
