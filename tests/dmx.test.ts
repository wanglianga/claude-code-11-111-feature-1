import { describe, expect, it } from 'vitest';
import { DmxReceipt, VirtualDmxAdapter } from '../src/domain/adapter';
import {
  buildFullFrame,
  buildRangeMessage,
  buildUniverse,
  DMX_CHANNEL_COUNT,
  DMX_WORD_MAX,
  diffBindingRanges,
  DmxBinding,
  encodeIntensity,
  encodeRawWord,
  lookupChannel,
  payloadBytes,
  PROTOCOL_HEADER_BYTES,
  validatePatch,
  wireBytes,
  zeroUniverse,
} from '../src/domain/dmx';
import { defaultDmxPatch, DmxLink } from '../src/domain/dmxLink';
import { defaultProject } from '../src/domain/project';
import { FixtureState } from '../src/domain/types';
import { Workbench } from '../src/domain/workbench';

function state(over: Partial<Record<string, Partial<FixtureState>>> = {}): Record<string, FixtureState> {
  const base = (): FixtureState => ({ intensity: 0, r: 0, g: 0, b: 0 });
  const m: Record<string, FixtureState> = { F1: base(), F2: base(), F3: base() };
  for (const [fid, patch] of Object.entries(over)) Object.assign(m[fid], patch);
  return m;
}

describe('DMX 编码：两个入口分别校验', () => {
  it('调光入口只收 0–100 逻辑亮度，按 /100×65535 非负四舍五入再拆字节', () => {
    expect(encodeIntensity(0)).toMatchObject({ word: 0, coarse: 0, fine: 0 });
    expect(encodeIntensity(100)).toMatchObject({ word: 65535, coarse: 255, fine: 255 });
    // 50/100×65535 = 32767.5 → 四舍五入 32768 = 0x8000
    expect(encodeIntensity(50)).toMatchObject({ word: 32768, coarse: 128, fine: 0 });
    // 1/100×65535 = 655.35 → 655 = 0x028F
    const e1 = encodeIntensity(1);
    expect(e1.word).toBe(655);
    expect(e1.coarse * 256 + e1.fine).toBe(655);
    expect(() => encodeIntensity(-1)).toThrow(RangeError);
    expect(() => encodeIntensity(101)).toThrow(RangeError);
    expect(() => encodeIntensity(Number.NaN)).toThrow(RangeError);
    // 255/256 是编码测试页的输入，不能当逻辑亮度
    expect(() => encodeIntensity(255)).toThrow(RangeError);
    expect(() => encodeIntensity(256)).toThrow(RangeError);
  });

  it('编码测试页只收 0–65535 整数，直接拆字节不缩放，255→00FF、256→0100', () => {
    expect(encodeRawWord(255)).toEqual({ coarse: 0, fine: 255 }); // 00 FF
    expect(encodeRawWord(256)).toEqual({ coarse: 1, fine: 0 }); // 01 00
    expect(encodeRawWord(0)).toEqual({ coarse: 0, fine: 0 });
    expect(encodeRawWord(DMX_WORD_MAX)).toEqual({ coarse: 255, fine: 255 });
    expect(() => encodeRawWord(-1)).toThrow(RangeError);
    expect(() => encodeRawWord(65536)).toThrow(RangeError);
    expect(() => encodeRawWord(1.5)).toThrow(RangeError); // 拒非整数
    expect(() => encodeRawWord(Number.NaN)).toThrow(RangeError);
  });

  it('16 位值恒等于 粗×256+细', () => {
    for (const v of [0, 1, 254, 255, 256, 257, 32768, 65535]) {
      const { coarse, fine } = encodeRawWord(v);
      expect(coarse * 256 + fine).toBe(v);
    }
  });
});

