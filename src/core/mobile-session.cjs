const { setTimeout: sleep } = require('node:timers/promises');
const { UserError, clean, fail } = require('./privacy.cjs');
const { isLocal } = require('./model.cjs');
const { turnSignals, requiredAcknowledgment } = require('./reply-quality.cjs');

function modelConfig(store) {
  const config = store.config();
  if (!config.model || !config.baseUrl) fail('先在 AI 设置中配置模型。');
  if (!isLocal(new URL(config.baseUrl)) && !config.allowed) fail('先在 AI 设置中授权模型处理测试对话。');
  return config;
}

function bubbles(rows, unreadableLatest = false) {
  if (!Array.isArray(rows) || rows.length > 150) fail('安卓返回的会话记录无效。');
  const messages = rows.map((row,index) => ({id:clean(row.id,150,true),
    body:unreadableLatest && index === rows.length-1 && row.body === null ? null : clean(row.body,8000,true)}));
  if (new Set(messages.map(row => row.id)).size !== messages.length) fail('安卓消息 ID 重复，已停止。');
  return messages;
}

class MobileSession {
  constructor(store, dialogue, bridge, {pollMs = 1600, maxMs = 15 * 60 * 1000} = {}) {
    this.store = store;
    this.dialogue = dialogue;
    this.bridge = bridge;
    this.pollMs = pollMs;
    this.maxMs = maxMs;
    this.current = null;
  }
  status() {
    if (!this.current) return {phase:'idle',step:'待启动',sent:0,held:0,active:false};
    const {phase,step,sent,held,greeted,matched,matchOnly,active,contactId,maxSends,error} = this.current;
    const status = {phase,step,sent,held,greeted,active,contactId,maxSends,error,...matchOnly && {matchOnly,matched}};
    if (this.current.targets) status.contacts = this.current.targets.map(target => ({
      id:target.contactId,name:target.alias,closed:target.closed,sent:target.sent || 0,
      detected:target.detected || 0,unreadable:target.unreadable || 0,visible:target.visible !== false,
      notice:target.notice,
      received:target.receiver ? target.received || 0 : null
    }));
    return status;
  }
  start({device,profile,contactId,scope,expectedContact,maxSends,targets,watch,minutes,dynamic,recover,retryable,
    hasBacklog,onIdle,onEncounter,continued,matchOnly = false,initialError}) {
    if (this.current?.active) fail('已有安卓会话正在运行。');
    if (matchOnly) {
      if (typeof onIdle !== 'function') fail('未配置 Soul 匹配。');
    } else {
      modelConfig(this.store);
    }
    if (targets && !matchOnly) {
      if ((!dynamic && !targets.length) || typeof watch !== 'function') fail('未登记可监控的会话。');
      for (const target of targets) this.store.contact(target.contactId);
    } else if (!matchOnly) this.store.contact(contactId);
    const limit = targets || matchOnly ? 100 : 10;
    if (!Number.isSafeInteger(maxSends) || maxSends < 1 || maxSends > limit) fail(`发送上限须为 1 到 ${limit} 条。`);
    const run = this.current = {
      device,profile,contactId:contactId || targets?.[0]?.contactId,scope,expectedContact,maxSends,targets,watch,
      dynamic,recover,retryable,hasBacklog,onIdle,onEncounter,matchOnly,initialError,
      phase:'running',step:matchOnly ? '正在准备 Soul 匹配' : targets ? '正在检查 Soul 未读消息' : '正在打开授权测试会话',
      sent:continued?.sent ?? 0,held:continued?.held ?? 0,greeted:continued?.greeted ?? 0,active:true,
      matched:continued?.matched ?? 0,
      config:continued?.config ?? JSON.stringify(this.store.config()), stop:false,
      until:continued?.until ?? Date.now()+(targets ? minutes * 60_000 : this.maxMs), wake:new AbortController()
    };
    run.done = this.loop(run);
    return this.status();
  }
  stop() {
    if (this.current?.active) {
      this.current.stop = true;
      this.current.step = '正在停止，等待当前动作结束';
      this.current.wake.abort();
    }
    return this.status();
  }
  async close() {
    this.stop();
    await this.current?.done;
  }
  assertIdleContact(id) {
    const run = this.current;
    if (run?.active && (!id || run.contactId === id || run.targets?.some(target => target.contactId === id))) {
      fail('请先停止安卓会话。');
    }
  }
  async loop(run) {
    let open = true;
    const stopped = () => run.stop || Date.now() >= run.until;
    const limitReached = () => (run.matchOnly ? run.matched : run.sent) >= run.maxSends;
    const pause = ms => sleep(Math.max(0,Math.min(ms,run.until-Date.now())),undefined,{signal:run.wake.signal})
      .catch(error => { if (error.name !== 'AbortError') throw error; });
    const context = {stopped,pause,step:message => {run.step = message;}};
    const recover = async (error,target) => {
      if (stopped() || !(await run.recover?.(error,{...context,target}))) return false;
      if (run.dynamic && !run.matchOnly) {
        try { run.config = JSON.stringify(modelConfig(this.store)); } catch {}
      }
      return true;
    };
    const encounterPending = error => error.code === 'encounter_pending' && run.onEncounter && !stopped();
    const greeting = result => {
      if (result?.matched) run.matched++;
      if (result?.greeted) {
        run.greeted++;
        run.sent++;
      }
      return result?.target ? [result.target] : [];
    };
    try {
      monitor: while (!stopped() && !limitReached()) {
        if (!run.dynamic && run.targets?.every(target => target.closed)) {
          run.phase = 'completed';
          run.step = '已登记的Soul会话均已结束';
          return;
        }
        let targets;
        try {
          try {
            if (run.initialError) {
              const failure = run.initialError;
              run.initialError = null;
              throw failure;
            }
            targets = run.matchOnly ? [] : run.watch ? await run.watch() : [run];
            if (!targets.length && run.onIdle && !run.hasBacklog?.() && !stopped()) {
              targets = greeting(await run.onIdle(context));
            }
          } catch (error) {
            if (!encounterPending(error)) throw error;
            targets = greeting(await run.onEncounter(context));
          }
        }
        catch (error) {
          if (run.matchOnly && error.soulMatched) run.matched++;
          if (await recover(error)) continue;
          if (stopped()) break;
          throw error;
        }
        if (run.stop || Date.now() >= run.until) break;
        for (const target of targets) {
          if (stopped() || limitReached()) break;
          let closeReason;
          try { closeReason = await this.tick(run,open,target); }
          catch (error) {
            if (encounterPending(error)) continue monitor;
            if (await recover(error,target)) continue monitor;
            if (stopped()) break monitor;
            throw error;
          }
          if (!closeReason) continue;
          if (run.targets) target.closed = true;
          else {
            run.step = closeReason;
            run.phase = 'completed';
            return;
          }
        }
        open = false;
        if (!stopped() && !limitReached()) {
          run.step = run.matchOnly ? '正在准备下一次 Soul 匹配' : run.targets ? '正在监控Soul新消息' : '等待安卓新消息';
          if (!run.hasBacklog?.()) await pause(this.pollMs);
        }
      }
      run.phase = run.stop ? 'stopped' : 'completed';
      run.step = run.stop ? '已停止' : limitReached() ?
        (run.matchOnly ? '已达到本次匹配上限' : '已达到本次发送上限') : '已达到本次运行时限';
    } catch (error) {
      run.phase = 'error';
      run.step = '已暂停';
      run.error = error instanceof UserError ? error.message : '安卓自动会话失败，当前动作已停止。';
    } finally {
      run.active = false;
    }
  }
  async tick(run,open,entry) {
    const {scope,contactId} = entry;
    const target = {device:entry.device,profile:entry.profile,expectedContact:entry.expectedContact};
    if (run.targets) target.contactId = contactId;
    run.step = run.targets ? `正在核对「${entry.alias}」的来信` : open ? '正在打开授权测试会话' : '读取安卓会话';
    const view = await this.bridge({op:'inspect',...target,open});
    if (run.stop || Date.now() >= run.until || view?.rescan === true) return;
    if (view.contact !== entry.expectedContact) fail('手机上的会话与授权对象不一致。');
    const incoming = bubbles(view.inbound,run.dynamic && view.unreadableLatest === true);
    const outgoing = bubbles(view.outgoing);
    const outgoingCount = view.outgoingCount ?? outgoing.length;
    if (!Number.isSafeInteger(outgoingCount) || outgoingCount < outgoing.length ||
        !['peer','self',null].includes(view.lastRole)) fail('安卓消息顺序无法核对，已停止。');
    const latest = view.lastRole === 'peer' ? incoming.at(-1) : null;
    if (view.lastRole === 'peer' && (!latest || latest.id !== view.lastInboundId)) fail('安卓最新来信无法核对。');
    if (typeof view.draft !== 'string') fail('Soul输入框内容无法核对。');
    if (view.draft && !(run.dynamic && view.replaceDraft === true)) fail('手机输入框已有草稿，已暂停以保留草稿。');
    const pending = this.store.mobileIngest(contactId,scope,incoming,latest?.id) === 'pending';
    if (view.clearDraftWait) this.store.clearWatchDraft(scope);
    if (view.clearVoiceWait) this.store.clearWatchVoice(scope);
    if (!pending) return;
    const options = {goal:'auto'};
    if (entry.profile?.mode === 'soul') options.requireReply = true;
    if (latest.body === null) options.unreadableLatest = true;
    if (view.history?.length && (options.unreadableLatest || view.history.at(-1)?.id === latest.id)) options.phoneHistory = view.history;
    if (JSON.stringify(this.store.config()) !== run.config) fail('模型配置已变化，请重新启动安卓会话。');
    run.step = '正在生成并审核回复';
    const result = await this.dialogue.execute(contactId,'reply',options);
    if (run.stop || Date.now() >= run.until) return;
    if (JSON.stringify(this.store.config()) !== run.config) fail('模型配置已变化，请重新启动安卓会话。');
    if (result.content?.inputRevision + 1 !== this.store.contact(contactId).revision) fail('本地会话已变化，请核对后重新启动。');
    const selected = result.candidates.find(row => row.tone === '自然型') || result.candidates[0];
    if (!selected && result.content?.plan?.canWait && !options.requireReply) {
      this.store.mobileTransition(scope,latest.id,'pending','held');
      run.held++;
      return result.content.plan.move === 'close' ? '对方要求结束交流，已停止自动会话' : null;
    }
    const fallback = !selected && options.requireReply ?
      requiredAcknowledgment(turnSignals([...(view.history || []),{role:'peer',body:latest.body || ''}],'auto'),
        options.unreadableLatest) : null;
    const draft = clean(selected?.body ?? fallback,500,true);
    this.store.mobileTransition(scope,latest.id,'pending','sending',draft);
    run.step = view.draft ? '正在复核会话并用新回复替换草稿' : '正在复核会话、填入和发送';
    let receipt;
    try {
      receipt = await this.bridge({op:'send',...target,messageId:latest.id,draft,outgoingCount,pendingDraft:''});
    } catch (error) {
      const stale = error.code === 'inbound_changed' && !error.uncertain;
      const refreshDraft = run.dynamic && error.code === 'draft_changed' && !error.uncertain;
      const next = stale ? 'seen' : error.uncertain ? 'uncertain' :
        refreshDraft || run.retryable?.(error) ? 'pending' : 'blocked';
      this.store.mobileTransition(scope,latest.id,'sending',next);
      if (stale || refreshDraft) return;
      if (error.uncertain && !run.recover) fail('发送结果待核对，已停止。请到手机查看实际消息。');
      throw error;
    }
    if (!receipt?.id || receipt.body !== draft) {
      this.store.mobileTransition(scope,latest.id,'sending','uncertain');
      if (run.recover) throw Object.assign(new UserError('手机未回读同一条完整消息，发送结果待核对。'),{uncertain:true});
      fail('手机未回读同一条完整消息。请到手机核对，程序已停止。');
    }
    this.store.mobileReceipt(contactId,scope,latest.id,clean(receipt.id,150,true),draft);
    run.sent++;
    if (run.targets) {
      entry.sent = (entry.sent || 0) + 1;
      if (receipt.receiverVerified) entry.received = (entry.received || 0) + 1;
      if (receipt.receiverVerified === false) fail('发送端已核对发出内容，收件手机暂未核对到该条消息。监控已暂停。');
    }
  }
}

module.exports = {MobileSession,modelConfig};
