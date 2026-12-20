import { useLayoutEffect, useRef } from 'react'
import './monitoring-settings.css'

type Sources = { logs: boolean; processes: boolean; metrics: boolean }
type Settings = {
  live: boolean; onLiveChange: (value: boolean) => void
  sources: Sources; onSourcesChange: (value: Sources) => void
  interval: number; onIntervalChange: (value: number) => void
}
const sourceLabels: [keyof Sources, string][] = [
  ['logs', 'Docker logs'], ['processes', 'Processes'], ['metrics', 'Resource metrics']
]

export function MonitoringSettingsDialog({ onClose, onOpenMonitoring, ...settings }: Settings & { onClose: () => void; onOpenMonitoring: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    element?.showModal()
    return () => {
      if (element?.open) element.close()
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])
  return <dialog ref={dialog} className="monitor-settings-dialog" aria-labelledby="monitor-settings-title"
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="monitor-settings-content">
      <header><div><span className="passport-eyebrow">Scuba</span><h2 id="monitor-settings-title">Monitoring settings</h2></div>
        <button type="button" aria-label="Close monitoring settings" onClick={onClose} autoFocus>✕</button></header>
      <label className="monitor-settings-check"><input type="checkbox" checked={settings.live}
        onChange={event => settings.onLiveChange(event.target.checked)}/> Live monitoring</label>
      <fieldset><legend>Docker sources</legend>
        {sourceLabels.map(([key, label]) => <label className="monitor-settings-check" key={key}>
          <input type="checkbox" checked={settings.sources[key]}
            onChange={event => settings.onSourcesChange({ ...settings.sources, [key]: event.target.checked })}/>{label}
        </label>)}
      </fieldset>
      <label className="monitor-settings-interval">Process and metric interval
        <select value={settings.interval} onChange={event => settings.onIntervalChange(Number(event.target.value))}>
          {[6, 10, 15, 30].map(value => <option key={value} value={value}>{value} seconds minimum</option>)}
        </select>
      </label>
      <p>Docker samples are collected while View Tank is open. Changes apply immediately.</p>
      <footer><button type="button" onClick={onOpenMonitoring}>View monitoring</button>
        <button type="button" onClick={onClose}>Done</button></footer>
    </div>
  </dialog>
}
