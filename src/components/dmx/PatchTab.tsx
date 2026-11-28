import { useState } from 'react';
import { AttrWidth, DmxBinding, occupiedChannels, validatePatch } from '../../domain/dmx';
import { ATTRS, AttrKey } from '../../domain/types';
import { Workbench } from '../../domain/workbench';

interface Row {
  fixtureId: string;
  attr: AttrKey;
  channel: string;
  width: AttrWidth;
}

function toRows(bindings: DmxBinding[]): Row[] {
  return bindings.map((b) => ({ ...b, channel: String(b.channel) }));
}

/** 接线配置：编辑 1–512 槽分配，实时校验通道越界/属性重叠/重复，应用即提升接线版本 */
export function PatchTab({ wb }: { wb: Workbench }) {
  const link = wb.dmx;
  const [rows, setRows] = useState<Row[]>(() => toRows(link.patch.bindings));
  const [msg, setMsg] = useState('');

  const parsed: DmxBinding[] = rows.map((r) => ({
    fixtureId: r.fixtureId,
    attr: r.attr,
    channel: Number(r.channel),
    width: r.width,
  }));
  const issues = validatePatch(parsed);
  const issueKey = new Set(issues.map((i) => `${i.binding.fixtureId}.${i.binding.attr}`));

  const update = (idx: number, patch: Partial<Row>) => {
    setRows(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
    setMsg('');
  };

  const apply = () => {
    if (issues.length > 0) {
      setMsg(`存在 ${issues.length} 个接线问题，已拒绝改地址，请先修正。`);
      return;
    }
    const left = wb.dmxReplacePatch(parsed);
    if (left.length === 0) {
      setMsg(`已提升接线版本到 ${link.patch.version}；接收端待整帧再同步，旧版本在途报文晚到将被拒。`);
      setRows(toRows(link.patch.bindings));
    }
  };

  const addRow = () =>
    setRows([...rows, { fixtureId: wb.fixtures[0]?.id ?? 'F1', attr: 'b', channel: '18', width: 8 }]);

  const removeRow = (idx: number) => setRows(rows.filter((_, i) => i !== idx));

  const makeOverlap = () => {
    // 演示用：把第二行通道改成与第一行相同，触发属性重叠
    if (rows.length > 0) update(1 % rows.length, { channel: rows[0].channel });
  };
  const makeOutOfRange = () => {
    if (rows.length > 0) update(0, { channel: '512', width: 16 }); // 细槽 513 越界
  };

  return (
    <div>
      <div className="info">
        接线表（patch）决定每个属性占用哪些槽：8 位占 1 槽；16 位占相邻两槽，
        <b>先粗（MSB）后细（LSB）</b>，值 = 粗×256 + 细。应用修改会生成新接线版本，
        输出可按版本反查；通道越界或属性重叠时禁止应用、禁止发送。
      </div>
      <div className="row">
        <span className="tag on">当前生效接线 {link.patch.version}</span>
        <span className="dim">接收端接线 {link.adapter.currentPatchVersion() ?? '空（待同步）'}</span>
      </div>
      <table className="patch-table">
        <thead>
          <tr>
            <th>灯具</th>
            <th>属性</th>
            <th>起始通道(1–512)</th>
            <th>宽度</th>
            <th>占用槽</th>
            <th>校验</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, idx) => {
            const b = parsed[idx];
            const bad = issueKey.has(`${r.fixtureId}.${r.attr}`);
            return (
              <tr key={idx} className={bad ? 'row-bad' : ''}>
                <td>
                  <select value={r.fixtureId} onChange={(e) => update(idx, { fixtureId: e.target.value })}>
                    {wb.fixtures.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <select value={r.attr} onChange={(e) => update(idx, { attr: e.target.value as AttrKey })}>
                    {ATTRS.map((a) => (
                      <option key={a} value={a}>
                        {a === 'intensity' ? '亮度' : a.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input style={{ width: 80 }} value={r.channel} onChange={(e) => update(idx, { channel: e.target.value })} />
                </td>
                <td>
                  <select
                    value={r.width}
                    onChange={(e) => update(idx, { width: Number(e.target.value) as AttrWidth })}
                  >
                    <option value={8}>8 位（1 槽）</option>
                    <option value={16}>16 位（粗+细 2 槽）</option>
                  </select>
                </td>
                <td className="mono dim">
                  {Number.isInteger(Number(r.channel)) ? occupiedChannels(b).join(', ') : '—'}
                </td>
                <td>{bad ? <span className="error">✗ 见下</span> : <span className="ok">✓</span>}</td>
                <td>
                  <button onClick={() => removeRow(idx)}>删</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="row">
        <button onClick={addRow}>＋新增绑定</button>
        <button onClick={makeOverlap}>演示：制造属性重叠</button>
        <button onClick={makeOutOfRange}>演示：制造通道越界</button>
        <button className="primary" onClick={apply}>
          应用改地址（提升接线版本）
        </button>
      </div>

      {issues.length > 0 && (
        <div className="issue-box">
          <b className="error">接线校验未通过（{issues.length}）：</b>
          <ul>
            {issues.map((i, k) => (
              <li key={k} className="error">
                {i.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {msg && <p className={issues.length > 0 ? 'error' : 'ok'}>{msg}</p>}
      <p className="dim">
        应用后到「配置/期望/接收/确认」页点「旧接线报文晚到」，可看到接收端按接线版本拒绝；再点「整帧再同步」恢复。
      </p>
    </div>
  );
}
