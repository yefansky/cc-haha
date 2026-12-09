import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { handleMobileBack } from './useMobileBack'
import { useMobileTabBack } from './useMobileTabBack'

afterEach(cleanup)
function Navigation() {
  const [active, setActive] = useState('a')
  const [tabs, setTabs] = useState(['a', 'b', 'c'])
  useMobileTabBack(true, active, tabs, setActive)
  return <><span data-testid="active">{active}</span>{tabs.map(id => <button key={id} onClick={() => setActive(id)}>{id}</button>)}<button onClick={() => setTabs(['a', 'c'])}>close b</button></>
}
describe('mobile tab back', () => {
  it('returns through open sessions in order without bouncing forwards', () => {
    render(<Navigation />)
    fireEvent.click(screen.getByText('b'))
    fireEvent.click(screen.getByText('c'))
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.getByTestId('active').textContent).toBe('b')
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.getByTestId('active').textContent).toBe('a')
    expect(handleMobileBack()).toBe(false)
  })
  it('skips a tab that has since been closed', () => {
    render(<Navigation />)
    fireEvent.click(screen.getByText('b'))
    fireEvent.click(screen.getByText('c'))
    fireEvent.click(screen.getByText('close b'))
    act(() => { expect(handleMobileBack()).toBe(true) })
    expect(screen.getByTestId('active').textContent).toBe('a')
  })
})
