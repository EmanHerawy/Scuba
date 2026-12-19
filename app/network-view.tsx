import { networkInterval } from './network-data'
import type { NetworkSample } from './network-data'
import './network-view.css'

function bytes(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value < 0) return 'Unavailable'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let n = value, i = 0
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++ }
  return n.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[i]
}
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function NetworkView({ mode, networks, samples, status, collecting }: {
  mode?: string | null; networks?: string[] | null; samples: NetworkSample[]; status?: string; collecting: boolean
}) {
  const last = samples.at(-1), interval = networkInterval(samples.at(-2), last)
  const intervals = samples.slice(1).map((sample, i) => networkInterval(samples[i], sample)).reverse().slice(0, 8)
  const total = interval ? interval.received + interval.sent : 0
  const receivedShare = total && interval ? interval.received / total * 100 : 0
  const historical = !collecting || status !== 'Sampled'
  return <section className="network-view" aria-labelledby="network-title">
    <div className="network-heading"><div><span className="passport-eyebrow">Container metrics</span><h2 id="network-title">Network</h2></div>
      <span className="network-source">{historical ? 'Last available sample' : 'Docker stats'} · {last ? time(last.time) : 'No sample'}</span></div>
    <p className="network-intro">Traffic totals cover the container’s network interfaces.</p>
    <div className="network-cards">
      <div><span>Received</span><strong>{bytes(last?.data.rx)}</strong><small>Across the reported interfaces</small></div>
      <div><span>Sent</span><strong>{bytes(last?.data.tx)}</strong><small>Across the reported interfaces</small></div>
      <div><span>Network mode</span><strong>{mode === 'none' ? 'None' : mode || 'Unavailable'}</strong>
        <small>{networks?.length ? networks.join(', ') : networks ? 'No networks reported' : 'Membership unavailable'}</small></div>
    </div>
    <div className="network-interval">
      <h3>Latest comparable interval</h3>
      {interval ? <>
        <p>{bytes(interval.received)} received · {bytes(interval.sent)} sent over {interval.seconds.toLocaleString(undefined, { maximumFractionDigits: 1 })} s.</p>
        {total > 0 ? <div className="network-bar" aria-hidden="true"><i style={{ width: receivedShare + '%' }}/><i style={{ width: (100 - receivedShare) + '%' }}/></div>
          : <p className="network-note">No counter increase was measured in this interval.</p>}
        <div className="network-legend"><span>Received</span><span>Sent</span></div>
        <p className="network-note">Average rates · {bytes(interval.received / interval.seconds)}/s received · {bytes(interval.sent / interval.seconds)}/s sent</p>
      </> : <p className="network-note">Two comparable samples are needed. Missing counters, clock changes or resets can prevent comparison.</p>}
    </div>
    {!!intervals.length && <details className="network-history"><summary>Recent sample intervals</summary>
      <table><thead><tr><th>Interval ending</th><th>Received</th><th>Sent</th></tr></thead>
        <tbody>{intervals.map((item, i) => <tr key={i}>
          <td>{item ? time(item.to) + ' · ' + item.seconds.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' s' : 'Not comparable'}</td>
          <td>{bytes(item?.received)}</td><td>{bytes(item?.sent)}</td>
        </tr>)}</tbody></table>
    </details>}
    <p className="network-note">Sent and received bytes include replies. These counters do not identify connection direction, endpoints, processes or transmitted content. Per-connection observation is not available.</p>
  </section>
}
