import { useState } from 'react';
import { BenchmarkReport } from '../../domain/dmxLink';
import { PROTOCOL_HEADER_BYTES } from '../../domain/dmx';
import { Workbench } from '../../domain/workbench';

/** 压测对账：连续 100 次仅改单一 16 位属性；整帧 51200 / 区间 200，另计首次 512 与协议头 */
export function BenchmarkTab({ wb }: { wb: Workbench }) {
  const [full, setFull] = useState<BenchmarkReport | null>(null);
  const [range, setRange] = useState<BenchmarkReport | null>(null);

  const run = () => {
    try {
      setFull(wb.dmxBenchmark('full'));
      setRange(wb.dmxBenchmark('range'));
    } catch (e) {
      setFull(null);
      setRange(null);
      window.alert(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div>
      <div className="info">
        在<b>独立的临时链路</b>上压测（不影响监视页当前状态）：先做一次整帧同步（512 字节），
        再连续 100 次只改同一个 16 位属性。整帧每次发完整 512 字节（自包含、重复未变槽）；
        区间只发该属性粗细 2 槽。协议头固定 {PROTOCOL_HEADER_BYTES} 字节/笔，<b>另计</b>，
        通道载荷 ≠ 总报文。
      </div>
      <div className="row">
        <button className="primary" onClick={run}>
          运行 100 次压测（两种模式）
        </button>
      </div>

      {full && range && (
        <table className="bench-table">
          <thead>
            <tr>
              <th>记账项</th>
              <th>整帧模式</th>
              <th>区间模式</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>更新次数</td>
              <td className="mono">{full.iterations}</td>
              <td className="mono">{range.iterations}</td>
            </tr>
            <tr>
              <td>首次整帧同步通道载荷</td>
              <td className="mono">{full.initialSyncPayload} B</td>
              <td className="mono">{range.initialSyncPayload} B</td>
            </tr>
            <tr>
              <td>100 次更新通道载荷</td>
              <td className="mono">
                <b>{full.updatePayloadBytes}</b> B（100×512 = 51200）
              </td>
              <td className="mono">
                <b>{range.updatePayloadBytes}</b> B（100×2 = 200）
              </td>
            </tr>
            <tr>
              <td>100 次更新的协议头（{PROTOCOL_HEADER_BYTES}B/笔，另计）</td>
              <td className="mono">{full.updateHeaderBytes} B</td>
              <td className="mono">{range.updateHeaderBytes} B</td>
            </tr>
            <tr>
              <td>100 次更新总报文（载荷+头）</td>
              <td className="mono">{full.updateWireBytes} B</td>
              <td className="mono">{range.updateWireBytes} B</td>
            </tr>
            <tr>
              <td>含首次同步的通道载荷合计</td>
              <td className="mono">{full.totalPayloadBytes} B（512+51200）</td>
              <td className="mono">{range.totalPayloadBytes} B（512+200）</td>
            </tr>
            <tr>
              <td>含首次同步的总报文合计</td>
              <td className="mono">{full.totalWireBytes} B</td>
              <td className="mono">{range.totalWireBytes} B</td>
            </tr>
          </tbody>
        </table>
      )}

      {full && range && (
        <div className="issue-box">
          <b className="ok">断言核对（页面与单元测试一致）：</b>
          <ul>
            <li className={full.updatePayloadBytes === 51200 ? 'ok' : 'error'}>
              整帧 100 次通道载荷 = 51200：{full.updatePayloadBytes === 51200 ? '✓' : '✗'}
            </li>
            <li className={range.updatePayloadBytes === 200 ? 'ok' : 'error'}>
              区间 100 次通道载荷 = 200：{range.updatePayloadBytes === 200 ? '✓' : '✗'}
            </li>
            <li className="dim">
              两者都另有首次 512 字节同步与每笔 {PROTOCOL_HEADER_BYTES} 字节协议头；
              总报文（wire）始终大于通道载荷（payload）。
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}
