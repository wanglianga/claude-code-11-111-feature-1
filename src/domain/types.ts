/** 每灯 4 个独立整数属性：亮度 0–100，RGB 各 0–255，初始均为 0 */
export type AttrKey = 'intensity' | 'r' | 'g' | 'b';
export const ATTRS: readonly AttrKey[] = ['intensity', 'r', 'g', 'b'] as const;
export const ATTR_LABEL: Record<AttrKey, string> = { intensity: '亮度', r: 'R', g: 'G', b: 'B' };
export const ATTR_MAX: Record<AttrKey, number> = { intensity: 100, r: 255, g: 255, b: 255 };

export interface FixtureState {
  intensity: number;
  r: number;
  g: number;
  b: number;
}

export function zeroState(): FixtureState {
  return { intensity: 0, r: 0, g: 0, b: 0 };
}

/** 虚构灯具（不连接真实设备）；x 为舞台横向位置 0–1 */
export interface Fixture {
  id: string;
  name: string;
  model: string;
  x: number;
}

/** 提示只写改动：fixtureId -> 部分属性；缺省 = 继承最近明确值；显式 0 = 关闭/清除 */
export type CueChanges = Record<string, Partial<Record<AttrKey, number>>>;

export interface Cue {
  id: string;
  name: string;
  /** 调用时的渐变时长（毫秒），0 = 瞬时跳转 */
  fadeMs: number;
  changes: CueChanges;
}

/** 每个属性值的继承来源：初始 0，或某条提示的显式设置 */
export type AttrSource =
  | { kind: 'initial' }
  | { kind: 'cue'; cueId: string; cueIndex: number; cueName: string };

/** 一条提示的完整解析结果（任意跳转的目标必须等于从初始逐条应用所得） */
export interface ResolvedCue {
  cueIndex: number;
  cueId: string;
  cueName: string;
  state: Record<string, FixtureState>;
  sources: Record<string, Record<AttrKey, AttrSource>>;
}

export type EngineKind = 'expanded' | 'sparse';

export interface Project {
  id: string;
  name: string;
  fixtures: Fixture[];
  cues: Cue[];
  engineKind: EngineKind;
  /** 总控 0–1，只缩放最终亮度 */
  master: number;
  simTimeMs: number;
}
