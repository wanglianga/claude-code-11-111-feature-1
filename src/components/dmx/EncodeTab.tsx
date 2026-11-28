import { useState } from 'react';
import { encodeIntensity, encodeRawWord } from '../../domain/dmx';
import { hex2 } from './DmxPanel';

interface RawResult {
  input: string;
  coarse: number;
  fine: number;
  word: number;
}
interface LevelResult {
  logical: number;
  word: number;
  coarse: number;
  fine: number;
}

/**
 * 编码测试页：两个入口严格分开。
 * - 调光入口：只收 0–100 逻辑亮度，按 /100×65535 非负四舍五入后编码。
 * - 原始字入口：只收 0–65535 整数，直接拆字节，不缩放、也不显示任何提示亮度。
 */
export function EncodeTab() {
  const [levelText, setLevelText] = useState('50');
  const [levelErr, setLevelErr] = useState('');
  const [levelRes, setLevelRes] = useState<LevelResult | null>(() => encodeIntensity(50));

  const [rawText, setRawText] = useState('256');
  const [rawErr, setRawErr] = useState('');
  const [rawRes, setRawRes] = useState<RawResult | null>(() => {
    const { coarse, fine } = encodeRawWord(256);
    return { input: '256', word: 256, coarse, fine };
  });

  const runLevel = () => {
    const n = Number(levelText);
    if (levelText.trim() === '' || !Number.isFinite(n) || n < 0 || n > 100) {
      setLevelErr(`调光入口只收 0–100 逻辑亮度，收到「${levelText}」`);
      setLevelRes(null);
      return;
    }
    setLevelErr('');
    setLevelRes(encodeIntensity(n));
  };

  const runRaw = () => {
    const t = rawText.trim();
    const n = Number(t);
    // 整数校验在前：非整数（含小数、空、NaN）一律拒绝，不进行任何缩放
    if (t === '' || !Number.isFinite(n) || !Number.isInteger(n)) {
      setRawErr(`编码测试页只收整数，收到「${rawText}」`);
      setRawRes(null);
      return;
    }
    if (n < 0 || n > 65535) {
      setRawErr(`编码测试页只收 0–65535 整数，收到 ${n}`);
      setRawRes(null);
      return;
    }
    setRawErr('');
    const { coarse, fine } = encodeRawWord(n);
    setRawRes({ input: t, word: n, coarse, fine });
  };

  return (
    <div>
      <div className="info">
        两个入口的输入域不同、互不通用：255 与 256 是<b>编码测试页</b>的原始字，
        只能用来检编码（00FF / 0100），<b>不能</b>当作 0–100 逻辑亮度送进调光入口。
      </div>

      <div className="encode-grid">
        <div className="encode-card">
          <h4>① 正常调光入口（0–100 逻辑亮度）</h4>
          <p className="dim">公式：round(亮度 / 100 × 65535)，再拆先粗后细。</p>
          <div className="row">
            <input style={{ width: 120 }} value={levelText} onChange={(e) => setLevelText(e.target.value)} />
            <button className="primary" onClick={runLevel}>
              编码
            </button>
          </div>
          {levelErr && <p className="error">{levelErr}</p>}
          {levelRes && (
            <table className="encode-out">
              <tbody>
                <tr>
                  <td>逻辑亮度</td>
                  <td className="mono">{levelRes.logical} / 100</td>
                </tr>
                <tr>
                  <td>16 位值（四舍五入）</td>
                  <td className="mono">{levelRes.word}</td>
                </tr>
                <tr>
                  <td>粗槽(MSB)</td>
                  <td className="mono">{hex2(levelRes.coarse)} ({levelRes.coarse})</td>
                </tr>
                <tr>
                  <td>细槽(LSB)</td>
                  <td className="mono">{hex2(levelRes.fine)} ({levelRes.fine})</td>
                </tr>
                <tr>
                  <td>校验 粗×256+细</td>
                  <td className="mono">{levelRes.coarse * 256 + levelRes.fine}</td>
                </tr>
              </tbody>
            </table>
          )}
        </div>

        <div className="encode-card">
          <h4>② 编码测试页（0–65535 整数，直接拆字节）</h4>
          <p className="dim">不缩放、不换算、不显示任何提示亮度；非整数与越界均拒绝。</p>
          <div className="row">
            <input style={{ width: 120 }} value={rawText} onChange={(e) => setRawText(e.target.value)} />
            <button className="primary" onClick={runRaw}>
              拆字节
            </button>
          </div>
          {rawErr && <p className="error">{rawErr}</p>}
          {rawRes && (
            <table className="encode-out">
              <tbody>
                <tr>
                  <td>原始整数</td>
                  <td className="mono">{rawRes.word}</td>
                </tr>
                <tr>
                  <td>粗槽(MSB)</td>
                  <td className="mono">{hex2(rawRes.coarse)} ({rawRes.coarse})</td>
                </tr>
                <tr>
                  <td>细槽(LSB)</td>
                  <td className="mono">{hex2(rawRes.fine)} ({rawRes.fine})</td>
                </tr>
                <tr>
                  <td>校验 粗×256+细</td>
                  <td className="mono">{rawRes.coarse * 256 + rawRes.fine}</td>
                </tr>
              </tbody>
            </table>
          )}
        </div>
      </div>

      <h4>题目固定样例核对</h4>
      <table className="encode-samples">
        <thead>
          <tr>
            <th>输入（原始字，仅测试页）</th>
            <th>粗(MSB)</th>
            <th>细(LSB)</th>
            <th>字节序列</th>
            <th>能否当逻辑亮度</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="mono">255</td>
            <td className="mono">{hex2(0)}</td>
            <td className="mono">{hex2(255)}</td>
            <td className="mono">00 FF</td>
            <td className="error">否（超 0–100，调光入口拒绝）</td>
          </tr>
          <tr>
            <td className="mono">256</td>
            <td className="mono">{hex2(1)}</td>
            <td className="mono">{hex2(0)}</td>
            <td className="mono">01 00</td>
            <td className="error">否（超 0–100，调光入口拒绝）</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
