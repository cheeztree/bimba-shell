import { createRoot } from 'react-dom/client'
import '@xterm/xterm/css/xterm.css'
import './styles.css'
import { App } from './App'

// No React.StrictMode: its double mount would open/close terminal subscriptions twice
// and lose the first chunk of shell output.
createRoot(document.getElementById('root')!).render(<App />)