describe('接线校验：通道越界与属性重叠', () => {
  it('默认接线（亮度16位+RGB8位，槽1–17）合法', () => {
    expect(validatePatch(defaultDmxPatch().bindings)).toEqual([]);
  });

  it('16 位细槽越过 512 判通道越界；落在 511–512 合法', () => {
    const ok: DmxBinding = { fixtureId: 'F1', attr: 'b', channel: 511, width: 16 };
    expect(validatePatch([ok])).toEqual([]);
    const bad: DmxBinding = { fixtureId: 'F1', attr: 'b', channel: 512, width: 16 };
    const issues = validatePatch([bad]);
    expect(issues.some((i) => i.code === 'channel-out-of-range' && i.channel === 513)).toBe(true);
    const bad8: DmxBinding = { fixtureId: 'F1', attr: 'b', channel: 513, width: 8 };
    expect(validatePatch([bad8]).some((i) => i.code === 'channel-out-of-range')).toBe(true);
  });

  it('同槽被两个属性占用判属性重叠；同一属性重复绑定判重复', () => {
    const a: DmxBinding = { fixtureId: 'F1', attr: 'r', channel: 10, width: 8 };
    const b: DmxBinding = { fixtureId: 'F2', attr: 'g', channel: 10, width: 8 };
    const overlap = validatePatch([a, b]);
    expect(overlap.some((i) => i.code === 'attr-overlap' && i.channel === 10)).toBe(true);
    const dup: DmxBinding = { fixtureId: 'F1', attr: 'r', channel: 20, width: 8 };
    expect(validatePatch([a, dup]).some((i) => i.code === 'duplicate-attr')).toBe(true);
  });

  it('未分配槽在宇宙中恒为 0；输出槽可反查同一接线版本的绑定', () => {
    const patch = defaultDmxPatch();
    const { universe, slots } = buildUniverse(patch, state({ F1: { intensity: 80, r: 255 } }));
    expect(universe).toHaveLength(512);
    // F1.亮度在槽 1(粗)/2(细)，F1.R 在槽 3
    expect(slots.find((s) => s.channel === 1)!.role).toBe('coarse');
    expect(slots.find((s) => s.channel === 2)!.role).toBe('fine');
    expect(universe[2]).toBe(255); // 槽3 = F1.R
    expect(universe[17]).toBe(0); // 槽18（index17）未分配
    expect(lookupChannel(patch, 1)).toMatchObject({ fixtureId: 'F1', attr: 'intensity' });
    expect(lookupChannel(patch, 512)).toBeNull();
  });
});

