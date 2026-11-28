import { roundHalfUp } from './fade';
import { AttrKey, FixtureState } from './types';

/**
 * 本地虚拟 DMX 适配器协议层（框架无关，可单测）。
 *
 * 通道空间：1–512 槽，每槽 0–255，未分配槽恒为 0。
 * 属性宽度：8 位占 1 槽；16 位占相邻两槽，先粗（MSB）后细（LSB），值 = 粗×256 + 细。
 */
export const DMX_MIN_CHANNEL = 1;
export const DMX_MAX_CHANNEL = 512;
export const DMX_CHANNEL_COUNT = 512;
export const DMX_BYTE_MAX = 255;
export const DMX_WORD_MAX = 65535;
export const INTENSITY_LOGICAL_MAX = 100;

/** 协议头固定 12 字节（魔数 4 + 报文类型 1 + 代次 4 + 保留 3）；载荷之外另计，不能并入通道载荷 */
export const PROTOCOL_HEADER_BYTES = 12;

export type AttrWidth = 8 | 16;

/** 一条属性接线：8 位占用 channel；16 位占用 channel（粗）与 channel+1（细） */
export interface DmxBinding {
  fixtureId: string;
  attr: AttrKey;
  /** 起始通道（1–512）；16 位时细槽在 channel+1 */
  channel: number;
  width: AttrWidth;
}

/** 接线表（patch）：版本号 + 绑定集合；改地址即换接线版本，回执须按版本反查 */
export interface DmxPatch {
  version: string;
  bindings: DmxBinding[];
}

export type PatchIssueCode = 'channel-out-of-range' | 'attr-overlap' | 'duplicate-attr';

export interface PatchIssue {
  code: PatchIssueCode;
  message: string;
  binding: DmxBinding;
  conflict?: DmxBinding;
  channel?: number;
}

/** 该绑定占用的全部通道（8 位 1 槽，16 位相邻 2 槽） */
export function occupiedChannels(b: DmxBinding): number[] {
  return b.width === 16 ? [b.channel, b.channel + 1] : [b.channel];
}

/**
 * 接线校验：通道越界（16 位细槽也不得越过 512）、属性重叠（同槽被两个属性占用）、
 * 同一属性重复绑定。
 */
export function validatePatch(bindings: DmxBinding[]): PatchIssue[] {
  const issues: PatchIssue[] = [];
  const owner = new Map<number, DmxBinding>();
  const attrSeen = new Map<string, DmxBinding>();
  for (const b of bindings) {
    const key = `${b.fixtureId}.${b.attr}`;
    const dup = attrSeen.get(key);
    if (dup) {
      issues.push({
        code: 'duplicate-attr',
        binding: b,
        conflict: dup,
        message: `属性 ${key} 被重复接线（通道 ${dup.channel} 与 ${b.channel}）`,
      });
    } else {
      attrSeen.set(key, b);
    }
    for (const ch of occupiedChannels(b)) {
      if (!Number.isInteger(ch) || ch < DMX_MIN_CHANNEL || ch > DMX_MAX_CHANNEL) {
        issues.push({
          code: 'channel-out-of-range',
          binding: b,
          channel: ch,
          message: `属性 ${key} 通道 ${ch} 越界（允许 ${DMX_MIN_CHANNEL}–${DMX_MAX_CHANNEL}）`,
        });
        continue;
      }
      const prev = owner.get(ch);
      if (prev) {
        issues.push({
          code: 'attr-overlap',
          binding: b,
          conflict: prev,
          channel: ch,
          message: `通道 ${ch} 同时分配给 ${prev.fixtureId}.${prev.attr} 与 ${key}`,
        });
      } else {
        owner.set(ch, b);
      }
    }
  }
  return issues;
}

export function assertValidPatch(bindings: DmxBinding[]): void {
  const issues = validatePatch(bindings);
  if (issues.length > 0) throw new Error(`接线校验失败：${issues.map((i) => i.message).join('；')}`);
}

function requireInteger(v: number, label: string): void {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
    throw new RangeError(`${label} 只收整数，收到 ${String(v)}`);
  }
}

/** 0–65535 整数拆为先粗后细两槽：粗 = v>>8，细 = v&255 */
export function splitWord(v: number): { coarse: number; fine: number } {
  requireInteger(v, '编码测试页');
  if (v < 0 || v > DMX_WORD_MAX) {
    throw new RangeError(`编码测试页只收 0–${DMX_WORD_MAX} 整数，收到 ${v}`);
  }
  return { coarse: Math.floor(v / 256), fine: v % 256 };
}

export interface IntensityEncoding {
  /** 入口逻辑亮度 0–100 */
  logical: number;
  /** 亮度/100×65535 非负四舍五入后的 16 位值 */
  word: number;
  coarse: number;
  fine: number;
}

/**
 * 正常调光入口：只收 0–100 逻辑亮度；
 * 按 亮度/100×65535 作非负四舍五入后再拆字节。
 */
export function encodeIntensity(level: number): IntensityEncoding {
  if (typeof level !== 'number' || !Number.isFinite(level) || level < 0 || level > INTENSITY_LOGICAL_MAX) {
    throw new RangeError(`调光入口只收 0–${INTENSITY_LOGICAL_MAX} 逻辑亮度，收到 ${String(level)}`);
  }
  const word = roundHalfUp((level / INTENSITY_LOGICAL_MAX) * DMX_WORD_MAX);
  const { coarse, fine } = splitWord(word);
  return { logical: level, word, coarse, fine };
}

/**
 * 编码测试页入口：只收 0–65535 整数，直接拆字节，
 * 不缩放、不换算亮度（调用方不得据此显示任何提示亮度）。
 */
export function encodeRawWord(raw: number): { coarse: number; fine: number } {
  return splitWord(raw);
}

