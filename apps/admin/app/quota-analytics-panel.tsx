type Summary={requests:number;observed:number;average5h:number|null;average7d:number|null};
export type QuotaAnalyticsRow={model:string;effort:string;day:Summary;rolling10:{windows:number;average5h:number|null;average7d:number|null};recent10:Summary};
const value=(n:number|null)=>n===null?'—':`${n.toFixed(3)}%`;
const depth=(s:string)=>({low:'Light',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max'} as Record<string,string>)[s]??s;
export function QuotaAnalyticsPanel({rows}:{rows:QuotaAnalyticsRow[]}) {
  return <div className="quota-analytics"><h3>按模型与推理深度估算单次额度消耗</h3><p className="hint">单位为账号额度百分点/请求。相邻成功采样在同一充值周期内，且期间请求的模型与深度一致时，才分摊额度变化。整数百分比与上游延迟会造成估算误差；无有效样本显示“—”。</p>
    <div className="table-wrap"><table><thead><tr><th>模型 / 深度</th><th>范围</th><th>请求 / 有效样本</th><th>5 小时额度均值</th><th>7 天额度均值</th></tr></thead><tbody>{rows.flatMap(row=>[
      <tr key={`${row.model}-${row.effort}-day`}><td rowSpan={3}><strong>{row.model}</strong><br/>{depth(row.effort)}</td><td>最近 1 天</td><td>{row.day.requests} / {row.day.observed}</td><td>{value(row.day.average5h)}</td><td>{value(row.day.average7d)}</td></tr>,
      <tr key={`${row.model}-${row.effort}-rolling`}><td>滚动 10 请求窗口均值</td><td>{row.rolling10.windows} 个窗口</td><td>{value(row.rolling10.average5h)}</td><td>{value(row.rolling10.average7d)}</td></tr>,
      <tr key={`${row.model}-${row.effort}-recent`}><td>最近 10 个请求</td><td>{row.recent10.requests} / {row.recent10.observed}</td><td>{value(row.recent10.average5h)}</td><td>{value(row.recent10.average7d)}</td></tr>
    ])}</tbody></table>{rows.length===0&&<p className="empty">暂无可统计的已完成请求。</p>}</div></div>;
}
