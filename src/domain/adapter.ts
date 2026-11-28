import {
  DMX_CHANNEL_COUNT,
  DmxMessage,
  FullFrameMessage,
  payloadBytes,
  PROTOCOL_HEADER_BYTES,
  RangeMessage,
  wireBytes,
} from './dmx';

/** 回执状态：applied 已应用；duplicate 重复提交（幂等忽略）；stale 旧代次；rejected 拒绝（须整帧再同步） */
export type ReceiptStatus = 'applied' | 'duplicate' | 'stale' | 'rejected';

export type RejectReason =
  | 'baseline-mismatch'
  | 'patch-mismatch'
  | 'range-out-of-range'
  | 'not-started';

export interface DmxReceipt {
  /** 接收端本地回执序号（单调递增，含被拒提交） */
  seq: number;
  messageKind: 'full' | 'range';
  status: ReceiptStatus;
  reason?: RejectReason;
  /** 报文中的代次与基线 */
  generation: number;
  baseGeneration: number | null;
  /** 报文接线版本 vs 接收端当前接线版本 */
  messagePatchVersion: string;
  receiverPatchVersion: string | null;
  /** 接收端处理后已确认代次 */
  appliedGeneration: number | null;
  /** 该报文通道载荷与总报文（含协议头）字节，分别记账 */
  channelPayloadBytes: number;
  wireBytes: number;
  /** 拒绝时是否要求先送整帧再同步 */
  resyncRequired: boolean;
}

interface AppliedSnapshot {
  generation: number;
  patchVersion: string;
  kind: 'full' | 'range';
  universe: number[];
  receiptSeq: number;
}

/**
 * 本地虚拟 DMX 接收端：512 槽，同步原子提交。
 * - 整帧只认更高代次；同代次=重复，低代次=过期。
 * - 区间必须基于已确认代次；基线不符拒绝并要求整帧。
 * - 接线版本不符一律拒绝。
 * - 重启清空全部槽与代次，之后第一笔区间必然失步、须先恢复整帧。
 * 所有提交在同一同步调用内构建新数组后整体发布，粗细两槽同代次原子生效，
 * 观察页拿到的快照永远是某一代次的完整宇宙，读不到中间值。
 */
export class VirtualDmxAdapter {
  private slots: number[] = new Array<number>(DMX_CHANNEL_COUNT).fill(0);
  private appliedGeneration: number | null = null;
  private patchVersion: string | null = null;
  private started = false;
  private receiptSeq = 0;
  /** 代次 -> 已应用快照，可按代次反查 */
  private readonly history = new Map<number, AppliedSnapshot>();
  /** 全部回执（含拒绝），供观察页核对“发出 ≠ 应用” */
  readonly receipts: DmxReceipt[] = [];

  isStarted(): boolean {
    return this.started;
  }

  currentPatchVersion(): string | null {
    return this.patchVersion;
  }

  /** 已确认代次；未启动/重启后为 null（明确待同步，不能假称灯具到位） */
  confirmedGeneration(): number | null {
    return this.appliedGeneration;
  }

  /** 当前 512 槽快照（克隆；只读，不撕裂） */
  snapshot(): number[] {
    return [...this.slots];
  }

  slot(channel: number): number {
    const i = channel - 1;
    if (i < 0 || i >= DMX_CHANNEL_COUNT) throw new Error(`通道 ${channel} 越界`);
    return this.slots[i];
  }

  /** 按代次查已应用宇宙；未应用过该代次返回 null */
  universeAt(generation: number): number[] | null {
    const snap = this.history.get(generation);
    return snap ? [...snap.universe] : null;
  }

  appliedKinds(): Array<{ generation: number; kind: 'full' | 'range'; patchVersion: string }> {
    return [...this.history.values()].map((s) => ({
      generation: s.generation,
      kind: s.kind,
      patchVersion: s.patchVersion,
    }));
  }

  /** 接收端重启：清空输出槽、代次、历史与回执，回到待同步 */
  restart(): void {
    this.slots = new Array<number>(DMX_CHANNEL_COUNT).fill(0);
    this.appliedGeneration = null;
    this.patchVersion = null;
    this.started = false;
    this.history.clear();
    this.receipts.length = 0;
  }

  submit(msg: DmxMessage): DmxReceipt {
    return msg.kind === 'full' ? this.submitFull(msg) : this.submitRange(msg);
  }

