import { useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import './data-dialog.css'
import './data-modal.css'

export function DataModal({ className, label, onClose, children }: {
  className?: string; label: string; onClose: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-modal-focus]')?.focus({ preventScroll: true })
    return () => {
      if (dialog.open) dialog.close()
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  return <dialog ref={ref} className={['data-dialog', 'data-modal', className].filter(Boolean).join(' ')} aria-label={label}
    onCancel={event => { event.preventDefault(); close.current() }}
    onClick={event => { if (event.target === event.currentTarget) close.current() }}>
    <div className="data-modal-surface">{children}</div>
  </dialog>
}
