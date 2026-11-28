import { SimClock } from './clock';
import { DmxLink, LinkMode } from './dmxLink';
import { CueEngine, ExpandedSheet, SparseSheet } from './engines';
import { applyMaster, sampleTransition, Transition, transitionProgress } from './fade';
import { diffResolved, ImpactItem } from './impact';
import { deserializeProject, newCueId } from './project';
import { initialStateMap, resolveAll } from './resolve';
import {
  AttrSource,
  Cue,
  EngineKind,
  Fixture,
  FixtureState,
  Project,
  ResolvedCue,
} from './types';
import { DmxBinding } from './dmx';

/** 一次调用的完整记录：时刻、目标、来源快照，随工程 JSON 导出 */
export interface RecallEntry {
  seq: number;
  tMs: number;
  cueId: string;
  cueName: string;
  fadeMs: number;
  engine: EngineKind;
  from: Record<string, FixtureState>;
  to: Record<string, FixtureState>;
  sources: Record<string, Record<string, AttrSource>>;
}

export interface FrameFixture {
  id: string;
  name: string;
  base: FixtureState;
  display: FixtureState;
}

/** 带模拟时间的帧记录：与屏幕同一时刻的读数一致，可对照核对 */
export interface FrameRecord {
  seq: number;
  tMs: number;
  reason: string;
  master: number;
  activeCueId: string | null;
  transition: {
    cueId: string;
    cueName: string;
    startMs: number;
    durationMs: number;
    progress: number;
  } | null;
  fixtures: FrameFixture[];
}

export interface ImpactReport {
  title: string;
  atMs: number;
  items: ImpactItem[];
}

export interface DisplayFixture extends Fixture {
  base: FixtureState;
  display: FixtureState;
}

/**
 * 工作台控制器（框架无关，可单测）：
 * 提示表（稀疏改动）→ 两路引擎解析 → 渐变插值 → 总控 → 屏幕/帧记录。
 */
export class Workbench {
  project: Project;
  readonly clock = new SimClock();
  readonly expanded = new ExpandedSheet();
  readonly sparse = new SparseSheet();

  /** 当前过渡：目标在调用时刻固定 */
  transition: Transition | null = null;
  /** 无过渡时的基础输出（上一段过渡的落点或初始值） */
  baseOutput: Record<string, FixtureState> = {};
  activeCueId: string | null = null;
  lastRecall: RecallEntry | null = null;
  recallLog: RecallEntry[] = [];
  frames: FrameRecord[] = [];
  recording = true;
  readonly frameLimit = 5000;
  impact: ImpactReport | null = null;
  /** 编辑后尚未再次调用的提示（播放编辑只待下次采用） */
  readonly dirtyCueIds = new Set<string>();
  /** 本地虚拟 DMX 适配器链路（发送端 + 接收端 + 回执/代次/基线） */
  readonly dmx = new DmxLink();
  onPersist: ((p: Project) => void) | null = null;

  private frameSeq = 0;
  private recallSeq = 0;
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(project: Project) {
    this.project = project;
    this.rebuildEngines('初始装载');
    this.baseOutput = initialStateMap(project.fixtures);
    this.clock.seek(project.simTimeMs || 0);
    this.recordFrame('装载工程');
  }

  get cues(): Cue[] {
    return this.project.cues;
  }
  get fixtures(): Fixture[] {
    return this.project.fixtures;
  }
  get engineKind(): EngineKind {
    return this.project.engineKind;
  }
  get master(): number {
    return this.project.master;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getVersion = (): number => this.version;

  private emit(): void {
    this.version++;
    for (const fn of this.listeners) fn();
    this.schedulePersist();
  }

  private schedulePersist(): void {
    if (!this.onPersist) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.persistNow(), 400);
  }

  persistNow(): void {
    if (!this.onPersist) return;
    this.project.simTimeMs = Math.round(this.clock.nowMs);
    this.onPersist(structuredClone(this.project));
  }

  private rebuildEngines(label: string): void {
    this.expanded.rebuild(this.cues, this.fixtures, `完整表·${label}`);
    this.sparse.attach(this.cues, this.fixtures, `稀疏·${label}`);
  }

  loadProject(p: Project, label = '重开工程'): void {
    this.project = p;
    this.rebuildEngines(label);
    this.baseOutput = initialStateMap(p.fixtures);
    this.transition = null;
    this.activeCueId = null;
    this.lastRecall = null;
    this.impact = null;
    this.dirtyCueIds.clear();
    // 重开工程 = 接收端重启：清空 512 槽与已确认代次，先恢复整帧才能再同步
    this.dmx.resetForNewProject();
    this.clock.pause();
    this.clock.seek(p.simTimeMs || 0);
    this.recordFrame(label);
    this.emit();
  }

