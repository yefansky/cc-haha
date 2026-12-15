import { createContext } from 'react'

/** Optional host integration for native surfaces that can cover DOM dialogs. */
export const ModalOverlayContext = createContext<(() => () => void) | null>(null)
