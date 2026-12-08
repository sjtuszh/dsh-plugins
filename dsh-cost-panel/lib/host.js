// ============================================================================
// DeepSeek 双轨计费面板 — Host 半边（静态版）
// ----------------------------------------------------------------------------
// 1) 通过 sessionProjections 注册 'costSnapshot' 投影:
//      - apply 折叠 assistant/message 事件的 usage,累计三层聚合(会话/轮次/历史);
//      - 注意:apply 必须返回【新引用】——投影驱动的变更通知用
//        `!Object.is(next, cell.state)` 判定,原地修改会导致历史/总额停更;
//      - view 输出 totals / lastTurn / lastCall / history / scheme / prices
//        + 本会话 statsToday/statsMonth + 全局(所有会话/工作区)global 统计。
// 2) 全局统计:监听 session/event(进程内所有会话),按北京时间累计
//    天/小时/模型花费(人民币),启动时回放已加载会话的历史事件。
// 3) 投影检查点自动持久化,重启后从会话日志整体重放。
// 4) DeepSeek API 余额:Host 侧读取 ~/.dsh/.credentials.yaml 的
//    DEEPSEEK_API_KEY(不下发浏览器),每 60s 调官方 /user/balance,
//    经投影 global.balance 推送展示。
//
// 已知差异(相对动态版):投影 apply 看不到 session header,
// 分叉会话按全量计费,客户端不显示分叉徽章。
// ============================================================================

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const CREDIT_TO_RMB = 0.4;
const NEW_PRICING_MS = Date.UTC(2026, 7, 17, 0, 0, 0) - 8 * 3600e3;
// 2026-08-23 00:00(北京)起:周末(周六/周日)全天按空闲价,不再区分峰谷。
const WEEKEND_FREE_MS = Date.UTC(2026, 7, 23, 0, 0, 0) - 8 * 3600e3;
const HISTORY_CAP = 500;