  engine(): CueEngine {
    return this.engineKind === 'expanded' ? this.expanded : this.sparse;
  }

  setEngine(kind: EngineKind): void {
    if (this.project.engineKind === kind) return;
    this.project.engineKind = kind;
    this.recordFrame('切换存储结构');
    this.emit();
  }

  // ---- 模拟时钟 ----
  togglePlay(): void {
    this.clock.toggle();
    this.emit();
  }
  setSpeed(s: number): void {
    this.clock.speed = s;
    this.emit();
  }
  step(ms: number): void {
    this.clock.step(ms);
    this.afterAdvance(`步进+${ms}ms`);
  }
  seek(ms: number): void {
    this.clock.seek(ms);
    this.afterAdvance('定位');
  }
  resetClock(): void {
    this.clock.seek(0);
    this.afterAdvance('时钟归零');
  }
  advanceReal(realNow: number): void {
    if (this.clock.advance(realNow)) this.afterAdvance('播放');
  }
  private afterAdvance(reason: string): void {
    this.finalize();
    this.recordFrame(reason);
    this.emit();
  }
  private finalize(): void {
    const t = this.transition;
    if (t && this.clock.nowMs >= t.startMs + t.durationMs) {
      this.baseOutput = structuredClone(t.to);
      this.transition = null;
    }
  }

  // ---- 输出 ----
  currentOutput(): Record<string, FixtureState> {
    if (!this.transition) return this.baseOutput;
    return sampleTransition(this.transition, this.clock.nowMs).state;
  }

  displayFixtures(): DisplayFixture[] {
    const out = this.currentOutput();
    return this.fixtures.map((f) => ({
      ...f,
      base: out[f.id],
      display: applyMaster(out[f.id], this.master),
    }));
  }

  // ---- 本地虚拟 DMX 适配器 ----
  /** 送入适配器的逻辑状态 = 引擎当前输出（基础值，不含总控；总控仅缩放屏幕显示） */
  dmxState(): Record<string, FixtureState> {
    return this.currentOutput();
  }

  dmxSetMode(mode: LinkMode): void {
    this.dmx.mode = mode;
    this.emit();
  }

  /** 按当前模式发送一次舞台输出；返回 null 表示该笔被故意丢弃（无回执） */
  dmxPush(reason = '舞台输出更新') {
    const r = this.dmx.push(this.dmxState(), reason);
    this.emit();
    return r;
  }

  /** 失步/重启/改地址后显式整帧再同步 */
  dmxResync(reason = '整帧再同步') {
    const r = this.dmx.resyncFull(this.dmxState(), reason);
    this.emit();
    return r;
  }

  /** 强制发区间（演示基线不符被接收端拒绝并要求整帧） */
  dmxPushRangeRaw() {
    const r = this.dmx.pushRangeRaw(this.dmxState());
    this.emit();
    return r;
  }

  dmxVerify() {
    return this.dmx.verify(this.dmxState());
  }

  dmxBenchmark(mode: LinkMode) {
    return this.dmx.benchmark(mode);
  }

  /** 改地址：校验通过才替换并提升接线版本，返回校验问题（空数组=成功） */
  dmxReplacePatch(bindings: DmxBinding[]) {
    const issues = this.dmx.replacePatch(bindings);
    this.emit();
    return issues;
  }

  dmxArmDrop(): void {
    this.dmx.armDropNext();
    this.emit();
  }
  dmxArmDuplicate(): void {
    this.dmx.armDuplicateNext();
    this.emit();
  }
  dmxRestartReceiver(): void {
    this.dmx.restartReceiver();
    this.emit();
  }
  dmxLateOldPatch() {
    const r = this.dmx.simulateLateOldPatchMessage();
    this.emit();
    return r;
  }
  dmxResendLast() {
    const r = this.dmx.resendLast();
    this.emit();
    return r;
  }

