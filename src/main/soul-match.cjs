const { createHash } = require('node:crypto');
const { UserError, clean, fail } = require('../core/privacy.cjs');

class SoulMatch {
  constructor(monitor, store, {greeting, limit, planet = true, encounter = false, only = false}) {
    this.monitor = monitor;
    this.store = store;
    this.only = only;
    this.greeting = clean(greeting,120,true);
    if (this.greeting.includes('\n')) fail('招呼语须为一条消息。');
    this.limit = only ? Infinity : Number(limit);
    if (!only && (!Number.isSafeInteger(this.limit) || this.limit < 1 || this.limit > 100)) fail('招呼上限须为 1 到 100 条。');
    this.planet = planet;
    this.encounter = encounter;
    this.reset();
  }
  reset() {
    this.sent = 0;
    this.nextAt = 0;
    this.notice = '';
  }
  acceptsEncounter() { return this.encounter && this.sent < this.limit; }
  async processEncounter({stopped,step}) {
    if (stopped() || !this.acceptsEncounter()) return;
    step('正在接收 Soul 奇遇铃');
    const result = await this.monitor.call('encounterAccept');
    this.monitor.current = null;
    if (result.state === 'accepted' && !stopped()) return this.greet(result.view,stopped,step);
  }
  async process({stopped,pause,step}) {
    if (!this.planet || this.sent >= this.limit || Date.now() < this.nextAt) return;
    if (!this.only && this.monitor.waitingNotice()) return;
    this.nextAt = Date.now()+12_000;
    step('正在打开星球并发起文字匹配');
    const options = this.only ? {ignoreUnread:true} : {};
    const started = await this.monitor.call('matchStart',options);
    this.notice = '';
    const until = Date.now()+90_000;
    let clearAttempts = 0;
    let openingUntil;
    while (!stopped() && Date.now() < until) {
      step('正在等待 Soul 匹配结果');
      let result;
      try { result = await this.monitor.call('matchStatus',{unreadBefore:started.unreadBefore,...options}); }
      catch (error) {
        if (error.code !== 'ui_obstructed' || clearAttempts++ >= 2 || stopped()) throw error;
        step('正在关闭匹配页面的遮挡');
        if (!(await this.monitor.call('clearOverlay')).cleared) throw error;
        await pause(350);
        continue;
      }
      if (stopped()) return;
      if (result.state === 'inbox') return;
      if (result.state === 'unavailable') {
        if (/次数.*用完/.test(result.notice || '')) {
          this.nextAt = Date.now()+60_000;
          this.notice = result.notice + '，将自动重新检查';
          return;
        }
        throw Object.assign(new UserError(result.notice || 'Soul 匹配失败'),{code:'match_failed'});
      }
      if (result.state === 'matched') {
        this.nextAt = Date.now()+12_000;
        if (this.only) {
          try { return {...await this.greet(result.view,stopped,step),matched:true}; }
          catch (error) { error.soulMatched = true; throw error; }
        }
        return this.greet(result.view,stopped,step);
      }
      if (result.state === 'opening') {
        openingUntil ??= Date.now()+12_000;
        if (Date.now() >= openingUntil) {
          throw Object.assign(new UserError('Soul 私聊没有出现本次匹配的核对标识'),{code:'screen_mismatch'});
        }
      } else openingUntil = undefined;
      await pause(1000);
    }
    if (!stopped()) throw Object.assign(new UserError('本次 Soul 匹配等待超时'),{code:'match_timeout'});
  }
  async greet(view,stopped,step,allowRefresh = true) {
    if (!this.only && view.latest?.role === 'peer') {
      return {target:this.monitor.adoptMatch(view)};
    }
    const alreadyChatted = this.only ? view.history.some(row => row.role === 'self') : view.history.length;
    if (!(view.matched || view.encounter) || view.draft || (!view.encounter && alreadyChatted) || stopped()) return;
    const identity = createHash('sha256').update(JSON.stringify([this.monitor.device,view.title.normalize('NFC')])).digest('hex');
    if (this.store.soulGreeting(identity)) return;
    step(view.encounter ? '已接收奇遇铃，正在核对并发送招呼' : '已匹配，正在核对并发送招呼');
    this.store.reserveSoulGreeting(identity);
    try {
      const after = await this.monitor.call(view.encounter ? 'encounterGreet' : 'matchGreet',
        {title:view.title,guard:view.guard,draft:this.greeting,...this.only && {standalone:true}});
      const outgoing = after.receipt || after.latest;
      if (after.title !== view.title || outgoing?.role !== 'self' || outgoing.body !== this.greeting) {
        throw Object.assign(new UserError('Soul 招呼的发出结果待核对'),{uncertain:true});
      }
      this.store.finishSoulGreeting(identity,'sent');
      this.sent++;
      this.notice = view.encounter ? '已核对奇遇铃招呼' : '已核对本次匹配招呼';
      const target = !this.only && after.latest?.role === 'peer' ?
        this.monitor.adoptMatch({...after,encounter:view.encounter}) : undefined;
      return target ? {greeted:true,target} : {greeted:true};
    } catch (error) {
      this.store.finishSoulGreeting(identity,error.uncertain ? 'uncertain' : null);
      if (error.uncertain) {
        this.notice = '上一条招呼的发送结果待核对';
        throw error;
      }
      if (error.code !== 'inbound_changed') throw error;
      const changed = view.encounter ? {...await this.monitor.call('read',{title:view.title}),encounter:true} :
        (await this.monitor.call('matchStatus',this.only ? {ignoreUnread:true} : undefined)).view;
      if (this.only) return allowRefresh && changed?.matched ? this.greet(changed,stopped,step,false) : undefined;
      if (changed?.latest?.role === 'peer' && !stopped()) return {target:this.monitor.adoptMatch(changed)};
    }
  }
}

module.exports = {SoulMatch};