// 仅保留当前已配置的 Relay 模型(其余模型按 DEFAULT_RELAY 兜底)
// 价格来自中转商价目表(2026-09):输入/补全/缓存读取/缓存创建,$/1M tokens;
// 表中为 "-" 的缓存创建价按 0 计(不单独收费)。
const RELAY_RATES = {
  'gpt-6-astra': { input: 10, output: 50, cacheRead: 1, cacheWrite: 1.25 },
  'gpt-5.6-sol': { input: 5, output: 40, cacheRead: 0.5, cacheWrite: 6.25 },
  'gpt-5.6-terra': { input: 2.5, output: 20, cacheRead: 0.25, cacheWrite: 3.125 },
  'gpt-5.4': { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
};
const DEFAULT_RELAY = 'gpt-5.4';

// DeepSeek 官方档:人民币/1M tokens,来源 = 官方定价页(2026-12-08 逐项核对)
//   https://api-docs.deepseek.com/zh-cn/quick_start/pricing
// 现行规则(2026-08-17 起):工作日 09:00–12:00、14:00–18:00(北京)为高峰价;其余时段(含周末与
// 中国法定节假日)为空闲价,空闲价 = 高峰价的一半。官网当前两档:
//   deepseek-flash  : 命中 0.02 / 未命中 1   / 输出 4    (高峰 ×2 → 0.04 / 2 / 8)
//   deepseek-v4-pro : 命中 0.15 / 未命中 4.5 / 输出 13.5 (高峰 ×2 → 0.30 / 9 / 27)
// `old` 只用于 2026-08-17 之前发生的历史事件,不再参与新调用的计价。
const LEGACY_RATES = {
  flash: {
    old: { hit: 0.02, miss: 1.0, out: 2.0 },
    off: { hit: 0.02, miss: 1.0, out: 4.0 },
    peak: { hit: 0.04, miss: 2.0, out: 8.0 },
  },
  pro: {
    old: { hit: 0.025, miss: 3.0, out: 6.0 },
    off: { hit: 0.15, miss: 4.5, out: 13.5 },
    peak: { hit: 0.30, miss: 9.0, out: 27.0 },
  },
};

const SCHEME_LABELS = { old: '旧价(8/17前)', off: '空闲价', peak: '高峰价' };
const TIER_LABELS = { flash: 'Flash 档（deepseek-flash 等）', pro: 'Pro 档（deepseek-v4-pro 等）' };

function isPeakHour(now) {
  const bj = new Date(now + 8 * 3600e3);
  const h = bj.getUTCHours();
  return (h >= 9 && h < 12) || (h >= 14 && h < 18);
}
/** 周末(北京时区周六/周日)全天按空闲价,不再区分峰谷(2026-08-23 00:00 起生效)。 */
function isWeekend(now) {
  const dow = new Date(now + 8 * 3600e3).getUTCDay();
  return dow === 0 || dow === 6;
}
function isPeak(now) {
  if (now >= WEEKEND_FREE_MS && isWeekend(now)) return false; // 周末新规
  return isPeakHour(now);
}
function schemeOf(now) { return now >= NEW_PRICING_MS ? (isPeak(now) ? 'peak' : 'off') : 'old'; }
function schemeInfo(now) {
  return {
    newPricing: now >= NEW_PRICING_MS,
    peak: isPeak(now),
    weekend: now >= WEEKEND_FREE_MS && isWeekend(now),
    label: schemeOf(now),
  };
}
function isLegacy(model) { return /deepseek/i.test(String(model || '')); }
function unitOf(model, now) {
  const m = String(model || '').toLowerCase();
  if (isLegacy(model)) {
    const tier = m.includes('pro') ? 'pro' : 'flash';
    const scheme = schemeOf(now);
    const r = LEGACY_RATES[tier][scheme];
    return { billing: 'legacy', hit: r.hit, miss: r.miss, out: r.out, label: model, scheme };
  }
  const r = RELAY_RATES[m] || RELAY_RATES[DEFAULT_RELAY];
  return { billing: 'relay', input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, label: RELAY_RATES[m] ? model : DEFAULT_RELAY, scheme: null };
}

function initState() {
  return {
    calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheTokens: 0,
    relayCostCredit: 0, relayCostRmb: 0, legacyCostRmb: 0, totalCostRmb: 0,
    lastCall: null, lastTurnKey: null, turns: {}, history: [], byDay: {},
  };
}

/** 从事件计算一次调用的费用条目(纯计算,不产生副作用);非计费事件返回 null。 */
function computeEntry(event) {
  if (event.type !== 'assistant/message') return null;
  const data = event.data;
  if (!data || !data.usage) return null;
  const src = data.message && data.message.source;
  const model = (src && src.model) || '';
  const usage = data.usage;
  const input = usage.inputTokens || 0;
  const output = usage.outputTokens || 0;
  const cacheRead = usage.cacheReadTokens || 0;
  const cacheWrite = usage.cacheWriteTokens || 0;
  const time = typeof event.time === 'number' ? event.time : Date.now();
  const u = unitOf(model, time);

  let inputCost = 0, cacheReadCost = 0, cacheWriteCost = 0, outputCost = 0;
  let relayCostCredit = 0, legacyCostRmb = 0;
  if (u.billing === 'relay') {
    inputCost = input * u.input / 1e6;
    cacheReadCost = cacheRead * u.cacheRead / 1e6;
    cacheWriteCost = cacheWrite * u.cacheWrite / 1e6;
    outputCost = output * u.output / 1e6;
    relayCostCredit = inputCost + cacheReadCost + cacheWriteCost + outputCost;
  } else {
    inputCost = input * u.miss / 1e6;
    cacheReadCost = cacheRead * u.hit / 1e6;
    cacheWriteCost = cacheWrite * u.hit / 1e6;
    outputCost = output * u.out / 1e6;
    legacyCostRmb = inputCost + cacheReadCost + cacheWriteCost + outputCost;
  }
  const relayCostRmb = relayCostCredit * CREDIT_TO_RMB;
  const totalCostRmb = relayCostRmb + legacyCostRmb;
  const billed = input + cacheRead + cacheWrite;
  const cacheHitRate = billed > 0 ? (cacheRead / billed) * 100 : null;

  return {
    seq: event.seq, time, turn: data.turn, step: data.step,
    model, rateLabel: u.label, billing: u.billing, scheme: u.scheme,
    inputTokens: input, outputTokens: output,
    cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
    cacheTokens: cacheRead + cacheWrite,
    inputCost, cacheReadCost, cacheWriteCost,
    cacheCost: cacheReadCost + cacheWriteCost, outputCost,
    relayCostCredit, relayCostRmb, legacyCostRmb, totalCostRmb,
    cacheHitRate,
    unit: {
      input: u.billing === 'relay' ? u.input : u.miss,
      output: u.billing === 'relay' ? u.output : u.out,
      cacheRead: u.billing === 'relay' ? u.cacheRead : u.hit,
      cacheWrite: u.billing === 'relay' ? u.cacheWrite : u.hit,
      multiplier: 1, creditToRmb: CREDIT_TO_RMB,
      label: u.label, billing: u.billing,
      currency: u.billing === 'relay' ? 'CREDIT' : 'CNY',
      scheme: u.scheme,
    },
  };
}

/** 把一条费用条目累加进按天桶结构(day: { total, calls, byHour: {hour: {model: cost}}, byModel: {model: {cost, calls}} })。 */
function accumulateInto(byDay, entry) {
  const model = entry.model || 'unknown';
  const bj = new Date(entry.time + 8 * 3600e3);
  const dateKey = bj.toISOString().slice(0, 10);
  const hourKey = String(bj.getUTCHours()).padStart(2, '0');
  let day = byDay[dateKey];
  if (!day) { day = { total: 0, calls: 0, byHour: {}, byModel: {} }; byDay[dateKey] = day; }
  day.total += entry.totalCostRmb;
  day.calls += 1;
  let hour = day.byHour[hourKey];
  if (!hour) { hour = {}; day.byHour[hourKey] = hour; }
  hour[model] = (hour[model] || 0) + entry.totalCostRmb;
  let dm = day.byModel[model];
  if (!dm) { dm = { cost: 0, calls: 0 }; day.byModel[model] = dm; }
  dm.cost += entry.totalCostRmb;
  dm.calls += 1;
}

/** 把一条费用条目累加进本会话状态(调用方保证传入新引用)。 */
function fold(state, entry) {
  const model = entry.model || '';
  const input = entry.inputTokens;
  const output = entry.outputTokens;
  const cacheRead = entry.cacheReadTokens;
  const cacheWrite = entry.cacheWriteTokens;

  state.calls += 1;
  state.inputTokens += input;
  state.outputTokens += output;
  state.cacheReadTokens += cacheRead;
  state.cacheWriteTokens += cacheWrite;
  state.cacheTokens += cacheRead + cacheWrite;
  state.relayCostCredit += entry.relayCostCredit;
  state.relayCostRmb += entry.relayCostRmb;
  state.legacyCostRmb += entry.legacyCostRmb;
  state.totalCostRmb += entry.totalCostRmb;
  state.lastCall = entry;
  state.history.unshift(entry);
  if (state.history.length > HISTORY_CAP) state.history.length = HISTORY_CAP;

  const turnKey = entry.turn;
  if (turnKey !== undefined && turnKey !== null) {
    let t = state.turns[turnKey];
    if (!t) {
      t = { turn: turnKey, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheTokens: 0, relayCostCredit: 0, relayCostRmb: 0, legacyCostRmb: 0, totalCostRmb: 0, calls: 0, models: {} };
      state.turns[turnKey] = t;
    }
    t.inputTokens += input;
    t.outputTokens += output;
    t.cacheReadTokens += cacheRead;
    t.cacheWriteTokens += cacheWrite;
    t.cacheTokens += cacheRead + cacheWrite;
    t.relayCostCredit += entry.relayCostCredit;
    t.relayCostRmb += entry.relayCostRmb;
    t.legacyCostRmb += entry.legacyCostRmb;
    t.totalCostRmb += entry.totalCostRmb;
    t.calls += 1;
    t.models[model] = (t.models[model] || 0) + 1;
    state.lastTurnKey = turnKey;
  }

  accumulateInto(state.byDay, entry);
}

/** 由按天桶聚合出今日(按小时)与本月(按天)统计。 */
function aggregateStats(byDay, todayKey, monthPrefix) {
  const td = byDay[todayKey];
  const statsToday = td ? {
    total: td.total, calls: td.calls, byHour: td.byHour, byModel: td.byModel,
  } : { total: 0, calls: 0, byHour: {}, byModel: {} };
  const statsMonth = { total: 0, calls: 0, byDay: {}, byModel: {} };
  for (const key of Object.keys(byDay)) {
    if (!key.startsWith(monthPrefix)) continue;
    const dom = String(Number(key.slice(8, 10)));
    const day = byDay[key];
    statsMonth.total += day.total;
    statsMonth.calls += day.calls;
    let db = statsMonth.byDay[dom];
    if (!db) { db = {}; statsMonth.byDay[dom] = db; }
    for (const hourKey of Object.keys(day.byHour)) {
      const hm = day.byHour[hourKey];
      for (const mk of Object.keys(hm)) db[mk] = (db[mk] || 0) + hm[mk];
    }
    for (const mk of Object.keys(day.byModel)) {
      let mm = statsMonth.byModel[mk];
      if (!mm) { mm = { cost: 0, calls: 0 }; statsMonth.byModel[mk] = mm; }
      mm.cost += day.byModel[mk].cost;
      mm.calls += day.byModel[mk].calls;
    }
  }
  return { statsToday, statsMonth };
}

// 全局累计(所有会话/工作区):由 syncGlobal 增量回填所有已加载会话的事件,
// 以每会话事件索引(GLOBAL.idx)去重,重启后首次计算即可含全量历史。
// forks: 每会话分叉信息(header.seedLength 是唯一可靠判据;分叉会话的分叉前
// 费用单独累计,客户端据此把显示金额从分叉点起算)。
const GLOBAL = { calls: 0, totalCostRmb: 0, relayCostRmb: 0, legacyCostRmb: 0, byDay: {}, idx: {}, forks: {} };
function accumulateGlobal(entry) {
  GLOBAL.calls += 1;
  GLOBAL.totalCostRmb += entry.totalCostRmb;
  GLOBAL.relayCostRmb += entry.relayCostRmb;
  GLOBAL.legacyCostRmb += entry.legacyCostRmb;
  accumulateInto(GLOBAL.byDay, entry);
}

/** 增量同步全局累计:折叠每个已加载会话中尚未折叠的事件(按索引,顺序追加安全)。 */
let sessionsRef = null;
function syncGlobal() {
  const sessions = sessionsRef;
  if (sessions === undefined) return;
  const now = Date.now();
  for (const session of sessions.list()) {
    const evs = session.events;
    if (!evs) continue;
    const id = session.id;
    const h = session.header || {};
    const seed = typeof h.seedLength === 'number' && h.seedLength > 0 ? h.seedLength : null;
    let fi = GLOBAL.forks[id];
    if (!fi) {
      fi = {
        forked: seed !== null,
        seedLength: seed,
        preForkCost: 0, preForkCalls: 0,
        preForkInput: 0, preForkOutput: 0, preForkCache: 0,
        preForkRelay: 0, preForkLegacy: 0,
        done: seed === null, // 原会话无需区分
      };
      GLOBAL.forks[id] = fi;
    }
    let i = GLOBAL.idx[id] ?? 0;
    while (i < evs.length) {
      const ev = evs[i];
      i += 1;
      if (typeof ev.seq !== 'number') continue;
      const entry = computeEntry(typeof ev.time === 'number' ? ev : { ...ev, time: now });
      if (!entry) continue;
      accumulateGlobal(entry);
      // 分叉会话:分叉前(seq <= seedLength)的费用单独累计,供"从0计起"
      if (fi.forked && !fi.done) {
        if (ev.seq <= fi.seedLength) {
          fi.preForkCost += entry.totalCostRmb;
          fi.preForkCalls += 1;
          fi.preForkInput += entry.inputTokens;
          fi.preForkOutput += entry.outputTokens;
          fi.preForkCache += entry.cacheTokens;
          fi.preForkRelay += entry.relayCostRmb;
          fi.preForkLegacy += entry.legacyCostRmb;
        } else {
          fi.done = true; // 事件按 seq 顺序,已越过 seed 边界
        }
      }
    }
    GLOBAL.idx[id] = i;
  }
}

/** 全局统计 + 余额 实时快照:客户端经 Typert remote(costglobal/snapshot)轮询,
 * 任何会话窗口打开总量统计都是同一份最新数据(不再依赖会话投影推送的快照)。 */
function globalPayload(now) {
  const bj = new Date(now + 8 * 3600e3);
  const todayKey = bj.toISOString().slice(0, 10);
  const monthPrefix = todayKey.slice(0, 7);
  const g = aggregateStats(GLOBAL.byDay, todayKey, monthPrefix);
  return {
    totals: {
      calls: GLOBAL.calls, totalCostRmb: GLOBAL.totalCostRmb,
      relayCostRmb: GLOBAL.relayCostRmb, legacyCostRmb: GLOBAL.legacyCostRmb,
    },
    statsToday: g.statsToday,
    statsMonth: g.statsMonth,
    label: { today: todayKey, month: monthPrefix },
    balance: {
      is_available: BALANCE.is_available,
      total: BALANCE.total,
      currency: BALANCE.currency,
      ts: BALANCE.ts,
      error: BALANCE.error,
    },
    ts: now,
  };
}

/** DeepSeek API 余额:Host 侧读取凭据并轮询官方接口,经投影 global.balance 下发。 */
const BALANCE = { is_available: null, total: null, currency: null, ts: 0, error: null };
function readDeepSeekApiKey() {
  try {
    const text = readFileSync(join(DSH_HOME, '.credentials.yaml'), 'utf8');
    const m = text.match(/^\s*DEEPSEEK_API_KEY\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m);
    return m ? m[1].trim() : null;
  } catch (e) {
    return null;
  }
}
async function refreshBalance() {
  const key = readDeepSeekApiKey();
  if (!key) { BALANCE.error = 'no-key'; return; }
  try {
    const res = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) { BALANCE.error = 'http-' + res.status; return; }
    const data = await res.json();
    const info = data && Array.isArray(data.balance_infos) ? data.balance_infos[0] : null;
    BALANCE.is_available = !!data.is_available;
    BALANCE.total = info && typeof info.total_balance === 'string' ? Number(info.total_balance) : null;
    BALANCE.currency = info ? info.currency : null;
    BALANCE.ts = Date.now();
    BALANCE.error = null;
  } catch (e) {
    BALANCE.error = String((e && e.message) || e);
  }
}