  // ---- 调用（任意跳转）----
  recall(cueId: string, fadeOverride?: number, reason = '调用'): boolean {
    const idx = this.cues.findIndex((c) => c.id === cueId);
    if (idx < 0) return false;
    const cue = this.cues[idx];
    const resolved = this.engine().recall(idx);
    // 起点 = 调用那一刻的实际输出（可能是上一段过渡的中途值），不是上条目标
    const from = this.currentOutput();
    const fadeMs = Math.max(0, Math.round(fadeOverride ?? cue.fadeMs));
    const to = structuredClone(resolved.state);
    const entry: RecallEntry = {
      seq: ++this.recallSeq,
      tMs: Math.round(this.clock.nowMs),
      cueId: cue.id,
      cueName: cue.name,
      fadeMs,
      engine: this.engineKind,
      from: structuredClone(from),
      to: structuredClone(to),
      sources: structuredClone(resolved.sources),
    };
    if (fadeMs <= 0) {
      this.baseOutput = to;
      this.transition = null;
    } else {
      this.transition = {
        cueId: cue.id,
        cueName: cue.name,
        startMs: this.clock.nowMs,
        durationMs: fadeMs,
        from: structuredClone(from),
        to,
      };
    }
    this.activeCueId = cue.id;
    this.lastRecall = entry;
    this.recallLog.push(entry);
    this.dirtyCueIds.delete(cue.id);
    this.recordFrame(reason);
    this.emit();
    return true;
  }

  /** 任意查看某条提示的解析目标与来源（不触发调用） */
  inspectResolved(cueId: string): ResolvedCue | null {
    const idx = this.cues.findIndex((c) => c.id === cueId);
    return idx < 0 ? null : this.engine().recall(idx);
  }

  /** 总控：只缩放最终亮度，不改颜色和基础值 */
  setMaster(m: number): void {
    this.project.master = Math.min(1, Math.max(0, m));
    this.recordFrame('总控调整');
    this.emit();
  }

  // ---- 提示编辑（创建/排序/删除只写改动；进行中的过渡不受影响） ----
  private mutate(label: string, fn: () => number): void {
    const before = resolveAll(this.cues, this.fixtures);
    const fromIndex = fn();
    const after = resolveAll(this.cues, this.fixtures);
    this.impact = {
      title: label,
      atMs: Math.round(this.clock.nowMs),
      items: diffResolved(before, after, this.fixtures),
    };
    this.expanded.rebuildFrom(this.cues, this.fixtures, fromIndex, `完整表·${label}`);
    this.sparse.sync(this.cues, this.fixtures, fromIndex, `稀疏·${label}`);
    this.recordFrame('编辑提示');
    this.emit();
  }

  addCue(): string {
    const id = newCueId();
    this.mutate(`新增提示 #${this.cues.length + 1}`, () => {
      this.project.cues = [
        ...this.cues,
        { id, name: `提示 ${this.cues.length + 1}`, fadeMs: 1000, changes: {} },
      ];
      return this.cues.length - 1;
    });
    return id;
  }

  updateCue(id: string, patch: Partial<Pick<Cue, 'name' | 'fadeMs' | 'changes'>>): void {
    const idx = this.cues.findIndex((c) => c.id === id);
    if (idx < 0) return;
    this.dirtyCueIds.add(id);
    this.mutate(`编辑「${this.cues[idx].name}」`, () => {
      const cs = [...this.cues];
      cs[idx] = { ...cs[idx], ...patch };
      this.project.cues = cs;
      return idx;
    });
  }

  moveCue(id: string, dir: -1 | 1): void {
    const idx = this.cues.findIndex((c) => c.id === id);
    const j = idx + dir;
    if (idx < 0 || j < 0 || j >= this.cues.length) return;
    this.dirtyCueIds.add(id);
    this.dirtyCueIds.add(this.cues[j].id);
    this.mutate(`移动「${this.cues[idx].name}」`, () => {
      const cs = [...this.cues];
      [cs[idx], cs[j]] = [cs[j], cs[idx]];
      this.project.cues = cs;
      return Math.min(idx, j);
    });
  }

  deleteCue(id: string): void {
    const idx = this.cues.findIndex((c) => c.id === id);
    if (idx < 0) return;
    const name = this.cues[idx].name;
    this.dirtyCueIds.add(id);
    this.mutate(`删除「${name}」`, () => {
      this.project.cues = this.cues.filter((c) => c.id !== id);
      return idx;
    });
  }

  renameFixture(id: string, name: string): void {
    this.project.fixtures = this.fixtures.map((f) => (f.id === id ? { ...f, name } : f));
    this.emit();
  }

  // ---- 帧记录 ----
  recordFrame(reason: string): void {
    if (!this.recording || this.frames.length >= this.frameLimit) return;
    const out = this.currentOutput();
    const t = this.transition;
    this.frames.push({
      seq: ++this.frameSeq,
      tMs: Math.round(this.clock.nowMs),
      reason,
      master: this.master,
      activeCueId: this.activeCueId,
      transition: t
        ? {
            cueId: t.cueId,
            cueName: t.cueName,
            startMs: t.startMs,
            durationMs: t.durationMs,
            progress: transitionProgress(t, this.clock.nowMs),
          }
        : null,
      fixtures: this.fixtures.map((f) => ({
        id: f.id,
        name: f.name,
        base: { ...out[f.id] },
        display: applyMaster(out[f.id], this.master),
      })),
    });
  }

