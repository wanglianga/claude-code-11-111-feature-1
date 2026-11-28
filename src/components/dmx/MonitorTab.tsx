import { useState } from 'react';
import { hex2 } from './DmxPanel';
import { Workbench } from '../../domain/workbench';

const PHASE_LABEL: Record<string, string> = {
  idle: 'idle·未发送',
  synced: 'synced·已确认到位',
  'pending-resync': 'pending-resync·待整帧再同步',
};

/** 四栏并排：配置 / 期望 / 接收 / 确认；并提供发送、故障注入、回执与通道反查 */
export function MonitorTab({ wb }: { wb: Workbench }) {
  const link = wb.dmx;
  const state = wb.dmxState();
  const slots = link.expectedSlots(state);
  const received = link.adapter.snapshot();
  const verify = wb.dmxVerify();
  const [lookup, setLookup] = useState('');
  const [lookupResult, setLookupResult] = useState('');
  const [genText, setGenText] = useState('');
  const [genResult, setGenResult] = useState('');

  const assignedCount = slots.length;
  const unassigned = 512 - assignedCount;

  const doLookup = () => {
    const ch = Number(lookup);
    if (!Number.isInteger(ch) || ch < 1 || ch > 512) {
      setLookupResult('请输入 1–512 的整数通道号');
      return;
    }
    const b = link.reverseLookup(ch);
    setLookupResult(
      b
        ? `通道 ${ch} → ${b.fixtureId}.${b.attr}（${b.width} 位，起槽 ${b.channel}）· 接线 ${link.patch.version}`
        : `通道 ${ch} 在 ${link.patch.version} 上未分配（恒为 0）`,
    );
  };

  const doGenQuery = () => {
    const g = Number(genText);
    if (!Number.isInteger(g) || g < 0) {
      setGenResult('请输入非负整数代次');
      return;
    }
    const u = link.adapter.universeAt(g);
    if (!u) {
      setGenResult(`代次 ${g} 未在接收端应用过（可应用代次见下）`);
      return;
    }
    const nonzero = u.map((v, i) => (v ? `槽${i + 1}=${hex2(v)}` : '')).filter(Boolean).join(' ');
    setGenResult(`代次 ${g} 已应用宇宙（非零槽）：${nonzero || '全 0'}`);
  };

  return (
    <div>
      <div className="info">
        本地虚拟适配器：发送端把舞台逻辑输出编码进 <b>1–512</b> 槽（每槽 0–255，未分配槽为 0），
        接收端原子提交并给回执。<b>发出 ≠ 应用</b>：只有「确认」栏逐槽一致且代次同步，才算灯具到位。
      </div>

      <div className="row between">
        <div className="row">
          <span className="dim">提交模式</span>
          <button className={link.mode === 'full' ? 'on' : ''} onClick={() => wb.dmxSetMode('full')}>
            整帧（每次 512 字节）
          </button>
          <button className={link.mode === 'range' ? 'on' : ''} onClick={() => wb.dmxSetMode('range')}>
            区间（相对已确认代次）
          </button>
        </div>
        <span className={`tag ${verify.ok ? 'on' : 'dirty'}`}>{PHASE_LABEL[link.getPhase()]}</span>
      </div>

      <div className="row">
        <span className="mono dim">
          发送代次 {link.getGeneration()} ｜ 已确认代次 {link.confirmedGeneration() ?? '空'} ｜ 接线{' '}
          {link.patch.version} ｜ 接收端接线 {link.adapter.currentPatchVersion() ?? '空'}
        </span>
      </div>

      <div className="row">
        <button className="primary" onClick={() => wb.dmxPush()}>
          发送当前舞台输出
        </button>
        <button onClick={() => wb.dmxResync()}>整帧再同步</button>
        <button onClick={() => wb.dmxPushRangeRaw()} title="失步时照发区间，观察接收端拒绝并要求整帧">
          强制发区间
        </button>
        <button onClick={() => wb.dmxResendLast()}>重复提交上一笔</button>
      </div>
      <div className="row">
        <span className="dim">故障注入：</span>
        <button onClick={() => wb.dmxArmDrop()}>故意丢下一次更新</button>
        <button onClick={() => wb.dmxArmDuplicate()}>下一次重复提交</button>
        <button onClick={() => wb.dmxRestartReceiver()}>接收端重启清空</button>
        <button
          onClick={() => {
            try {
              wb.dmxLateOldPatch();
            } catch (e) {
              window.alert(e instanceof Error ? e.message : String(e));
            }
          }}
          title="改地址后（见接线配置页）让旧接线版本在途报文晚到"
        >
          旧接线报文晚到
        </button>
      </div>

      <div className="row">
        <span className={verify.ok ? 'ok' : 'error'}>
          {verify.ok
            ? '✓ 期望与接收逐槽一致、代次同步：灯具确已到位'
            : `✗ 尚未到位（synced=${verify.synced}，不一致槽 ${verify.mismatches.length} 个）——失步时明确待同步，不假称到位`}
        </span>
      </div>

      <div className="row">
        <input
          style={{ width: 110 }}
          value={lookup}
          placeholder="通道号 1-512"
          onChange={(e) => setLookup(e.target.value)}
        />
        <button onClick={doLookup}>通道反查接线</button>
        <span className="dim">{lookupResult}</span>
      </div>

      <div className="row">
        <input
          style={{ width: 110 }}
          value={genText}
          placeholder="代次"
          onChange={(e) => setGenText(e.target.value)}
        />
        <button onClick={doGenQuery}>按代次查已应用</button>
        <span className="dim">
          已应用代次：
          {link.adapter.appliedKinds().map((k) => `${k.generation}(${k.kind})`).join('、') || '无'}
        </span>
      </div>
      {genResult && <div className="dim mono" style={{ wordBreak: 'break-all' }}>{genResult}</div>}

      <table className="dmx-four">
        <thead>
          <tr>
            <th>① 配置（接线）</th>
            <th>② 期望（发送编码）</th>
            <th>③ 接收（实槽）</th>
            <th>④ 确认</th>
          </tr>
        </thead>
        <tbody>
          {slots.map((s) => {
            const recv = received[s.channel - 1];
            const match = recv === s.value;
            return (
              <tr key={`${s.fixtureId}.${s.attr}.${s.channel}`}>
                <td className="cfg">
                  <b>{s.fixtureId}</b>·{attrName(s.attr)}
                  <span className="dim">
                    {' '}
                    槽{s.channel} {s.width}位·{roleName(s.role)}
                  </span>
                </td>
                <td className="mono">
                  {hex2(s.value)}
                  <span className="dim"> ({s.value})</span>
                  <div className="dim">逻辑 {s.logical}</div>
                </td>
                <td className="mono">
                  {hex2(recv)}
                  <span className="dim"> ({recv})</span>
                </td>
                <td>
                  {match ? (
                    <span className="ok">✓ 一致</span>
                  ) : (
                    <span className="error">✗ 期望 {hex2(s.value)} ≠ 接收 {hex2(recv)}</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="dim">
        已分配 {assignedCount} 槽（8 位各 1 槽、16 位各粗细 2 槽），其余 {unassigned} 槽未分配、恒为 0。
        16 位属性两槽同一代次原子提交，观察页读不到粗细中间值。
      </p>

      <h4>回执与事件日志（最近 15 条，发出 ≠ 应用）</h4>
      <div className="dmx-log">
        {[...link.events].reverse().slice(0, 15).map((e) => (
          <div key={e.seq} className="log-row">
            <span className="mono dim">#{e.seq}</span>
            <span className="mono">{e.mode}</span>
            <span className="mono">
              gen {e.generation ?? '—'}
              {e.baseGeneration !== null ? ` / base ${e.baseGeneration}` : ''}
            </span>
            <span className={e.status === 'applied' ? 'ok' : e.status === 'dropped' || e.status === 'fault' || e.status === 'rejected' ? 'error' : ''}>
              {e.status}
            </span>
            <span className="dim">
              载荷 {e.payloadBytes}B{e.payloadBytes > 0 ? ` + 头 ${e.headerBytes}B = ${e.wireBytes}B` : ''}
            </span>
            <span className="dim">{e.note}</span>
          </div>
        ))}
        {link.events.length === 0 && <p className="dim">尚无事件。</p>}
      </div>

      <h4>接收端原始回执（含拒绝/重复/过期，可按代次反查）</h4>
      <table className="dmx-receipts">
        <thead>
          <tr>
            <th>#</th>
            <th>类型</th>
            <th>状态</th>
            <th>代次/基线</th>
            <th>接线(报文→接收)</th>
            <th>载荷/总报文</th>
            <th>确认代次</th>
          </tr>
        </thead>
        <tbody>
          {[...link.adapter.receipts].reverse().slice(0, 15).map((r) => (
            <tr key={r.seq}>
              <td>{r.seq}</td>
              <td>{r.messageKind}</td>
              <td className={r.status === 'applied' ? 'ok' : r.status === 'rejected' ? 'error' : ''}>
                {r.status}
                {r.reason ? `·${r.reason}` : ''}
                {r.resyncRequired ? '·要求整帧' : ''}
              </td>
              <td className="mono">
                {r.generation}
                {r.baseGeneration !== null ? ` / ${r.baseGeneration}` : ''}
              </td>
              <td className="mono dim">
                {r.messagePatchVersion}→{r.receiverPatchVersion ?? '空'}
              </td>
              <td className="mono dim">
                {r.channelPayloadBytes} / {r.wireBytes}
              </td>
              <td>{r.appliedGeneration ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function attrName(a: string): string {
  return a === 'intensity' ? '亮度' : a.toUpperCase();
}
function roleName(r: string): string {
  return r === 'coarse' ? '粗(MSB)' : r === 'fine' ? '细(LSB)' : '单槽';
}
