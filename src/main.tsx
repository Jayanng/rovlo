import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ccc } from '@ckb-ccc/connector-react'
import { registerServiceWorker } from './api/push'
import './styles.css'
import './responsive.css'

// Registered at startup so push can arrive before Settings is ever
// opened. The worker caches nothing; it only shows notifications.
if (window.location.hostname.endsWith('.sslip.io')) {
  window.location.replace(
    `https://rovlo-app.vercel.app${window.location.pathname}${window.location.search}${window.location.hash}`,
  )
} else {
  void registerServiceWorker()

  createRoot(document.getElementById('root') as HTMLElement).render(
    <StrictMode>
      <ccc.Provider name="Rovlo" defaultClient={new ccc.ClientPublicTestnet()}>
        <App />
      </ccc.Provider>
    </StrictMode>,
  )
}