  private baseReceipt(msg: DmxMessage): Omit<DmxReceipt, 'status' | 'reason' | 'resyncRequired'> {
    return {
      seq: ++this.receiptSeq,
      messageKind: msg.kind,
      generation: msg.generation,
      baseGeneration: msg.kind === 'range' ? msg.baseGeneration : null,
      messagePatchVersion: msg.patchVersion,
      receiverPatchVersion: this.patchVersion,
      appliedGeneration: this.appliedGeneration,
      channelPayloadBytes: payloadBytes(msg),
      wireBytes: wireBytes(msg),
    };
  }

  private reject(base: Omit<DmxReceipt, 'status' | 'reason' | 'resyncRequired'>, reason: RejectReason): DmxReceipt {
    const receipt: DmxReceipt = {
      ...base,
      status: 'rejected',
      reason,
      resyncRequired: reason !== 'range-out-of-range',
    };
    this.receipts.push(receipt);
    return receipt;
  }

  private publish(
    msg: DmxMessage,
    next: number[],
    kind: 'full' | 'range',
    base: Omit<DmxReceipt, 'status' | 'reason' | 'resyncRequired'>,
  ): DmxReceipt {
    // 整体发布：调用方已在局部数组上完成全部槽写入，这里一次切换引用
    this.slots = next;
    this.appliedGeneration = msg.generation;
    this.patchVersion = msg.patchVersion;
    this.started = true;
    this.history.set(msg.generation, {
      generation: msg.generation,
      patchVersion: msg.patchVersion,
      kind,
      universe: [...next],
      receiptSeq: base.seq,
    });
    const receipt: DmxReceipt = { ...base, status: 'applied', appliedGeneration: msg.generation, resyncRequired: false };
    this.receipts.push(receipt);
    return receipt;
  }

  submitFull(msg: FullFrameMessage): DmxReceipt {
    const base = this.baseReceipt(msg);
    if (msg.universe.length !== DMX_CHANNEL_COUNT) {
      return this.reject(base, 'range-out-of-range');
    }
    const patchDiffers = this.started && msg.patchVersion !== this.patchVersion;
    // 更高代次整帧自包含，可把接收端向前迁移到新接线版本（再同步手段）。
    if (this.appliedGeneration === null || msg.generation > this.appliedGeneration) {
      return this.publish(msg, [...msg.universe], 'full', base);
    }
    // 代次不高于已确认值：若是另一套接线的（晚到/外来）报文，按接线不符拒绝，
    // 绝不能把旧接线的字节写到当前输出上；要求整帧再同步。
    if (patchDiffers) {
      return this.reject(base, 'patch-mismatch');
    }
    if (msg.generation === this.appliedGeneration) {
      const receipt: DmxReceipt = { ...base, status: 'duplicate', resyncRequired: false };
      this.receipts.push(receipt);
      return receipt;
    }
    const receipt: DmxReceipt = { ...base, status: 'stale', resyncRequired: false };
    this.receipts.push(receipt);
    return receipt;
  }

  submitRange(msg: RangeMessage): DmxReceipt {
    const base = this.baseReceipt(msg);
    if (!this.started || this.appliedGeneration === null) {
      return this.reject(base, 'not-started');
    }
    if (msg.patchVersion !== this.patchVersion) {
      return this.reject(base, 'patch-mismatch');
    }
    // 同代次 = 重复提交，幂等忽略（先于基线判定；重发上一笔区间时代次相同）
    if (msg.generation === this.appliedGeneration) {
      const receipt: DmxReceipt = { ...base, status: 'duplicate', resyncRequired: false };
      this.receipts.push(receipt);
      return receipt;
    }
    if (msg.generation < this.appliedGeneration) {
      const receipt: DmxReceipt = { ...base, status: 'stale', resyncRequired: false };
      this.receipts.push(receipt);
      return receipt;
    }
    // 新区间的基线必须等于已确认代次；失步则拒绝并要求整帧，区间不得套错基线
    if (msg.baseGeneration !== this.appliedGeneration) {
      return this.reject(base, 'baseline-mismatch');
    }
    for (const r of msg.ranges) {
      const end = r.startChannel - 1 + r.values.length;
      if (r.startChannel < 1 || end > DMX_CHANNEL_COUNT || r.values.length === 0) {
        return this.reject(base, 'range-out-of-range');
      }
    }
    // 先在副本上落完全部区间，再整体发布：同代次粗细槽原子生效
    const next = [...this.slots];
    for (const r of msg.ranges) {
      r.values.forEach((v, i) => {
        next[r.startChannel - 1 + i] = v;
      });
    }
    return this.publish(msg, next, 'range', base);
  }

  /** 协议头字节数（供 UI/压测展示“另计协议头”） */
  headerBytes(): number {
    return PROTOCOL_HEADER_BYTES;
  }
}
