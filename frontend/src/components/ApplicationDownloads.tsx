import { useEffect, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Alert, Button, Card, Space, Spin, Typography, theme } from 'antd';
import { LeftOutlined, RightOutlined } from '@ant-design/icons';
import { applicationError, applicationPath, type ApplicationDownloadHistory, type DownloadDay } from '../api/applications';
import { api } from '../api/client';
import DownloadCount from './DownloadCount';

const shortDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const fullDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeZone: 'UTC' });
const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const number = new Intl.NumberFormat('ru-RU');

function shiftMonth(month: string, offset: number) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

function DailyLine({ days }: { days: DownloadDay[] }) {
  const { token } = theme.useToken();
  const last = days.length - 1;
  const [selectedIndex, setIndex] = useState(last);
  const index = Math.min(selectedIndex, last);
  const selected = days[index];
  if (!selected) return null;
  const peak = Math.max(1, ...days.map(day => day.download_count));
  const step = Math.ceil(peak / 4);
  const intervals = Math.ceil(peak / step);
  const ceiling = step * intervals;
  const ticks = Array.from({ length: intervals + 1 }, (_, i) => ceiling - i * step);
  const x = (i: number) => last === 0 ? 50 : i / last * 100;
  const y = (count: number) => (1 - count / ceiling) * 100;
  const points = days.map((day, i) => `${x(i)},${y(day.download_count)}`).join(' ');
  const middleLabel = last >= 4 ? Math.round(last / 2) : -1;
  const selectedLabel = `${fullDate.format(new Date(selected.date))} · Скачиваний за день — ${number.format(selected.download_count)}`;

  function selectAt(event: PointerEvent<SVGSVGElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width) setIndex(Math.max(0, Math.min(last, Math.round((event.clientX - left) / width * last))));
  }
  function selectWithKeyboard(event: KeyboardEvent<SVGSVGElement>) {
    const positions: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowDown: index - 1, ArrowUp: index + 1, Home: 0, End: last };
    const next = positions[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setIndex(Math.max(0, Math.min(last, next)));
  }

  return <figure className="download-chart">
    <div className="download-chart-grid">
      <div className="download-chart-scale" aria-hidden="true">
        {ticks.map(value => <span key={value}>{number.format(value)}</span>)}
      </div>
      <svg className="download-chart-plot" role="slider" tabIndex={0} aria-label="Дата на графике скачиваний"
        aria-valuemin={1} aria-valuemax={days.length} aria-valuenow={index + 1} aria-valuetext={selectedLabel}
        onPointerMove={selectAt} onPointerDown={selectAt} onKeyDown={selectWithKeyboard}>
        {ticks.map(value => <line key={value} x1="0" x2="100%" y1={`${y(value)}%`} y2={`${y(value)}%`} stroke={token.colorBorderSecondary} />)}
        <line x1={`${x(index)}%`} x2={`${x(index)}%`} y1="0" y2="100%" stroke={token.colorBorder} strokeDasharray="3 4" />
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" overflow="visible">
          <polyline points={points} fill="none" stroke={token.colorPrimary} strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <circle cx={`${x(index)}%`} cy={`${y(selected.download_count)}%`} r="4.5" fill={token.colorPrimary} stroke={token.colorBgContainer} strokeWidth="2" />
      </svg>
      <div className="download-chart-dates" aria-hidden="true">
        {days.map((day, i) => (i === 0 || i === middleLabel || i === last) &&
          <span key={day.date} style={{ left: `${x(i)}%` }}>{shortDate.format(new Date(day.date))}</span>)}
      </div>
    </div>
    <figcaption>{selectedLabel}</figcaption>
  </figure>;
}

export default function ApplicationDownloads({ id, total }: { id: string; total: number }) {
  const [month, setMonth] = useState('');
  const [history, setHistory] = useState<ApplicationDownloadHistory>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const path = `${applicationPath(id)}/download-history${month ? `?month=${month}` : ''}`;
    api<ApplicationDownloadHistory>(path, 'GET', undefined, controller.signal).then(
      result => { if (!controller.signal.aborted) { setHistory(result); setLoading(false); } },
      cause => { if (!controller.signal.aborted) { setError(applicationError(cause)); setLoading(false); } },
    );
    return () => controller.abort();
  }, [id, month, attempt]);

  const visibleMonth = month || history?.today.slice(0, 7);
  return <Card title="Скачивания по дням" className="application-downloads">
    <div className="download-history-toolbar">
      <div className="download-history-total"><strong><DownloadCount count={history?.total ?? total} /></strong><Typography.Text type="secondary">за всё время</Typography.Text></div>
      {history && visibleMonth && <Space className="download-history-month">
        <Button size="small" aria-label="Предыдущий месяц" icon={<LeftOutlined />}
          disabled={visibleMonth <= history.tracking_since.slice(0, 7)} onClick={() => setMonth(shiftMonth(visibleMonth, -1))} />
        <span>{monthName.format(new Date(`${visibleMonth}-01`))}</span>
        <Button size="small" aria-label="Следующий месяц" icon={<RightOutlined />}
          disabled={visibleMonth >= history.today.slice(0, 7)} onClick={() => setMonth(shiftMonth(visibleMonth, 1))} />
      </Space>}
    </div>
    {loading ? <div className="catalog-loading" role="status"><Spin /> Загружаем график…</div>
      : error ? <Alert type="error" showIcon title="Не удалось загрузить график" description={error}
          action={<Button size="small" onClick={() => setAttempt(value => value + 1)}>Повторить</Button>} />
      : history && <>
        {history.days.length ? <DailyLine key={visibleMonth} days={history.days} /> : <Typography.Paragraph>За этот месяц данных пока нет.</Typography.Paragraph>}
        <Typography.Text type="secondary">Учёт по дням с {fullDate.format(new Date(history.tracking_since))} (UTC).</Typography.Text>
      </>}
  </Card>;
}