describe('虚拟接收端：整帧/区间/代次/重启', () => {
  function full(gen: number, universe: number[], version = 'patch-v1') {
    return buildFullFrame(gen, { version, bindings: [] }, universe);
  }

  it('整帧只认更高代次：同代次 duplicate、低代次 stale', () => {
    const rx = new VirtualDmxAdapter();
    const u = zeroUniverse();
    u[0] = 10;
    expect(rx.submit(full(1, u)).status).toBe('applied');
    expect(rx.confirmedGeneration()).toBe(1);
    expect(rx.submit(full(1, u)).status).toBe('duplicate');
    const older = zeroUniverse();
    expect(rx.submit(full(0, older)).status).toBe('stale');
    expect(rx.confirmedGeneration()).toBe(1); // 代次不退
    const u2 = zeroUniverse();
    u2[0] = 20;
    expect(rx.submit(full(2, u2)).status).toBe('applied');
    expect(rx.slot(1)).toBe(20);
  });

  it('区间基线不符则拒绝并要求整帧，接收槽不变', () => {
    const rx = new VirtualDmxAdapter();
    const u = zeroUniverse();
    rx.submit(full(1, u));
    // 基线正确（1）→ 应用
    const ok = buildRangeMessage(2, 1, { version: 'patch-v1', bindings: [] }, [
      { startChannel: 1, values: [5, 6] },
    ]);
    const r1 = rx.submit(ok);
    expect(r1.status).toBe('applied');
    expect(r1.resyncRequired).toBe(false);
    expect([rx.slot(1), rx.slot(2)]).toEqual([5, 6]);
    // 基线错误（谎称基于 1，实际已确认 2）→ 拒绝并要求整帧
    const bad = buildRangeMessage(3, 1, { version: 'patch-v1', bindings: [] }, [
      { startChannel: 1, values: [7, 8] },
    ]);
    const r2 = rx.submit(bad);
    expect(r2.status).toBe('rejected');
    expect(r2.reason).toBe('baseline-mismatch');
    expect(r2.resyncRequired).toBe(true);
    expect([rx.slot(1), rx.slot(2)]).toEqual([5, 6]); // 没有套错基线
    expect(rx.confirmedGeneration()).toBe(2);
  });

  it('重复提交同代次区间幂等 duplicate；旧代次 stale', () => {
    const rx = new VirtualDmxAdapter();
    rx.submit(full(1, zeroUniverse()));
    const msg = buildRangeMessage(2, 1, { version: 'patch-v1', bindings: [] }, [
      { startChannel: 3, values: [9] },
    ]);
    expect(rx.submit(msg).status).toBe('applied');
    expect(rx.submit(msg).status).toBe('duplicate');
    const old = buildRangeMessage(1, 1, { version: 'patch-v1', bindings: [] }, [
      { startChannel: 3, values: [1] },
    ]);
    expect(rx.submit(old).status).toBe('stale');
  });

  it('接收端重启清空：区间被拒(not-started)，先恢复整帧；可按代次查已应用', () => {
    const rx = new VirtualDmxAdapter();
    const u = zeroUniverse();
    u[4] = 99;
    rx.submit(full(1, u));
    expect(rx.universeAt(1)![4]).toBe(99);
    rx.restart();
    expect(rx.confirmedGeneration()).toBeNull();
    expect(rx.snapshot().every((v) => v === 0)).toBe(true);
    const rng = buildRangeMessage(2, 1, { version: 'patch-v1', bindings: [] }, [
      { startChannel: 5, values: [1] },
    ]);
    const rejected = rx.submit(rng);
    expect(rejected.status).toBe('rejected');
    expect(rejected.reason).toBe('not-started');
    expect(rejected.resyncRequired).toBe(true);
    expect(rx.submit(full(2, u)).status).toBe('applied');
    expect(rx.confirmedGeneration()).toBe(2);
    expect(rx.universeAt(2)![4]).toBe(99);
    expect(rx.universeAt(99)).toBeNull();
  });

  it('接线版本不符一律拒绝（改地址后旧报文晚到）', () => {
    const rx = new VirtualDmxAdapter();
    rx.submit(full(1, zeroUniverse(), 'patch-v1'));
    const u2 = zeroUniverse();
    u2[0] = 1;
    const oldVersion = full(2, u2, 'patch-v1');
    // 接收端已切到 patch-v2（以 v2 整帧同步）
    rx.submit(full(2, zeroUniverse(), 'patch-v2'));
    const late = rx.submit(oldVersion);
    expect(late.status).toBe('rejected');
    expect(late.reason).toBe('patch-mismatch');
    expect(late.resyncRequired).toBe(true);
    expect(rx.currentPatchVersion()).toBe('patch-v2');
  });

  it('区间越界拒绝；回执记录通道载荷与总报文（协议头另计）', () => {
    const rx = new VirtualDmxAdapter();
    rx.submit(full(1, zeroUniverse()));
    const bad = buildRangeMessage(2, 1, { version: 'patch-v1', bindings: [] }, [
      { startChannel: 512, values: [1, 2] },
    ]);
    expect(rx.submit(bad).reason).toBe('range-out-of-range');
    const good = buildRangeMessage(2, 1, { version: 'patch-v1', bindings: [] }, [
      { startChannel: 512, values: [2] },
    ]);
    const receipt: DmxReceipt = rx.submit(good);
    expect(receipt.channelPayloadBytes).toBe(1);
    expect(receipt.wireBytes).toBe(PROTOCOL_HEADER_BYTES + 1);
  });
});

