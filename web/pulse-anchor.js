import React from 'react'

export function usePulseAnchor(visible, collapsed) {
  const ref = React.useRef(null)
  React.useLayoutEffect(() => {
    const node = ref.current
    if (!visible || !node) return
    const overlay = node.closest('[data-shell-overlay]')
    if (!overlay) return
    // DSH 0.2.2's center grid item immediately precedes the marked right column.
    const center = overlay.parentElement?.querySelector(':scope > [data-rightbar-col]')?.previousElementSibling ?? overlay
    const viewport = window.visualViewport
    const update = () => {
      const frame = overlay.getBoundingClientRect()
      const column = center.getBoundingClientRect()
      const viewLeft = viewport?.offsetLeft ?? 0
      const viewTop = viewport?.offsetTop ?? 0
      const viewRight = viewLeft + (viewport?.width ?? window.innerWidth)
      const viewBottom = viewTop + (viewport?.height ?? window.innerHeight)
      const left = Math.max(column.left, frame.left, viewLeft)
      const right = Math.min(column.right, frame.right, viewRight)
      const fallbackLeft = Math.max(frame.left, viewLeft)
      const fallbackRight = Math.min(frame.right, viewRight)
      const width = right > left ? right - left : Math.max(0, fallbackRight - fallbackLeft)
      const middle = (right > left ? left : fallbackLeft) + width / 2
      node.style.setProperty('--ar-anchor-x', `${middle - frame.left}px`)
      node.style.setProperty('--ar-anchor-width', `${width}px`)
      node.style.setProperty('--ar-view-top', `${viewTop - frame.top}px`)
      node.style.setProperty('--ar-view-bottom', `${viewBottom - frame.top}px`)
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined
    observer?.observe(overlay)
    observer?.observe(center)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    update()
    return () => {
      observer?.disconnect()
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [visible, collapsed])
  return ref
}
