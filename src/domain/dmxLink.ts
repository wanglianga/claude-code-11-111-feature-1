import { VirtualDmxAdapter, DmxReceipt } from './adapter';
import {
  buildFullFrame,
  buildRangeMessage,
  buildUniverse,
  diffBindingRanges,
  DmxBinding,
  DmxMessage,
  DmxPatch,
  lookupChannel,
  PatchIssue,
  payloadBytes,
  PROTOCOL_HEADER_BYTES,
  validatePatch,
  wireBytes,
  zeroUniverse,
} from './dmx';
import { AttrKey, FixtureState } from './types';

export type LinkMode = 'full' | 'range';

/** synced 已确认到位；pending-resync 失步待整帧；idle 从未发送 */
export type LinkPhase = 'idle' | 'synced' | 'pending-resync';

export interface DmxLinkEvent {
  seq: number;
  label: 'fault' | 'drop' | 'receipt';
  mode: LinkMode | '-';
  generation: number | null;
  baseGeneration: number | null;
  status: string;
  payloadBytes: number;
  headerBytes: number;
  wireBytes: number;
  patchVersion: string;
  note: string;
}

export interface SlotMismatch {
  channel: number;
  expected: number;
  received: number;
}

export interface BenchmarkReport {
  mode: LinkMode;
  iterations: number;
  /** 首次整帧同步：512 载荷 + 协议头 */
  initialSyncPayload: number;
  initialSyncWire: number;
  /** 100 次更新的通道载荷：整帧 51200 / 区间 200 */
  updatePayloadBytes: number;
  updateHeaderBytes: number;
  updateWireBytes: number;
  /** 含首次同步的总计（载荷与总报文分开记账） */
  totalPayloadBytes: number;
  totalWireBytes: number;
}

const EVENT_LIMIT = 600;

/**
 * 发送端链路：维护「期望宇宙 / 已确认代次 / 基线宇宙」，
 * 支持整帧（自包含 512 字节、重复未变槽）与区间（相对已确认代次的变更区间）两种提交，
 * 并提供丢更新、重复提交、接收端重启、改地址旧回执晚到等故障注入。
 */
export class DmxLink {
  readonly adapter = new VirtualDmxAdapter();
  patch: DmxPatch;
  mode: LinkMode = 'full';
  private generation = 0;
  /** 发送端最新一代的期望宇宙 */
  private expected: number[] = zeroUniverse();
  /** 已确认代次对应的宇宙（区间 diff 的唯一基线） */
  private baseline: number[] = zeroUniverse();
  private phase: LinkPhase = 'idle';
  private lastMessage: DmxMessage | null = null;
  /** 改地址时仍在途的旧接线版本报文，用于模拟它在接收端切版本后晚到 */
  private heldOldPatchMessage: DmxMessage | null = null;
  private dropNext = false;
  private duplicateNext = false;
  private eventSeq = 0;
  readonly events: DmxLinkEvent[] = [];
  /** 实际过线报文计数（被丢弃的不过线、不计费） */
  messagesSent = 0;
  fullFramesSent = 0;
  rangeMessagesSent = 0;
  channelPayloadTotal = 0;
  headerTotal = 0;
  wireTotal = 0;

  constructor(patch?: DmxPatch) {
    this.patch = patch ?? defaultDmxPatch();
  }

  getPhase(): LinkPhase {
    return this.phase;
  }
  getGeneration(): number {
    return this.generation;
  }
  expectedUniverse(): number[] {
    return [...this.expected];
  }
  expectedSlots(state: Record<string, FixtureState>) {
    return buildUniverse(this.patch, state).slots;
  }
  currentBaseline(): number[] {
    return [...this.baseline];
  }
  confirmedGeneration(): number | null {
    return this.adapter.confirmedGeneration();
  }

  /** 接线配置（含校验问题）；问题非空时禁止发送 */
  patchIssues(): PatchIssue[] {
    return validatePatch(this.patch.bindings);
  }

  /** 通道反查：输出槽必须能反查到当前接线版本上的属性绑定 */
  reverseLookup(channel: number): DmxBinding | null {
    return lookupChannel(this.patch, channel);
  }

  // ---- 故障注入开关 ----
  armDropNext(): void {
    this.dropNext = true;
    this.log({
      label: 'fault',
      mode: '-',
      generation: null,
      baseGeneration: null,
      status: 'fault',
      payloadBytes: 0,
      patchVersion: this.patch.version,
      note: '已武装：下一次更新在到线前丢弃（接收端收不到、无回执）',
    });
  }

