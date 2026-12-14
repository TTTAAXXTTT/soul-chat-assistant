const { createHash } = require('node:crypto');
const { PSM } = require('tesseract.js');
const { recognize } = require('../core/ocr.cjs');
const { UserError, clean, fail } = require('../core/privacy.cjs');
const { canRecoverSoul, isSoulDeviceDisconnected, isSoulObstruction, restartSoul } = require('./soul-recovery.cjs');
const recheckMs = 8000;

function normalized(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu,'').replaceAll('帳','账');
}

function receiptText(text) {
  return text.normalize('NFC').replace(/[\uff01-\uff5e]/g, char => String.fromCharCode(char.charCodeAt(0)-0xfee0))
    .replace(/\r\n?|\n/g,'').trim();
}

function scopedKey(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function draftFingerprint(text) {
  return createHash('sha256').update(text,'utf8').digest('hex');
}

function previewFingerprint(text = '') {
  const preview = [...receiptText(text)].slice(0,240).join('');
  return preview ? scopedKey('soul-preview',preview) : null;
}

function similarPreview(ocr,preview) {
  const scanned = Array.from(normalized(ocr));
  const displayed = Array.from(normalized(preview));
  if (scanned.length !== displayed.length || displayed.length < 8) return false;
  return displayed.filter((letter,index) => letter !== scanned[index]).length <= (displayed.length >= 18 ? 2 : 1);
}

async function readSoulText(message,expected,ocr = recognize,fold = normalized) {
  if (message?.body) return clean(message.body,1500,true);
  if (!message?.png) return '';
  const image = Buffer.from(message.png,'base64');
  for (const mode of [PSM.SINGLE_BLOCK,PSM.SPARSE_TEXT]) {
    const result = await ocr(image,{mode}).catch(() => null);
    if (result?.confidence >= 78 && (!expected || fold(result.text) === fold(expected))) {
      return clean(result.text,1500,true);
    }
  }
  return '';
}

function parseSoulNicknames(input) {
  const names = clean(input,4000,true).split('\n').map(line => line.trim().normalize('NFC')).filter(Boolean);
  if (names.length > 100 || names.some(name => name.length > 80 || /[\u0000-\u001f]/u.test(name))) {
    fail('请每行填写一个Soul昵称，最多 100 个。');
  }
  return [...new Set(names)];
}

class SoulMonitor {
  constructor(runtime,store,device,{ocr = recognize} = {}) {
    this.runtime = runtime;
    this.store = store;
    this.device = device;
    this.ocr = ocr;
    this.targets = [];
    this.current = null;
    this.cursor = 0;
    this.discovery = null;
    this.restartAttempts = 0;
    this.lastRestartAt = 0;
  }
  call(action, input = {}) {
    return this.runtime.bridge({op:'soul',action,device:this.device,
      ...this.acceptsEncounter?.() && {encounters:true},...input});
  }
  readText(message,expected) { return readSoulText(message,expected,this.ocr); }
  readReceipt(message,expected) { return readSoulText(message,expected,this.ocr,receiptText); }
  async startDiscovery(names,tab = 'messages') {
    this.tab = tab;
    this.discovery = {names:names && new Set(names),unread:new Set(),scanUnread:true,pending:new Set(),
      skipped:new Map(),rechecks:new Map(),rows:new Map(),stalls:new Map(),backlog:false,clearAttempts:0};
    try { this.version = (await this.call('prepare',{tab})).version; }
    catch (error) {
      if (isSoulObstruction(error) || error.code === 'encounter_pending') {
        this.version = (await this.call('preflight')).version;
      } else {
        if (!canRecoverSoul(error)) throw error;
        try {
          this.version = (await restartSoul(this.runtime,this.device,tab,
            {encounters:this.acceptsEncounter?.()})).version;
        } catch (restartError) {
          if (restartError.code !== 'encounter_pending') throw restartError;
          this.version = (await this.call('preflight')).version;
        }
      }
    }
    return this.targets;
  }
  hasBacklog() { return this.discovery?.backlog === true; }
  waitingNotice() { return this.discovery?.rechecks.values().next().value?.notice; }
  async restore(error,{target, stopped, pause, step}) {
    if (!this.discovery || stopped()) return false;
    if (error.code === 'encounter_pending') return Boolean(this.acceptsEncounter?.());
    if (this.restartAttempts >= 2 && Date.now()-this.lastRestartAt >= 60_000) this.restartAttempts = 0;
    let restartForStall = false;
    if (isSoulObstruction(error)) {
      const alias = target?.alias || error.watchedAlias;
      const name = alias?.normalize('NFC') || '';
      const fingerprint = target?.fingerprint || error.watchedFingerprint;
      let cleared = false;
      if (['ui_obstructed','keyboard_busy'].includes(error.code) && this.discovery.clearAttempts < 2) {
        this.discovery.clearAttempts++;
        step('正在关闭遮挡并重新核对 Soul 界面');
        try { cleared = (await this.call('clearOverlay')).cleared === true; }
        catch (clearError) {
          if (clearError.code === 'encounter_pending') return !stopped();
        }
      }
      const failures = cleared ? 0 : (this.discovery.stalls.get(name) || 0) + 1;
      if (cleared) this.discovery.stalls.delete(name);
      else this.discovery.stalls.set(name,failures);
      restartForStall = !cleared && (failures >= 2 || !name || this.tab === 'planet');
      if (restartForStall && name) {
        this.discovery.pending.add(name);
        this.discovery.rechecks.delete(name);
      } else if (alias && fingerprint) {
        const notice = cleared ? `已处理遮挡，正在重新核对「${alias}」` :
          `「${alias}」暂缓操作，稍后重新核对。 ${error.message}`;
        this.discovery.pending.add(name);
        this.discovery.rechecks.set(name,{fingerprint,retryAt:Date.now()+(cleared ? 0 : recheckMs),notice});
        if (target) target.notice = notice;
        step(notice);
        return true;
      }
      if (!restartForStall) {
        if (cleared) return !stopped();
        step('安卓界面暂缓操作，稍后重新核对。' + error.message);
        await pause(recheckMs);
        this.discovery.clearAttempts = 0;
        return !stopped();
      }
    }
    const affected = target || this.current?.target;
    if (affected && ['contact_mismatch','unsupported_chat'].includes(error.code)) {
      affected.force = false;
      affected.notice = error.message;
      if (affected.fingerprint) this.discovery.skipped.set(affected.alias,affected.fingerprint);
      this.current = null;
      return true;
    }
    if (affected) {
      affected.force = !error.uncertain;
      affected.notice = error.uncertain ? '上一条发送结果待核对' : '正在重新核对会话';
    }
    let reason = error;
    while (!stopped()) {
      const delay = isSoulDeviceDisconnected(reason) ? 2500 :
        this.restartAttempts >= 2 ? Math.min(800 * 2 ** Math.min(this.restartAttempts-2,5),15_000) : 0;
      if (delay) {
        step(isSoulDeviceDisconnected(reason) ? '等待原手机重新连接，连接后自动重启 Soul' :
          'Soul 恢复中，正在等待下一次重启。' + (reason.message || ''));
        await pause(delay);
        if (stopped()) break;
      }
      this.restartAttempts++;
      this.lastRestartAt = Date.now();
      step('正在重启 Soul 并继续当前任务。' + (reason.message || ''));
      try {
        const result = await restartSoul(this.runtime,this.device,this.tab,{encounters:this.acceptsEncounter?.()});
        this.version = result.version || this.version;
        this.current = null;
        this.discovery.scanUnread = true;
        this.discovery.clearAttempts = 0;
        this.discovery.stalls.clear();
        return !stopped();
      } catch (restartError) {
        if (restartError.code === 'encounter_pending') {
          this.current = null;
          this.discovery.scanUnread = true;
          return !stopped();
        }
        reason = restartError;
        step('正在等待Soul恢复。' + reason.message);
        if (this.restartAttempts === 1 && !isSoulDeviceDisconnected(reason)) await pause(800);
      }
    }
    return false;
  }
  async discover() {
    const options = this.discovery;
    options.backlog = false;
    const previous = this.current;
    const scan = await this.call('watchDirectory',{leaveTitle:previous?.target.expectedContact,
      leaveLatestEvent:previous?.latest?.event});
    this.current = null;
    options.stalls.delete('');
    if (!options.rechecks.size) options.clearAttempts = 0;
    if (scan.changed && previous && !previous.target.closed) options.pending.add(previous.target.alias.normalize('NFC'));
    if (!scan.complete) {
      throw Object.assign(new UserError('Soul消息目录未完整读取，无法核对重名会话'),{code:'directory_partial'});
    }
    if (!scan.items.length) return [];
    const counts = new Map();
    for (const row of scan.items) {
      const name = row.alias.normalize('NFC');
      counts.set(name,(counts.get(name) || 0)+1);
    }
    const queuedUnread = new Map();
    const ready = [];
    const rows = new Map();
    for (const row of scan.items) {
      const name = row.alias.normalize('NFC');
      if (row.ambiguous || (options.names && !options.names.has(name)) || counts.get(name) !== 1) continue;
      const last = options.rows.get(name);
      const scope = scopedKey('soul-discovery',this.device,name);
      const stored = this.store.watchBinding(scope);
      const target = this.targets.find(entry => entry.scope === scope);
      const previousPreview = last?.previewKey ?? stored?.preview_key;
      const previewKey = row.draftPreview ? null : previewFingerprint(row.preview);
      const echo = target?.outgoingPreview;
      const isEcho = Boolean(previewKey && echo && (previewKey === echo.sent || previewKey === echo.prior));
      if (echo && previewKey && (previewKey === echo.sent || !isEcho)) target.outgoingPreview = null;
      rows.set(name,{unread:row.unread,previewKey:isEcho ? echo.sent : previewKey ?? previousPreview});
      if (target) target.visible = true;
      if (target?.closed || options.skipped.get(name) === row.id || this.store.watchIsUncertain(scope)) {
        options.unread.delete(name);
        options.pending.delete(name);
        continue;
      }
      if (previousPreview && previewKey && previewKey !== previousPreview && !isEcho) options.pending.add(name);
      if (row.unread && (options.scanUnread || !last?.unread)) options.unread.add(name);
      const deferred = options.rechecks.get(name);
      if (deferred?.fingerprint === row.id && deferred.retryAt > Date.now()) continue;
      const candidate = {row,name,scope,target,stored,previewKey:isEcho ? echo.sent : previewKey};
      if (options.unread.has(name)) {
        queuedUnread.set(name,candidate);
      } else if (row.unread || options.pending.has(name) || target?.force || stored?.draft_waiting || stored?.voice_event ||
          this.store.watchHasPending(scope)) {
        ready.push(candidate);
      } else if (stored && !stored.preview_key && previewKey) {
        this.store.saveWatchBinding(scope,stored.contact_id,stored.anchors,previewKey);
      }
    }
    options.scanUnread = false;
    options.rows = rows;
    for (const name of options.unread) {
      if (!rows.has(name)) options.unread.delete(name);
    }
    for (const name of options.rechecks.keys()) {
      if (!rows.has(name)) options.rechecks.delete(name);
    }
    const unread = [...options.unread].filter(name => queuedUnread.has(name));
    if (!unread.length && !ready.length) {
      if (!options.pending.size && !options.rechecks.size) this.restartAttempts = 0;
      return [];
    }
    options.backlog = unread.length + ready.length > 1;
    const selected = unread.length ? queuedUnread.get(unread[0]) : ready[this.cursor++ % ready.length];
    const {row,name,scope,stored,previewKey} = selected;
    let target = selected.target;
    const anchor = target?.anchors?.at(-1) || stored?.anchors?.at(-1);
    options.pending.add(name);
    let view;
    try {
      view = await this.call('openWatched',{alias:row.alias,fingerprint:row.id,anchor});
    } catch (error) {
      if (isSoulObstruction(error)) {
        error.watchedAlias = row.alias;
        error.watchedFingerprint = row.id;
      }
      if (!['unsupported_chat','contact_mismatch'].includes(error.code)) throw error;
      options.rechecks.delete(name);
      options.pending.delete(name);
      options.unread.delete(name);
      options.skipped.set(name,row.id);
      return [];
    }
    options.rechecks.delete(name);
    options.stalls.delete(name);
    options.pending.delete(name);
    options.unread.delete(name);
    if (!view.title || !view.anchors?.length || (anchor && !(view.visibleKeys || view.anchors).includes(anchor))) {
      if (target) target.notice = '该会话的身份锚点已变化';
      options.skipped.set(name,row.id);
      this.current = {target:{expectedContact:view.title,alias:name,closed:true},guard:view.guard};
      return [];
    }
    if (!target) {
      const contactId = stored?.contact_id || this.store.saveContact({name});
      target = {device:this.device,contactId,scope,expectedContact:view.title,alias:row.alias,
        profile:{mode:'soul'},anchors:view.anchors,closed:false};
      this.targets.push(target);
    }
    if (!stored || (previewKey && previewKey !== stored.preview_key)) {
      this.store.saveWatchBinding(scope,target.contactId,view.anchors,previewKey);
    }
    target.force = false;
    target.notice = '';
    options.clearAttempts = 0;
    target.pid = view.pid;
    target.fingerprint = row.id;
    target.prepared = view;
    this.current = {target,guard:view.guard,latest:view.latest};
    return [target];
  }
  watch() { return this.discover(); }
  adoptMatch(view) {
    if (!(view.matched || view.encounter) || !view.title || !view.anchors?.length || view.latest?.role !== 'peer') return;
    const name = view.title.normalize('NFC');
    const scope = scopedKey('soul-discovery',this.device,name);
    const stored = this.store.watchBinding(scope);
    const existing = this.targets.find(target => target.scope === scope);
    if (existing?.closed || this.store.watchIsUncertain(scope)) return;
    const anchor = existing?.anchors?.at(-1) || stored?.anchors?.at(-1);
    if (anchor && !(view.visibleKeys || view.anchors).includes(anchor)) return;
    const target = existing || {device:this.device,contactId:stored?.contact_id || this.store.saveContact({name}),
      scope,expectedContact:view.title,alias:view.title,profile:{mode:'soul'},closed:false,anchors:view.anchors};
    if (!existing) this.targets.push(target);
    this.store.saveWatchBinding(scope,target.contactId,view.anchors);
    target.prepared = view;
    target.pid = view.pid;
    target.force = false;
    this.current = {target,guard:view.guard,latest:view.latest};
    return target;
  }
  resume(device) {
    if (this.device !== device || (!this.discovery && !this.targets.some(target => !target.closed))) {
      fail('当前设备没有可继续的Soul监控。');
    }
    if (this.discovery) {
      this.discovery.scanUnread = true;
      this.discovery.skipped.clear();
      this.discovery.rechecks.clear();
    }
    for (const target of this.targets) {
      if (target.closed) continue;
      target.sent = 0;
      target.received = 0;
      target.detected = 0;
      target.unreadable = 0;
      target.unreadableEvent = null;
      target.lastDetectedEvent = null;
    }
    return this.targets;
  }
  targetFor(input) {
    const target = this.targets.find(row => row.contactId === input.contactId);
    if (!target || target.expectedContact !== input.expectedContact || target.closed) fail('Soul会话与登记对象不一致。');
    return target;
  }
  async incomingText(message,view,target) {
    let body = await this.readText(message);
    const preview = view.preview;
    const currentDraft = view.draft && normalized(view.draft);
    if (message.body || !message.png || message.event !== view.latest.event || !preview ||
        preview.length >= 240 || /^(?:\[|【|草稿[：:])|(?:…|\.{3})$/.test(preview) ||
        (currentDraft && currentDraft.startsWith(normalized(preview))) ||
        (body && (normalized(body) === normalized(preview) || !similarPreview(body,preview)))) return {body};
    try {
      const request = {alias:target.alias,title:target.expectedContact,guard:view.guard};
      if (this.discovery) request.expectedDraftHash = draftFingerprint(view.draft);
      const verified = await this.call('recheckPreview',request);
      if (verified.preview && receiptText(verified.preview) === receiptText(preview)) body = verified.preview;
    } catch (error) {
      if (!['inbound_changed','draft_changed'].includes(error.code)) throw error;
      target.force = true;
      return {rescan:true};
    }
    return {body};
  }
  async transcribeIncoming(view,target) {
    const unconverted = (view.incoming || [view.latest]).filter(message => {
      if (message.kind !== 'voice' || message.body || !message.verified) return false;
      const state = this.store.watchEventState(target.scope,message.event);
      return !state || state === 'pending';
    });
    for (const voice of unconverted) {
      this.store.saveWatchVoice(target.scope,voice.event);
      target.notice = '正在把对方的语音转成文字';
      try {
        const updated = await this.call('transcribeVoice',{title:target.expectedContact,guard:view.guard,event:voice.event});
        if (updated.title !== view.title || updated.pid !== view.pid || updated.latest?.event !== view.latest.event) {
          target.force = true;
          return null;
        }
        const converted = updated.history?.find(message => message.event === voice.event);
        if (!converted?.body) throw Object.assign(new UserError('等待 Soul 语音转文字'),{code:'voice_pending'});
        view = updated;
      } catch (error) {
        if (error.code === 'inbound_changed') {
          target.force = true;
          return null;
        }
        if (error.code !== 'voice_pending') throw error;
        const name = target.alias.normalize('NFC');
        this.discovery.pending.add(name);
        target.notice = '语音尚未转出文字，稍后继续核对';
        this.discovery.rechecks.set(name,{fingerprint:target.fingerprint,retryAt:Date.now()+recheckMs,notice:target.notice});
        return null;
      }
    }
    if (unconverted.length) target.notice = '语音已转成文字，正在生成回复';
    return view;
  }
  async inspect(input,target) {
    let view = target.prepared;
    target.prepared = null;
    try {
      view ??= await this.call('read',{alias:target.alias,title:target.expectedContact,
        anchors:target.anchors,force:target.force});
    } catch (error) {
      if (error.code !== 'unread_changed' || target.force) throw error;
      target.force = true;
      return {rescan:true};
    }
    if (view.pid !== target.pid) fail('Soul已重新启动，请用新的核对句重新扫描会话。');
    this.current = {target,guard:view.guard,latest:view.latest};
    target.force = false;
    const known = this.discovery && view.latest?.role === 'peer' &&
      this.store.watchEventState(target.scope,view.latest.event);
    const fresh = view.latest?.role === 'peer' && view.latest.event !== target.lastEvent && (!known || known === 'pending');
    if (fresh && target.lastDetectedEvent !== view.latest.event) {
      target.detected = (target.detected || 0) + 1;
      target.lastDetectedEvent = view.latest.event;
    }
    if (view.draft && !this.discovery) {
      return {contact:view.title,inbound:[],outgoing:[],lastRole:null,draft:view.draft};
    }
    const binding = this.discovery && this.store.watchBinding(target.scope);
    const clearDraftWait = Boolean(binding?.draft_waiting);
    if (!fresh || view.latest.event === target.unreadableEvent) {
      if (clearDraftWait) this.store.clearWatchDraft(target.scope);
      if (!fresh && binding?.voice_event) this.store.clearWatchVoice(target.scope);
      return {contact:view.title,inbound:[],outgoing:[],lastRole:null,draft:''};
    }
    view = await this.transcribeIncoming(view,target);
    if (!view) return {rescan:true};
    if (view.latest.kind === 'voice' && !view.latest.body) return {rescan:true};
    this.current = {target,guard:view.guard,latest:view.latest};
    const inbound = [];
    for (const message of view.incoming || [view.latest]) {
      const {body,rescan} = await this.incomingText(message,view,target);
      if (rescan) return {rescan:true};
      if (body) inbound.push({id:message.event,body});
    }
    const unreadableLatest = inbound.at(-1)?.id !== view.latest.event;
    if (unreadableLatest && (!this.discovery || !view.latest.verified)) {
      target.unreadableEvent = view.latest.event;
      target.unreadable = (target.unreadable || 0) + 1;
      target.notice = '已检测到来信，正文暂时无法核对';
      if (clearDraftWait) this.store.clearWatchDraft(target.scope);
      return {contact:view.title,inbound:[],outgoing:[],lastRole:null,draft:''};
    }
    const decoded = new Map(inbound.map(row => [row.id,row.body]));
    const history = [];
    for (const message of view.history || []) {
      if (!['peer','self'].includes(message.role)) continue;
      const body = decoded.get(message.event) ?? await this.readText(message);
      if (body) history.push({id:message.event,role:message.role,body});
    }
    if (unreadableLatest) {
      inbound.push({id:view.latest.event,body:null});
      target.notice = '来信正文无法识别，正在参考原会话回复';
    }
    this.current.view = view;
    this.current.unreadableLatest = unreadableLatest;
    target.anchors = view.anchors;
    if (this.discovery) this.store.saveWatchBinding(target.scope,target.contactId,view.anchors);
    return {contact:view.title,inbound,history,unreadableLatest,outgoing:[],outgoingCount:0,lastRole:'peer',
      lastInboundId:view.latest.event,draft:view.draft,replaceDraft:Boolean(this.discovery),clearDraftWait,
      clearVoiceWait:Boolean(this.store.watchBinding(target.scope)?.voice_event)};
  }
  async send(input,target) {
    const checked = this.current;
    if (checked?.target !== target || checked.view?.latest.event !== input.messageId) fail('当前Soul待回复会话已经变化。');
    let after;
    try {
      const request = {title:target.expectedContact,guard:checked.guard,draft:input.draft};
      if (this.discovery) request.expectedDraftHash = draftFingerprint(checked.view.draft);
      after = await this.call('send',request);
    } catch (error) {
      if (['inbound_changed','draft_changed'].includes(error.code) && !error.uncertain) target.force = true;
      throw error;
    }
    const outgoing = after.receipt || after.latest;
    try {
      if (outgoing?.role !== 'self' || after.title !== target.expectedContact || !after.anchors?.length) {
        fail('发送后的Soul气泡方向或会话无法核对。');
      }
      const body = await this.readReceipt(outgoing,input.draft);
      if (!body || receiptText(body) !== receiptText(input.draft)) {
        const list = await this.call('sentPreview',{alias:target.alias,title:target.expectedContact,guard:after.guard});
        if (!list.preview || receiptText(list.preview) !== receiptText(input.draft)) fail('发送后的Soul正文无法逐字核对。');
      }
    } catch {
      const error = new UserError('Soul已执行发送，发出内容暂时无法核对。');
      error.uncertain = true;
      throw error;
    }
    target.anchors = after.anchors;
    if (this.discovery) {
      const name = target.alias.normalize('NFC');
      const row = this.discovery.rows.get(name);
      const sentPreview = after.latest?.role === 'self' ? previewFingerprint(outgoing.body ?? input.draft) : null;
      if (sentPreview && row) {
        target.outgoingPreview = {prior:row.previewKey,sent:sentPreview};
        row.previewKey = sentPreview;
      }
      this.store.saveWatchBinding(target.scope,target.contactId,after.anchors,sentPreview);
    }
    target.lastEvent = input.messageId;
    if (checked.unreadableLatest) target.notice = '已根据原会话回复无法识别的来信';
    if (after.latest?.role === 'peer' && after.latest.event !== input.messageId) {
      this.discovery?.pending.add(target.alias.normalize('NFC'));
    }
    this.restartAttempts = 0;
    this.current = {target,guard:after.guard,latest:after.latest};
    return {id:outgoing.event,body:input.draft};
  }
  bridge(input) {
    const target = this.targetFor(input);
    return input.op === 'send' ? this.send(input,target) : this.inspect(input,target);
  }
}

module.exports = { SoulMonitor,parseSoulNicknames,normalized,receiptText,readSoulText };
