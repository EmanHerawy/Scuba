import { useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import './data-dialog.css'

export function TankDialog({ children, onClose, label, wide = false }: {
  children: ReactNode; onClose: () => void; label: string; wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      document.body.style.overflow = overflow
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])
  return <dialog ref={ref} className={wide ? 'tank-dialog tank-detail-dialog data-dialog' : 'tank-dialog tank-picker'}
    aria-label={label} onCancel={event => { event.preventDefault(); closeRef.current() }}
    onClick={event => { if (event.target === event.currentTarget) closeRef.current() }}>
    {children}
  </dialog>
}