  armDuplicateNext(): void {
    this.duplicateNext = true;
    this.log({
      label: 'fault',
      mode: '-',
      generation: null,
      baseGeneration: null,
      status: 'fault',
      payloadBytes: 0,
      patchVersion: this.patch.version,
      note: '已武装：下一次提交将重复发送两次（第二回应为 duplicate 幂等）',
    });
  }

  /**
   * 改地址：替换接线表并提升接线版本；旧版本报文之后若晚到必被接收端拒绝。
   * 返回校验问题；有问题则拒绝替换、保持原接线。
   */
  replacePatch(bindings: DmxBinding[]): PatchIssue[] {
    const issues = validatePatch(bindings);
    if (issues.length > 0) return issues;
    const oldVersion = this.patch.version;
    // 保留旧版本在途报文：接收端切到新版本后它若晚到，会按接线版本不符被拒
    if (this.lastMessage && this.lastMessage.patchVersion === oldVersion) {
      this.heldOldPatchMessage = this.lastMessage;
    }
    const versionNo = Number(oldVersion.replace(/^\D+/, '')) + 1;
    this.patch = { version: `patch-v${versionNo}`, bindings };
    this.phase = 'pending-resync';
    this.log({
      label: 'fault',
      mode: '-',
      generation: null,
      baseGeneration: null,
      status: 'fault',
      payloadBytes: 0,
      patchVersion: this.patch.version,
      note: `接线改地址 → 新版本 ${this.patch.version}；旧版本 ${oldVersion} 的在途报文若晚到将被拒，待整帧再同步`,
    });
    return [];
  }

  /** 模拟旧接线版本的报文晚到：接收端已切到当前版本，旧报文按接线版本不符被拒 */
  simulateLateOldPatchMessage(): DmxReceipt {
    const old = this.heldOldPatchMessage;
    if (!old || old.patchVersion === this.patch.version) {
      throw new Error('没有旧接线版本的在途报文可重放');
    }
    const receipt = this.adapter.submit(old);
    this.countWire(old);
    this.recordReceipt(old, receipt, '旧接线版本报文晚到');
    return receipt;
  }

  /** 接收端重启：清空输出与代次；发送端进入待同步，下一笔区间必失步 */
  restartReceiver(): void {
    this.adapter.restart();
    this.phase = 'pending-resync';
    this.log({
      label: 'fault',
      mode: '-',
      generation: null,
      baseGeneration: null,
      status: 'fault',
      payloadBytes: 0,
      patchVersion: this.patch.version,
      note: '接收端重启：512 槽与已确认代次已清空，待整帧恢复',
    });
  }

  /** 重复提交上一笔报文（同代次），接收端应幂等回执 duplicate */
  resendLast(): DmxReceipt | null {
    if (!this.lastMessage) return null;
    const receipt = this.adapter.submit(this.lastMessage);
    this.countWire(this.lastMessage);
    this.recordReceipt(this.lastMessage, receipt, '手动重复提交');
    return receipt;
  }

  /**
   * 发送一次当前逻辑状态。
   * 整帧模式：每代次完整 512 字节；
   * 区间模式：相对「已确认代次基线」diff；失步时自动改发整帧再同步。
   */
  push(state: Record<string, FixtureState>, reason = '舞台输出更新'): DmxReceipt | null {
    if (this.patchIssues().length > 0) {
      throw new Error('接线存在越界/重叠问题，禁止发送；请先修正接线');
    }
    const { universe } = buildUniverse(this.patch, state);
    this.expected = universe;
    this.generation += 1;
    const gen = this.generation;

    const useFull =
      this.mode === 'full' || this.phase !== 'synced' || this.adapter.confirmedGeneration() === null;

    const msg: DmxMessage = useFull
      ? buildFullFrame(gen, this.patch, universe)
      : buildRangeMessage(
          gen,
          this.adapter.confirmedGeneration()!,
          this.patch,
          diffBindingRanges(this.patch, this.baseline, universe),
        );
    this.lastMessage = msg;

    if (this.dropNext) {
      this.dropNext = false;
      this.phase = 'pending-resync';
      this.log({
        label: 'drop',
        mode: msg.kind,
        generation: gen,
        baseGeneration: msg.kind === 'range' ? msg.baseGeneration : null,
        status: 'dropped',
        payloadBytes: payloadBytes(msg),
        patchVersion: msg.patchVersion,
        note: `${reason}：报文在到线前丢弃，接收端无回执，确认代次仍停在 ${this.adapter.confirmedGeneration() ?? '空（待同步）'}`,
      });
      return null;
    }

    return this.deliver(msg, reason);
  }

