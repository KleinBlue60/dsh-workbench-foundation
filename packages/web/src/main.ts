import { createApp } from 'vue'
import { createWorkbenchClient } from '@workbench/client-sdk'
import './styles/tokens.css'
import './styles/base.css'
import App from './App.vue'
import { createAppRouter } from './router.js'
import { createThemeController } from './theme.js'

const theme = createThemeController()
const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
const wsUrl = `${wsProto}//${window.location.host}/ws`

const client = createWorkbenchClient({
  wsUrl,
  theme,
})

const router = createAppRouter()
client.connect()

const app = createApp(App, { client })
app.use(router)
app.mount('#app')