  clearFrames(): void {
    this.frames = [];
    this.frameSeq = 0;
    this.emit();
  }
  toggleRecording(): void {
    this.recording = !this.recording;
    this.emit();
  }
  clearRecallLog(): void {
    this.recallLog = [];
    this.lastRecall = null;
    this.emit();
  }

  /** 复演：按调用日志的模拟时刻重放，用于核对重开工程后同一时刻的解释一致 */
  replayRecallLog(): void {
    const entries = [...this.recallLog];
    const endMs = this.clock.nowMs;
    this.clock.pause();
    this.transition = null;
    this.activeCueId = null;
    this.baseOutput = initialStateMap(this.fixtures);
    this.frames = [];
    this.frameSeq = 0;
    this.recallLog = [];
    this.clock.seek(0);
    for (const e of entries) {
      if (!this.cues.some((c) => c.id === e.cueId)) continue;
      this.clock.seek(e.tMs);
      this.recall(e.cueId, e.fadeMs, '复演');
    }
    // 回到复演前的当前时刻，让进行中的过渡按同一时钟落定
    this.clock.seek(endMs);
    this.finalize();
    this.recordFrame('复演结束');
    this.emit();
  }

  /** 两路结构对全部提示的解析结果一致性自检 */
  consistencyCheck(): boolean {
    for (let i = 0; i < this.cues.length; i++) {
      if (JSON.stringify(this.expanded.recall(i)) !== JSON.stringify(this.sparse.recall(i))) {
        return false;
      }
    }
    return true;
  }

  // ---- 导出 / 导入 ----
  exportProject(): Record<string, unknown> {
    const project = structuredClone(this.project);
    project.simTimeMs = Math.round(this.clock.nowMs);
    return {
      app: 'rehearsal-light-workbench',
      kind: 'project',
      version: 1,
      exportedAtReal: new Date().toISOString(),
      simTimeMs: project.simTimeMs,
      project,
      resolvedCues: resolveAll(this.cues, this.fixtures),
      transition: this.transition,
      baseOutput: this.baseOutput,
      currentOutput: this.currentOutput(),
      recallLog: this.recallLog,
      storageCost: { expanded: this.expanded.stats(), sparse: this.sparse.stats() },
      enginesConsistent: this.consistencyCheck(),
      dmx: this.exportDmx(),
    };
  }

  /** DMX 适配器快照：接线版本、确认代次、期望/接收槽、回执与载荷记账（随工程导出核对） */
  exportDmx(): Record<string, unknown> {
    const state = this.dmxState();
    const verify = this.dmx.verify(state);
    return {
      patch: structuredClone(this.dmx.patch),
      mode: this.dmx.mode,
      phase: this.dmx.getPhase(),
      senderGeneration: this.dmx.getGeneration(),
      confirmedGeneration: this.dmx.confirmedGeneration(),
      receiverPatchVersion: this.dmx.adapter.currentPatchVersion(),
      expectedUniverse: this.dmx.expectedUniverse(),
      receiverUniverse: this.dmx.adapter.snapshot(),
      verify,
      appliedHistory: this.dmx.adapter.appliedKinds(),
      receipts: structuredClone(this.dmx.adapter.receipts),
      wireAccounting: {
        messagesSent: this.dmx.messagesSent,
        fullFramesSent: this.dmx.fullFramesSent,
        rangeMessagesSent: this.dmx.rangeMessagesSent,
        channelPayloadBytes: this.dmx.channelPayloadTotal,
        headerBytes: this.dmx.headerTotal,
        wireBytes: this.dmx.wireTotal,
      },
    };
  }

  exportFrames(): Record<string, unknown> {
    return {
      app: 'rehearsal-light-workbench',
      kind: 'frames',
      version: 1,
      exportedAtReal: new Date().toISOString(),
      frameCount: this.frames.length,
      frames: this.frames,
    };
  }

  importProject(obj: unknown): void {
    const o = obj as { app?: string; project?: unknown; recallLog?: RecallEntry[] };
    if (!o || o.app !== 'rehearsal-light-workbench' || !o.project) {
      throw new Error('不是本工作台导出的工程 JSON');
    }
    this.recallLog = Array.isArray(o.recallLog) ? o.recallLog : [];
    this.recallSeq = this.recallLog.length;
    this.loadProject(deserializeProject(o.project), '导入工程');
  }
}