  /**
   * 显式发一笔区间（即便失步也照发）：用于演示接收端拒绝并要求整帧。
   * 基线取发送端「自认为的上一代次」——丢包时发送端并不知情，仍会拿被丢那一代做基线，
   * 与接收端已确认代次对不上，从而被 baseline-mismatch 拒绝。
   */
  pushRangeRaw(state: Record<string, FixtureState>, reason = '强制区间提交'): DmxReceipt {
    if (this.patchIssues().length > 0) throw new Error('接线存在越界/重叠问题，禁止发送');
    const { universe } = buildUniverse(this.patch, state);
    this.expected = universe;
    const believedBase = this.generation; // 递增前 = 发送端认定的最新代次
    this.generation += 1;
    const msg = buildRangeMessage(
      this.generation,
      believedBase,
      this.patch,
      diffBindingRanges(this.patch, this.baseline, universe),
    );
    this.lastMessage = msg;
    return this.deliver(msg, reason);
  }

  /** 显式整帧再同步（接收端重启/失步/改地址后恢复整帧） */
  resyncFull(state: Record<string, FixtureState>, reason = '整帧再同步'): DmxReceipt {
    if (this.patchIssues().length > 0) throw new Error('接线存在越界/重叠问题，禁止发送');
    const { universe } = buildUniverse(this.patch, state);
    this.expected = universe;
    this.generation += 1;
    const msg = buildFullFrame(this.generation, this.patch, universe);
    this.lastMessage = msg;
    return this.deliver(msg, reason);
  }

  private deliver(msg: DmxMessage, reason: string): DmxReceipt {
    this.countWire(msg);
    const receipt = this.adapter.submit(msg);

    if (this.duplicateNext) {
      this.duplicateNext = false;
      const again = this.adapter.submit(msg);
      this.countWire(msg);
      this.recordReceipt(msg, again, `${reason}（重复提交）`);
    }

    this.recordReceipt(msg, receipt, reason);
    if (receipt.status === 'applied') {
      this.baseline = this.adapter.snapshot();
      this.phase = 'synced';
    } else if (receipt.resyncRequired) {
      this.phase = 'pending-resync';
    }
    return receipt;
  }

  private countWire(msg: DmxMessage): void {
    this.messagesSent += 1;
    if (msg.kind === 'full') this.fullFramesSent += 1;
    else this.rangeMessagesSent += 1;
    this.channelPayloadTotal += payloadBytes(msg);
    this.headerTotal += PROTOCOL_HEADER_BYTES;
    this.wireTotal += wireBytes(msg);
  }

  private recordReceipt(msg: DmxMessage, receipt: DmxReceipt, note: string): void {
    const statusLabel =
      receipt.status === 'applied'
        ? 'applied·已应用'
        : receipt.status === 'duplicate'
          ? 'duplicate·重复幂等'
          : receipt.status === 'stale'
            ? 'stale·旧代次忽略'
            : `rejected·${receipt.reason ?? ''} 拒绝`;
    this.log({
      label: 'receipt',
      mode: msg.kind,
      generation: receipt.generation,
      baseGeneration: receipt.baseGeneration,
      status: receipt.status,
      payloadBytes: payloadBytes(msg),
      patchVersion: msg.patchVersion,
      note: `${note} → ${statusLabel}${receipt.resyncRequired ? '，要求整帧再同步' : ''}`,
    });
  }

  private log(entry: Omit<DmxLinkEvent, 'seq' | 'headerBytes' | 'wireBytes'>): void {
    this.events.push({
      ...entry,
      seq: ++this.eventSeq,
      headerBytes: entry.payloadBytes > 0 ? PROTOCOL_HEADER_BYTES : 0,
      wireBytes: entry.payloadBytes > 0 ? PROTOCOL_HEADER_BYTES + entry.payloadBytes : 0,
    });
    if (this.events.length > EVENT_LIMIT) this.events.shift();
  }