/** costglobal 远程服务:snapshot() 返回全局统计 + 余额的实时快照(调用时现算)。 */
class CostGlobalService extends TypertRemoteService {
  async snapshot() {
    syncGlobal(); // 先补上所有已加载会话的最新事件
    return globalPayload(Date.now());
  }
}

export default {
  name: 'dsh-cost-panel',
  inject: ['sessionProjections', 'timer'],
  apply(ctx) {
    // 全局统计:所有会话/工作区的调用累计,增量回填(含历史)
    sessionsRef = ctx.get('sessions');
    ctx.on('session/event', () => { syncGlobal(); });
    syncGlobal(); // 启动时回填当前已加载会话

    // costglobal 远程服务(供客户端轮询实时全局统计 + 余额)
    new CostGlobalService(ctx, 'costglobal');

    // DeepSeek 余额:启动即拉取,之后每 60s 刷新
    refreshBalance();
    ctx.interval(() => { refreshBalance(); }, 60000);

    ctx.sessionProjections.register({
      key: 'costSnapshot',
      stateSchema: { parse: (v) => v },
      stateVersion: 3,
      init: initState,
      apply(state, event) {
        const entry = computeEntry(event);
        if (!entry) return state; // 非计费事件:保持同一引用,不触发通知
        const next = Object.assign({}, state); // 新引用 → 触发投影变更通知
        fold(next, entry);
        return next;
      },
      wire: {
        viewSchema: { parse: (v) => v },
        view(state) {
        syncGlobal(); // 交付前同步全局(增量,便宜),确保含所有已加载会话的最新事件
        const now = Date.now();
        const ltk = state.lastTurnKey;
        const turn = ltk !== null && ltk !== undefined ? state.turns[ltk] || null : null;
        const bj = new Date(now + 8 * 3600e3);
        const todayKey = bj.toISOString().slice(0, 10);
        const monthPrefix = todayKey.slice(0, 7);

        const local = aggregateStats(state.byDay, todayKey, monthPrefix);
        const global = aggregateStats(GLOBAL.byDay, todayKey, monthPrefix);

        return {
          totals: {
            calls: state.calls, inputTokens: state.inputTokens, outputTokens: state.outputTokens,
            cacheTokens: state.cacheTokens, relayCostCredit: state.relayCostCredit, relayCostRmb: state.relayCostRmb,
            legacyCostRmb: state.legacyCostRmb, totalCostRmb: state.totalCostRmb,
          },
          lastTurn: turn ? {
            turn: turn.turn, inputTokens: turn.inputTokens, outputTokens: turn.outputTokens,
            cacheTokens: turn.cacheTokens, relayCostCredit: turn.relayCostCredit, relayCostRmb: turn.relayCostRmb,
            legacyCostRmb: turn.legacyCostRmb, totalCostRmb: turn.totalCostRmb, calls: turn.calls,
          } : null,
          lastCall: state.lastCall,
          history: state.history,
          scheme: schemeInfo(now),
          statsToday: local.statsToday,
          statsMonth: local.statsMonth,
          statsLabel: { today: todayKey, month: monthPrefix },
          global: {
            totals: {
              calls: GLOBAL.calls, totalCostRmb: GLOBAL.totalCostRmb,
              relayCostRmb: GLOBAL.relayCostRmb, legacyCostRmb: GLOBAL.legacyCostRmb,
            },
            statsToday: global.statsToday,
            statsMonth: global.statsMonth,
            label: { today: todayKey, month: monthPrefix },
            forks: GLOBAL.forks,
            balance: {
              is_available: BALANCE.is_available,
              total: BALANCE.total,
              currency: BALANCE.currency,
              ts: BALANCE.ts,
              error: BALANCE.error,
            },
          },
          prices: {
            creditToRmb: CREDIT_TO_RMB,
            defaultRelay: DEFAULT_RELAY,
            peakHours: '工作日 09:00–12:00、14:00–18:00 为高峰;其余时段(含周末与中国法定节假日)为空闲价',
            scheme: schemeInfo(now),
            relay: Object.keys(RELAY_RATES).map((model) => ({ model, ...RELAY_RATES[model] })),
            legacy: Object.keys(LEGACY_RATES).map((tier) => ({
              tier,
              label: TIER_LABELS[tier] || tier,
              schemes: Object.keys(LEGACY_RATES[tier]).map((key) => ({
                key,
                label: SCHEME_LABELS[key] || key,
                ...LEGACY_RATES[tier][key],
              })),
            })),
          },
          };
        },
      },
    });
  },
};
