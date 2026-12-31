import { useEffect, useRef, useState } from 'react';
import { recentWeek } from './model.js';
import type { ReportDay } from './hospital-report.js';
import type { hospitalReport } from './muse-data.js';

type Report = Awaited<ReturnType<typeof hospitalReport>>;
const weekdays = '日月火水木金土';
const shortDate = (date: string) => Number(date.slice(5, 7)) + '/' + Number(date.slice(8));
const number = (value: number | null) => value === null ? '—' : value.toLocaleString('ja-JP');
const weight = (kg: number | null) => kg === null ? '—' : kg.toFixed(2).replace(/0$/, '');

function Trend({ days, target }: { days: ReportDay[]; target: number }) {
  const max = Math.max(target, ...days.map(d => d.kcal ?? 0));
  const x = (i: number) => (i + 0.5) * 630 / days.length;
  const y = (kcal: number) => 75 - 62 * kcal / max;
  const points = days.flatMap((d, i) => {
    const kg = d.weights.at(-1)?.kg;
    return kg == null ? [] : [{ x: x(i), kg }];
  });
  const low = Math.min(...points.map(p => p.kg));
  const high = Math.max(...points.map(p => p.kg));
  const wy = (kg: number) => low === high ? 40 : 63 - 46 * (kg - low) / (high - low);
  return <figure className="hospital-chart">
    <figcaption><span>■ 食事合計（kcal）</span>　┄ 目標 {number(target)}
      {points.length > 0 && <strong>　● 体重（kg）</strong>}</figcaption>
    <svg viewBox="0 0 630 93" role="img" aria-label="日別の食事合計と最終測定体重">
      <path d="M0 75H630" stroke="#abb5c0" />
      {days.map((d, i) => <g key={d.date}>
        {d.kcal !== null && <rect x={x(i) - 16} y={y(d.kcal)} width="32" height={75 - y(d.kcal)}
          fill={d.partial ? '#bec6ce' : '#9dc7d7'} rx="2" />}
        <text x={x(i)} y="90">{shortDate(d.date)}</text>
      </g>)}
      <path d={'M0 ' + y(target) + 'H630'} stroke="#456378" strokeDasharray="5 4" />
      {points.length > 1 && <polyline points={points.map(p => p.x + ',' + wy(p.kg)).join(' ')} fill="none" stroke="#82407c" strokeWidth="2" />}
      {points.map(p => <g key={p.x}>
        <circle cx={p.x} cy={wy(p.kg)} fill="#82407c" r="3" />
        <text x={p.x} y={wy(p.kg) - 6} fill="#703368">{weight(p.kg)}</text>
      </g>)}
    </svg>
  </figure>;
}

function DayRow({ day }: { day: ReportDay }) {
  const { date, kcal, difference, partial, meals, exercise, weights } = day;
  return <div className="hospital-day">
    <div className="hospital-total">
      <b>{shortDate(date)}（{weekdays[new Date(date).getUTCDay()]}）</b>
      {kcal !== null && <strong>{number(kcal)} kcal</strong>}
      {partial ? <small>推定値に欠けあり</small> : difference !== null &&
        <small>目標差 {difference > 0 ? '+' : ''}{number(difference)}</small>}
      {weights.map((item, i) => <div key={i} className="hospital-weight"><small>{item.time}</small> {weight(item.kg)} kg</div>)}
    </div>
    <div className="hospital-meals">
      {meals.length === 0 && <small>記録なし</small>}
      {meals.map((item, i) => <div key={i} className="hospital-entry">
        <small>{item.time}</small><span>{item.title || '食事（要約なし）'}</span><b>{number(item.kcal)}</b>
      </div>)}
    </div>
    <div className="hospital-exercise">
      {exercise.length === 0 && <small>記録なし</small>}
      {exercise.map((item, i) => <div key={i} className="hospital-entry">
        <small>{item.time}</small><span>{item.title || '運動'} · {number(item.minutes)}分</span><b>{number(item.kcal)}</b>
      </div>)}
    </div>
  </div>;
}