  /** 期望 vs 接收端实槽逐槽核对；同步且完全一致才允许声称灯具到位 */
  verify(state: Record<string, FixtureState>): {
    ok: boolean;
    synced: boolean;
    mismatches: SlotMismatch[];
  } {
    const { universe } = buildUniverse(this.patch, state);
    const received = this.adapter.snapshot();
    const confirmed = this.adapter.confirmedGeneration();
    const mismatches: SlotMismatch[] = [];
    for (let i = 0; i < universe.length; i++) {
      if (universe[i] !== received[i]) {
        mismatches.push({ channel: i + 1, expected: universe[i], received: received[i] });
      }
    }
    const synced =
      confirmed === this.generation &&
      this.phase === 'synced' &&
      this.adapter.currentPatchVersion() === this.patch.version;
    return { ok: synced && mismatches.length === 0, synced, mismatches };
  }

  /**
   * 题目压测：连续 100 次只改同一个 16 位属性。
   * 整帧：通道载荷 100×512 = 51200；区间：100×2 = 200；
   * 另计首次 512 同步与每笔协议头，载荷 ≠ 总报文。
   */
  benchmark(mode: LinkMode, iterations = 100): BenchmarkReport {
    const link = new DmxLink(structuredClone(this.patch));
    link.mode = mode;
    const state: Record<string, FixtureState> = {};
    const binding16 = link.patch.bindings.find((b) => b.width === 16);
    if (!binding16) {
      throw new Error('压测需要至少一个 16 位（粗+细 2 槽）属性绑定，请先在接线配置中添加');
    }
    for (const f of ['F1', 'F2', 'F3']) state[f] = { intensity: 0, r: 0, g: 0, b: 0 };

    // 首次整帧同步（两种模式都必须先有这 512 字节）
    const first = link.resyncFull(state, '压测首次整帧同步');
    if (first.status !== 'applied') throw new Error('压测首次同步失败');
    const initialSyncPayload = 512;
    const initialSyncWire = PROTOCOL_HEADER_BYTES + initialSyncPayload;

    const payloadAtStart = link.channelPayloadTotal;
    const headerAtStart = link.headerTotal;

    for (let i = 1; i <= iterations; i++) {
      // 只动这一个 16 位属性：亮度 1..100 循环，每代都与上一代不同
      state[binding16.fixtureId][binding16.attr] = i;
      const r = link.push(state, `压测第 ${i} 次`);
      if (!r || r.status !== 'applied') {
        throw new Error(`压测第 ${i} 次未应用：${r?.status ?? '丢包'}`);
      }
    }

    const updatePayloadBytes = link.channelPayloadTotal - payloadAtStart;
    const updateHeaderBytes = link.headerTotal - headerAtStart;
    return {
      mode,
      iterations,
      initialSyncPayload,
      initialSyncWire,
      updatePayloadBytes,
      updateHeaderBytes,
      updateWireBytes: updatePayloadBytes + updateHeaderBytes,
      totalPayloadBytes: link.channelPayloadTotal,
      totalWireBytes: link.wireTotal,
    };
  }

  resetCounters(): void {
    this.messagesSent = 0;
    this.fullFramesSent = 0;
    this.rangeMessagesSent = 0;
    this.channelPayloadTotal = 0;
    this.headerTotal = 0;
    this.wireTotal = 0;
  }

  /** 重开/导入工程：接收端清空、代次与基线归零，保留当前接线表，回到待同步 */
  resetForNewProject(): void {
    this.adapter.restart();
    this.generation = 0;
    this.expected = zeroUniverse();
    this.baseline = zeroUniverse();
    this.phase = 'idle';
    this.lastMessage = null;
    this.dropNext = false;
    this.duplicateNext = false;
    this.events.length = 0;
    this.resetCounters();
  }
}

/** 默认接线：三灯各 4 属性；亮度 16 位（先粗后细），RGB 8 位；全部落在 1–17 槽 */
export function defaultDmxPatch(): DmxPatch {
  const bindings: DmxBinding[] = [];
  const starts: Record<string, number> = { F1: 1, F2: 7, F3: 13 };
  for (const fid of ['F1', 'F2', 'F3']) {
    const s = starts[fid];
    const attrs: Array<[AttrKey, number, 8 | 16]> = [
      ['intensity', s, 16],
      ['r', s + 2, 8],
      ['g', s + 3, 8],
      ['b', s + 4, 8],
    ];
    for (const [attr, channel, width] of attrs) bindings.push({ fixtureId: fid, attr, channel, width });
  }
  return { version: 'patch-v1', bindings };
}
