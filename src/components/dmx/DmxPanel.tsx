import { useState } from 'react';
import { Workbench } from '../../domain/workbench';
import { BenchmarkTab } from './BenchmarkTab';
import { EncodeTab } from './EncodeTab';
import { MonitorTab } from './MonitorTab';
import { PatchTab } from './PatchTab';

type DmxTabKey = 'monitor' | 'patch' | 'encode' | 'benchmark';

/** 本地虚拟 DMX 适配器：512 槽、带回执、整帧/区间双提交、代次基线与接线版本核对 */
export function DmxPanel({ wb }: { wb: Workbench }) {
  const [tab, setTab] = useState<DmxTabKey>('monitor');
  const tabs: Array<[DmxTabKey, string]> = [
    ['monitor', '配置/期望/接收/确认'],
    ['patch', '接线配置'],
    ['encode', '编码测试页'],
    ['benchmark', '压测对账'],
  ];
  return (
    <div>
      <div className="tabs">
        {tabs.map(([k, label]) => (
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'monitor' && <MonitorTab wb={wb} />}
      {tab === 'patch' && <PatchTab wb={wb} />}
      {tab === 'encode' && <EncodeTab />}
      {tab === 'benchmark' && <BenchmarkTab wb={wb} />}
    </div>
  );
}

export function hex2(n: number): string {
  return n.toString(16).padStart(2, '0').toUpperCase();
}