describe('发送端 DmxLink：双模式、失步与故障注入', () => {
  it('整帧模式每代次 512 字节自包含；确认后逐槽与期望一致', () => {
    const link = new DmxLink();
    link.mode = 'full';
    const r = link.push(state({ F1: { intensity: 80 } }));
    expect(r!.status).toBe('applied');
    const v = link.verify(state({ F1: { intensity: 80 } }));
    expect(v.ok).toBe(true);
    expect(v.mismatches).toHaveLength(0);
    expect(link.channelPayloadTotal).toBe(512);
    expect(link.wireTotal).toBe(PROTOCOL_HEADER_BYTES + 512);
  });

  it('区间模式：首代自动整帧(512)，其后单一16位属性变更仅 2 字节且粗细同代次原子', () => {
    const link = new DmxLink();
    link.mode = 'range';
    link.push(state({ F1: { intensity: 10 } })); // 首代整帧
    expect(link.fullFramesSent).toBe(1);
    const r2 = link.push(state({ F1: { intensity: 11 } }));
    expect(r2!.status).toBe('applied');
    expect(link.rangeMessagesSent).toBe(1);
    expect(link.channelPayloadTotal).toBe(512 + 2);
    // 接收端两槽都落到新一代，无中间值
    const rx = link.adapter.snapshot();
    const enc = encodeIntensity(11);
    expect([rx[0], rx[1]]).toEqual([enc.coarse, enc.fine]);
    expect(link.verify(state({ F1: { intensity: 11 } })).ok).toBe(true);
  });

  it('故意丢一次更新：无回执、确认代次停留、明确待同步且不能假称到位', () => {
    const link = new DmxLink();
    link.mode = 'range';
    link.push(state({ F1: { intensity: 10 } })); // gen1 整帧
    link.armDropNext();
    const dropped = link.push(state({ F1: { intensity: 20 } })); // gen2 被丢
    expect(dropped).toBeNull();
    expect(link.confirmedGeneration()).toBe(1);
    expect(link.getPhase()).toBe('pending-resync');
    const v = link.verify(state({ F1: { intensity: 20 } }));
    expect(v.ok).toBe(false);
    expect(v.synced).toBe(false);
    expect(v.mismatches.length).toBeGreaterThan(0);
    // 强制区间：基线（发送端新代次）与已确认代次不符 → 拒绝并要求整帧
    const rejected = link.pushRangeRaw(state({ F1: { intensity: 20 } }));
    expect(rejected.status).toBe('rejected');
    expect(rejected.reason).toBe('baseline-mismatch');
    // 区间没有套错基线：接收端仍是 gen1 的值
    const enc10 = encodeIntensity(10);
    expect([link.adapter.slot(1), link.adapter.slot(2)]).toEqual([enc10.coarse, enc10.fine]);
    // 整帧再同步后恢复
    const resync = link.resyncFull(state({ F1: { intensity: 20 } }));
    expect(resync.status).toBe('applied');
    expect(link.getPhase()).toBe('synced');
    expect(link.verify(state({ F1: { intensity: 20 } })).ok).toBe(true);
  });

  it('丢更新后下一笔普通发送自动改发整帧再同步（区间不套错基线）', () => {
    const link = new DmxLink();
    link.mode = 'range';
    link.push(state({ F1: { intensity: 10 } }));
    link.armDropNext();
    link.push(state({ F1: { intensity: 20 } }));
    const auto = link.push(state({ F1: { intensity: 30 } }));
    expect(auto!.status).toBe('applied');
    expect(link.fullFramesSent).toBe(2); // 首同步 + 失步后自动整帧
    expect(link.verify(state({ F1: { intensity: 30 } })).ok).toBe(true);
  });

  it('重复提交：第二回 duplicate 幂等，确认代次不变；手动重发上一笔同理', () => {
    const link = new DmxLink();
    link.mode = 'full';
    link.armDuplicateNext();
    const r = link.push(state({ F1: { intensity: 50 } }));
    expect(r!.status).toBe('applied');
    const dups = link.adapter.receipts.filter((x) => x.status === 'duplicate');
    expect(dups.length).toBe(1);
    const again = link.resendLast()!;
    expect(again.status).toBe('duplicate');
    expect(link.confirmedGeneration()).toBe(link.getGeneration());
  });

  it('接收端重启清空后先恢复整帧，期间区间被拒', () => {
    const link = new DmxLink();
    link.mode = 'range';
    link.push(state({ F1: { intensity: 40 } }));
    link.restartReceiver();
    expect(link.confirmedGeneration()).toBeNull();
    const rejected = link.pushRangeRaw(state({ F1: { intensity: 40 } }));
    expect(rejected.reason).toBe('not-started');
    const r = link.resyncFull(state({ F1: { intensity: 40 } }));
    expect(r.status).toBe('applied');
    expect(link.verify(state({ F1: { intensity: 40 } })).ok).toBe(true);
  });

  it('改地址提升接线版本：旧报文晚到被拒，整帧同步后可按新版本反查', () => {
    const link = new DmxLink();
    link.mode = 'full';
    link.push(state({ F1: { intensity: 60 } })); // patch-v1 在途
    // 把 F1 整组挪到 21 起（F2/F3 仍在 7、13 起，互不重叠）
    const rebound: DmxBinding[] = link.patch.bindings.map((b) => {
      if (b.fixtureId !== 'F1') return b;
      const offset: Record<string, number> = { intensity: 21, r: 23, g: 24, b: 25 };
      return { ...b, channel: offset[b.attr] };
    });
    expect(link.replacePatch(rebound)).toEqual([]);
    expect(link.patch.version).toBe('patch-v2');
    expect(link.getPhase()).toBe('pending-resync');
    // 接收端先用新版本整帧同步，再让旧版本报文晚到 → 接线版本不符被拒
    const sync = link.resyncFull(state({ F1: { intensity: 60 } }));
    expect(sync.status).toBe('applied');
    expect(link.adapter.currentPatchVersion()).toBe('patch-v2');
    const late = link.simulateLateOldPatchMessage();
    expect(late.status).toBe('rejected');
    expect(late.reason).toBe('patch-mismatch');
    expect(late.resyncRequired).toBe(true);
    // 旧回执不影响当前已确认代次与输出，仍可按新版本反查同一接线
    expect(link.reverseLookup(21)).toMatchObject({ fixtureId: 'F1', attr: 'intensity' });
    expect(link.verify(state({ F1: { intensity: 60 } })).ok).toBe(true);
  });

  it('接线存在越界/重叠时禁止发送', () => {
    const link = new DmxLink();
    const bad: DmxBinding[] = [
      ...link.patch.bindings,
      { fixtureId: 'F1', attr: 'r', channel: 9, width: 8 }, // 与现有槽重叠
    ];
    expect(link.replacePatch(bad).some((i) => i.code === 'attr-overlap')).toBe(true);
    expect(link.patch.version).toBe('patch-v1'); // 替换被拒，保持原接线
    expect(() => link.replacePatch(bad)).not.toThrow();
  });
});

