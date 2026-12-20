import { useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import './data-dialog.css'
import './appendix-modal.css'

export function AppendixModal({ className, label, onClose, children }: {
  className: string; label: string; onClose: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const focus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const x = window.scrollX, y = window.scrollY
    const scroll: { node: HTMLElement; x: number; y: number }[] = []
    for (let node = focus?.parentElement; node; node = node.parentElement) {
      if (node.scrollLeft || node.scrollTop) scroll.push({ node, x: node.scrollLeft, y: node.scrollTop })
    }
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-modal-focus]')?.focus({ preventScroll: true })
    return () => {
      if (dialog.open) dialog.close()
      if (focus?.isConnected && focus.getClientRects().length) focus.focus({ preventScroll: true })
      for (const item of scroll) if (item.node.isConnected) item.node.scrollTo(item.x, item.y)
      window.scrollTo(x, y)
    }
  }, [])
  return <dialog ref={ref} className={'data-dialog data-modal appendix-modal ' + className} aria-label={label}
    onCancel={event => { event.preventDefault(); close.current() }}
    onClick={event => { if (event.target === event.currentTarget) close.current() }}>
    <div className="data-modal-surface">{children}</div>
  </dialog>
}
