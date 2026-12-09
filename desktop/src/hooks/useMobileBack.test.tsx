import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Modal } from '../components/ui/Modal'
import { MobileBottomSheet } from '../components/ui/MobileBottomSheet'
import { Dropdown } from '../components/ui/Dropdown'
import { handleMobileBack, useMobileBack } from './useMobileBack'

afterEach(cleanup)

function Layers() {
  const [modal, setModal] = useState(true)
  const [sheet, setSheet] = useState(false)
  const [drawer, setDrawer] = useState(true)
  useMobileBack(drawer, () => setDrawer(false), () => document.getElementById('drawer'), 50)
  return <>
    {drawer && <div id="drawer">drawer</div>}
    <Modal open={modal} onClose={() => setModal(false)} title="files">
      <Dropdown value="a" onChange={() => {}} items={[{ value: 'a', label: 'A' }]} trigger={<button>menu</button>} />
      <button onClick={() => setSheet(true)}>sheet</button>
    </Modal>
    <MobileBottomSheet open={sheet} onClose={() => setSheet(false)} title="sheet panel">content</MobileBottomSheet>
  </>
}

describe('mobile back', () => {
  it('closes one top layer at a time and leaves the underlying session intact', () => {
    render(<Layers />)
    fireEvent.click(screen.getByText('menu'))
    expect(screen.getByRole('listbox')).toBeTruthy()
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'files' })).toBeTruthy()
    fireEvent.click(screen.getByText('sheet'))
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.queryByRole('dialog', { name: 'sheet panel' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'files' })).toBeTruthy()
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.queryByRole('dialog', { name: 'files' })).toBeNull()
    expect(screen.getByText('drawer')).toBeTruthy()
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.queryByText('drawer')).toBeNull()
    expect(handleMobileBack()).toBe(false)
  })
})