describe('按绑定脚印的区间：16 位粗细两槽始终同区间原子', () => {
  it('只改一个 16 位属性时区间恒为 2 字节，即便只有细槽数值变化', () => {
    const patch = defaultDmxPatch();
    const prev = buildUniverse(patch, state({ F1: { intensity: 50 } })).universe;
    // 50→51：检查是否可能只有细槽变；无论如何脚印都带两槽
    const next = buildUniverse(patch, state({ F1: { intensity: 51 } })).universe;
    const ranges = diffBindingRanges(patch, prev, next);
    const bytes = ranges.reduce((n, r) => n + r.values.length, 0);
    expect(bytes).toBe(2);
    expect(ranges[0].startChannel).toBe(1);
  });
});

describe('压测对账：100 次仅改单一 16 位属性', () => {
  it('整帧通道载荷 51200、区间 200；另计首次 512 同步与协议头，载荷≠总报文', () => {
    const link = new DmxLink();
    const full = link.benchmark('full', 100);
    expect(full.iterations).toBe(100);
    expect(full.updatePayloadBytes).toBe(51200); // 100×512
    expect(full.initialSyncPayload).toBe(512);
    expect(full.updateHeaderBytes).toBe(100 * PROTOCOL_HEADER_BYTES);
    expect(full.updateWireBytes).toBe(51200 + 100 * PROTOCOL_HEADER_BYTES);
    expect(full.totalPayloadBytes).toBe(512 + 51200);
    expect(full.totalWireBytes).toBe(512 + 51200 + 101 * PROTOCOL_HEADER_BYTES);

    const range = link.benchmark('range', 100);
    expect(range.updatePayloadBytes).toBe(200); // 100×2
    expect(range.initialSyncPayload).toBe(512);
    expect(range.updateHeaderBytes).toBe(100 * PROTOCOL_HEADER_BYTES);
    expect(range.updateWireBytes).toBe(200 + 100 * PROTOCOL_HEADER_BYTES);
    expect(range.totalPayloadBytes).toBe(512 + 200);
    expect(range.totalWireBytes).toBe(512 + 200 + 101 * PROTOCOL_HEADER_BYTES);
    // 载荷与总报文必须分开记账
    expect(full.totalWireBytes).toBeGreaterThan(full.totalPayloadBytes);
    expect(range.totalWireBytes).toBeGreaterThan(range.totalPayloadBytes);
    expect(DMX_CHANNEL_COUNT).toBe(512);
    expect(payloadBytes(buildFullFrame(1, link.patch, zeroUniverse()))).toBe(512);
    expect(wireBytes(buildFullFrame(1, link.patch, zeroUniverse()))).toBe(512 + PROTOCOL_HEADER_BYTES);
  });
});