/** RGB 逻辑值 0–255 扩成 16 位（v×257：0→0，255→65535），仅 16 位绑定时使用 */
export function replicateByte(v: number): number {
  return Math.min(DMX_WORD_MAX, Math.max(0, Math.round(v))) * 257;
}

/** 单个属性按接线宽度编码为 1–2 个槽字节（先粗后细） */
export function encodeAttr(binding: DmxBinding, logical: number): number[] {
  if (binding.attr === 'intensity') {
    const enc = encodeIntensity(logical);
    return binding.width === 16 ? [enc.coarse, enc.fine] : [enc.coarse];
  }
  const byte = Math.min(DMX_BYTE_MAX, Math.max(0, Math.round(logical)));
  if (binding.width === 8) return [byte];
  const w = replicateByte(byte);
  return [Math.floor(w / 256), w % 256];
}

export interface ExpectedSlot {
  channel: number;
  value: number;
  fixtureId: string;
  attr: AttrKey;
  width: AttrWidth;
  role: 'single' | 'coarse' | 'fine';
  /** 逻辑属性值（亮度 0–100 / RGB 0–255） */
  logical: number;
}

/** 由接线表与逻辑状态构建 512 槽完整宇宙；未分配槽为 0，同时返回逐槽期望清单 */
export function buildUniverse(
  patch: DmxPatch,
  state: Record<string, FixtureState>,
): { universe: number[]; slots: ExpectedSlot[] } {
  assertValidPatch(patch.bindings);
  const universe = new Array<number>(DMX_CHANNEL_COUNT).fill(0);
  const slots: ExpectedSlot[] = [];
  for (const b of patch.bindings) {
    const fs = state[b.fixtureId];
    const logical = fs ? fs[b.attr] : 0;
    const bytes = encodeAttr(b, logical);
    const chs = occupiedChannels(b);
    bytes.forEach((value, i) => {
      universe[chs[i] - 1] = value;
      slots.push({
        channel: chs[i],
        value,
        fixtureId: b.fixtureId,
        attr: b.attr,
        width: b.width,
        role: b.width === 8 ? 'single' : i === 0 ? 'coarse' : 'fine',
        logical,
      });
    });
  }
  return { universe, slots };
}

export interface ChannelRange {
  /** 起始通道（1-based） */
  startChannel: number;
  /** 自 startChannel 起的连续槽字节 */
  values: number[];
}

/**
 * 按接线绑定计算变更区间：只要某属性的任一槽变化，就把它的完整脚印
 * （8 位 1 槽 / 16 位粗细 2 槽）整体纳入，保证粗细两槽同代次原子生效；
 * 相邻脚印再合并为连续区间。未分配槽不参与。
 */
export function diffBindingRanges(
  patch: DmxPatch,
  prev: number[],
  next: number[],
): ChannelRange[] {
  const changed = new Set<number>();
  for (const b of patch.bindings) {
    const chs = occupiedChannels(b);
    if (chs.some((ch) => prev[ch - 1] !== next[ch - 1])) {
      for (const ch of chs) changed.add(ch);
    }
  }
  const ranges: ChannelRange[] = [];
  let start = -1;
  for (let ch = 1; ch <= DMX_CHANNEL_COUNT; ch++) {
    const isChanged = changed.has(ch);
    if (isChanged && start < 0) start = ch;
    if ((!isChanged || ch === DMX_CHANNEL_COUNT) && start >= 0) {
      const end = isChanged ? ch : ch - 1;
      ranges.push({ startChannel: start, values: next.slice(start - 1, end) });
      start = -1;
    }
  }
  return ranges;
}

// ---- 线上报文：整帧 / 变更区间，均带协议头与接线版本 ----

export interface FullFrameMessage {
  kind: 'full';
  generation: number;
  patchVersion: string;
  /** 完整 512 字节，自包含（含未变槽，重复发送） */
  universe: number[];
}

export interface RangeMessage {
  kind: 'range';
  generation: number;
  /** 区间基线：必须等于接收端已确认代次，否则拒绝并要求整帧 */
  baseGeneration: number;
  patchVersion: string;
  ranges: ChannelRange[];
}

export type DmxMessage = FullFrameMessage | RangeMessage;

/** 通道载荷字节数：整帧固定 512；区间为各区间字节之和 */
export function payloadBytes(msg: DmxMessage): number {
  return msg.kind === 'full'
    ? DMX_CHANNEL_COUNT
    : msg.ranges.reduce((n, r) => n + r.values.length, 0);
}

/** 总报文字节 = 协议头 + 通道载荷；载荷不能当总报文 */
export function wireBytes(msg: DmxMessage): number {
  return PROTOCOL_HEADER_BYTES + payloadBytes(msg);
}

export function buildFullFrame(
  generation: number,
  patch: DmxPatch,
  universe: number[],
): FullFrameMessage {
  if (universe.length !== DMX_CHANNEL_COUNT) throw new Error('整帧必须是完整 512 字节');
  return {
    kind: 'full',
    generation,
    patchVersion: patch.version,
    universe: [...universe],
  };
}

export function buildRangeMessage(
  generation: number,
  baseGeneration: number,
  patch: DmxPatch,
  ranges: ChannelRange[],
): RangeMessage {
  return { kind: 'range', generation, baseGeneration, patchVersion: patch.version, ranges };
}

/** 通道反查：在指定接线版本上找到占用该槽的绑定（输出必须能反查同一接线版本） */
export function lookupChannel(patch: DmxPatch, channel: number): DmxBinding | null {
  for (const b of patch.bindings) {
    if (occupiedChannels(b).includes(channel)) return b;
  }
  return null;
}

export function zeroUniverse(): number[] {
  return new Array<number>(DMX_CHANNEL_COUNT).fill(0);
}
