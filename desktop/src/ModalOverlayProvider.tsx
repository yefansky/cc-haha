import type { ReactNode } from 'react'
import { ModalOverlayContext } from './components/ui/ModalOverlayContext'
import { useOverlayStore } from './stores/overlayStore'

function registerOverlay() {
  const { push, pop } = useOverlayStore.getState()
  push()
  return pop
}

export function ModalOverlayProvider({ children }: { children: ReactNode }) {
  return <ModalOverlayContext.Provider value={registerOverlay}>{children}</ModalOverlayContext.Provider>
}