describe('Workbench 集成', () => {
  it('调用提示后推送 DMX：确认到位；导出含四栏快照与载荷记账；重开复位待同步', () => {
    const wb = new Workbench(defaultProject());
    wb.recall('C1');
    const r = wb.dmxPush('测试推送');
    expect(r!.status).toBe('applied');
    const v = wb.dmxVerify();
    expect(v.ok).toBe(true);
    const dump = wb.exportDmx() as Record<string, unknown>;
    expect(dump.patch).toBeTruthy();
    expect(dump.expectedUniverse).toBeTruthy();
    expect(dump.receiverUniverse).toBeTruthy();
    expect(Array.isArray(dump.receipts)).toBe(true);
    expect((dump.wireAccounting as Record<string, number>).channelPayloadBytes).toBe(512);

    wb.loadProject(defaultProject(), '重开工程');
    expect(wb.dmx.confirmedGeneration()).toBeNull();
    expect(wb.dmx.getPhase()).toBe('idle');
    expect(wb.dmx.adapter.snapshot().every((x) => x === 0)).toBe(true);
  });

  it('区间模式走工作台：首整帧后变更走 2 字节区间', () => {
    const wb = new Workbench(defaultProject());
    wb.dmxSetMode('range');
    wb.recall('C1');
    wb.dmxPush();
    wb.recall('C2');
    const r = wb.dmxPush();
    expect(r!.status).toBe('applied');
    expect(wb.dmx.rangeMessagesSent).toBeGreaterThanOrEqual(1);
    expect(wb.dmxVerify().ok).toBe(true);
  });
});
