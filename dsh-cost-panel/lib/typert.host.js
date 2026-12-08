// ============================================================================
// 双轨计费面板 — Typert Host 清单(静态版)
// ----------------------------------------------------------------------------
// 形状参照 dsh-file-panel/lib/typert.host.js(已在 profile 验证):
//   - package 必须等于包名 dsh-cost-panel;
//   - face: 'host';
//   - invocation codec 挂 zod v4 实例(校验要求 "_zod" + parse),结果用 z.any()
//     宽松放行(客户端不校验,payload 由 Host 自行构造);
//   - typert-loader 自动加载 exports["./typert"] 并注册,
//     网关把 costglobal/snapshot 端点映射到 ctx.get('costglobal') 服务方法。
// ============================================================================

import { z } from 'zod';

const costglobalSnapshotResult$schema = z.any();

export const TYPERT = {
  package: 'dsh-cost-panel',
  face: 'host',
  schemas: [],
  invocations: [
    {
      id: 'dsh-cost-panel#costglobal/snapshot',
      service: 'costglobal',
      namespace: 'costglobal',
      method: 'snapshot',
      invocation: { kind: 'direct' },
      parameters: [],
      result: {
        mode: 'strict',
        typeSymbol: 'dsh-cost-panel/types#CostGlobalSnapshot',
        schema: costglobalSnapshotResult$schema,
      },
      sourceLocation: { file: 'dsh-cost-panel/lib/host.js', line: 1, column: 1 },
    },
  ],
  model: {
    services: [
      {
        description: '双轨计费面板 Host 服务:返回所有会话/工作区的全局统计与 DeepSeek API 余额实时快照。',
        summary: '全局统计 + 余额 实时快照服务。',
        tags: [],
        jsDoc: '/**\n * 全局统计(所有会话/工作区)与 DeepSeek API 余额的实时快照。\n */',
        key: 'costglobal',
        exportName: 'CostGlobalService',
        members: [
          {
            kind: 'method',
            name: 'snapshot',
            signature: 'async snapshot(): Promise<CostGlobalSnapshot>',
            summary: '返回 { totals, statsToday, statsMonth, label, balance, ts }。',
            jsDoc: '/**\n * 返回全局累计、今日/本月统计、分叉信息与余额的实时快照。\n */',
          },
        ],
        types: [
          {
            name: 'CostGlobalSnapshot',
            declaration: 'export interface CostGlobalSnapshot {\n    totals: { calls: number; totalCostRmb: number; relayCostRmb: number; legacyCostRmb: number };\n    statsToday: unknown;\n    statsMonth: unknown;\n    label: { today: string; month: string };\n    balance: { is_available: boolean | null; total: number | null; currency: string | null; ts: number; error: string | null };\n    ts: number;\n}',
          },
        ],
      },
    ],
    events: [],
    objects: [],
  },
};

// ---------------------------------------------------------------------------
// DSH 0.2.x 兼容层
// 0.2 起 typert-loader 的 validateTypertManifest 要求每个 codec 提供 create()
// 工厂（0.1.x 时代只有 schema 字段；官方生成产物在 0.2 已改为 create: () => ZodSchema）。
// 这里在不改动上面声明式清单的前提下补齐 create()，并保留 schema 以兼容旧消费方。
// ---------------------------------------------------------------------------
function withCreateFactory(codec) {
  if (codec === null || typeof codec !== 'object') return codec;
  if (typeof codec.create === 'function') return codec;
  const schema = codec.schema;
  if (schema === undefined) return codec;
  return { ...codec, create: () => schema };
}

TYPERT.schemas = (TYPERT.schemas ?? []).map((entry) => withCreateFactory(entry));
TYPERT.invocations = TYPERT.invocations.map((invocation) => ({
  ...invocation,
  parameters: (invocation.parameters ?? []).map((parameter) => {
    const next = { ...parameter, wire: parameter.wire ?? parameter.name };
    if (next.codec !== undefined) next.codec = withCreateFactory(next.codec);
    // 官方生成产物对每个参数都同时给 codec 与 strictCodec；0.2.x 的
    // descriptor.input({ strict: true }) 只读 strictCodec，缺了会崩。
    if (next.codec !== undefined) next.strictCodec = withCreateFactory(next.strictCodec ?? next.codec);
    return next;
  }),
  result: withCreateFactory(invocation.result),
}));