function Sheet({ report, days, index }: { report: Report; days: ReportDay[]; index: number }) {
  const { meals, target, from, to, timezone, cutoff } = report;
  return <article className="hospital-sheet">
    <div className="hospital-heading">
      <h1>食事・運動レポート</h1>
      <b>{days[0]!.date} ～ {days.at(-1)!.date}　{index + 1} / {report.pages.length}</b>
    </div>
    <div className="hospital-summary">
      <div>期間平均 <strong>{number(meals.averageKcal)} kcal</strong></div>
      <div>記録日数 <strong>{meals.recordedDays}日</strong></div>
      <div>目標内 <strong>{meals.targetDays}日</strong></div>
      <div>日次祝福 <strong>{meals.achievedDays}日</strong></div>
    </div>
    <small>集計期間 {from} ～ {to}　平均は推定値のある {meals.recordedDays}日が分母。目標は1日 {number(target)} kcal。</small>
    <Trend days={days} target={target} />
    <div className="hospital-labels"><b>日付・食事合計・体重</b><b>食事（推定 kcal）</b><b>運動（推定消費 kcal）</b></div>
    {days.map(day => <DayRow key={day.date} day={day} />)}
    <footer>食事は {cutoff} から翌日の同時刻まで。運動・体重は暦日。{timezone}　差は食事合計 − 目標。— は不明。
      {days.some(day => day.partial) && <div>推定値に欠けがある日は、分かる分だけを合計・平均に含め、目標内の日数からは除きます。</div>}
    </footer>
  </article>;
}

export function HospitalReport({ zone, close, expired }: { zone: string; close: () => void; expired: () => void }) {
  const [period, setPeriod] = useState(() => recentWeek(Date.now(), zone));
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  const invalid = !period.start || !period.end || period.start > period.end || Date.parse(period.end) - Date.parse(period.start) >= 92 * 86400000;
  const onExpired = useRef(expired);
  onExpired.current = expired;
  useEffect(() => {
    window.scrollTo(0, 0);
    const original = document.title;
    return () => { document.title = original; };
  }, []);
  useEffect(() => {
    setReport(undefined);
    setError('');
    if (invalid) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ from: period.start, to: period.end });
    void fetch('/api/hospital-report?' + query, { headers: { 'X-Theia': '1' }, cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (response.status === 401) return onExpired.current();
        if (!response.ok) throw new Error();
        const data: Report = await response.json();
        if (controller.signal.aborted) return;
        document.title = 'hospital-report-' + data.from + '_' + data.to;
        setReport(data);
      }).catch(() => { if (!controller.signal.aborted) setError('取得できませんでした。期間を確認して再読み込みしてください。'); });
    return () => controller.abort();
  }, [period, invalid]);
  return <main className="hospital">
    <div className="hospital-controls">
      <div className="row"><h1>病院レポート</h1><button onClick={close}>記録に戻る</button></div>
      <div className="hospital-dates">
        <label>開始日<input type="date" value={period.start} onChange={e => setPeriod({ ...period, start: e.target.value })} /></label>
        <label>終了日<input type="date" value={period.end} onChange={e => setPeriod({ ...period, end: e.target.value })} /></label>
        <button className="primary" disabled={!report || invalid} onClick={() => window.print()}>印刷・PDF保存</button>
      </div>
      <p className="hint">最大92日。8日以上は月曜始まりで分割します。印刷時はA4縦、倍率100%、ヘッダーとフッターなしを選んでください。</p>
      {invalid || error ? <p role="alert">{error || '開始日から終了日までを92日以内で指定してください。'}</p> :
        !report && <p role="status">読み込み中…</p>}
    </div>
    {report?.pages.map((days, i) => <Sheet key={days[0]!.date} report={report} index={i} days={days} />)}
  </main>;
}
