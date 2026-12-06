import { createRoot } from 'react-dom/client'
import '@xterm/xterm/css/xterm.css'
import './styles.css'
import { App } from './App'

// Files dropped outside a file panel (or another drop zone) must not do anything (Chromium would try to open them).
const outsidePanels = (e: DragEvent): boolean => !(e.target instanceof Element && e.target.closest('.fp-list, [data-dropzone]'))
document.addEventListener('dragover', (e) => {
  if (!outsidePanels(e)) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
})
document.addEventListener('drop', (e) => {
  if (outsidePanels(e)) e.preventDefault()
})

// No React.StrictMode: its double mount would open/close terminal subscriptions twice
// and lose the first chunk of shell output.
createRoot(document.getElementById('root')!).render(<App />)
