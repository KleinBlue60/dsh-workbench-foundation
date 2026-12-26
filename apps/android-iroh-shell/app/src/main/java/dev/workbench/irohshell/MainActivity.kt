package dev.workbench.irohshell

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors

/**
 * Lightweight Android `iroh` tunnel launcher:
 * - Zero business UI duplication: opens `dsh web` via Chrome Custom Tabs at fixed `127.0.0.1:43080`.
 * - Submits 60s single-use pairing tickets over `workbench/pair/v1`.
 * - Guides Android 13+ notification permission + HyperOS background keep-alive setup.
 */
class MainActivity : AppCompatActivity() {

    private val ioExecutor = Executors.newSingleThreadExecutor()

    private var pendingOpenTabOnConnect = false
    private var boundHost = TunnelForegroundService.FIXED_LOOPBACK_HOST
    private var boundPort = TunnelForegroundService.DEFAULT_FIXED_PORT

    private lateinit var statusView: TextView
    private lateinit var endpointIdView: TextView
    private lateinit var pairingTicketInput: EditText
    private lateinit var pairingTokenInput: EditText
    private lateinit var tunnelTicketInput: EditText

    private val requestNotifPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (!granted) {
                statusView.text = "Notification permission denied; foreground status may be hidden"
            }
        }

    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val text = intent?.getStringExtra(TunnelForegroundService.EXTRA_STATUS_TEXT) ?: return
            statusView.text = text

            val isConnected = intent.getBooleanExtra(TunnelForegroundService.EXTRA_CONNECTED, false)
            val isRunning = intent.getBooleanExtra(TunnelForegroundService.EXTRA_RUNNING, false)
            val host = intent.getStringExtra(TunnelForegroundService.EXTRA_BOUND_HOST)
            val port = intent.getIntExtra(TunnelForegroundService.EXTRA_BOUND_PORT, 0)
            if (!host.isNullOrBlank()) {
                boundHost = host
            }
            if (port in 1..65535) {
                boundPort = port
            }

            if (pendingOpenTabOnConnect) {
                if (isConnected) {
                    pendingOpenTabOnConnect = false
                    openCustomTabLoopback(boundHost, boundPort)
                } else if (!isRunning) {
                    pendingOpenTabOnConnect = false
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        IrohBridge.ensureInitialized(applicationContext)

        val secretHex = IrohBridge.loadOrCreateSecretHex(applicationContext)
        val localEndpointId = IrohBridge.deriveEndpointId(secretHex)
        val prefs = getSharedPreferences(IrohBridge.PREFS_NAME, Context.MODE_PRIVATE)
        val savedTicket = prefs.getString(IrohBridge.KEY_TUNNEL_TICKET, "") ?: ""

        setContentView(buildLayout(localEndpointId, savedTicket))
        ensureNotificationPermission()
    }

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter(TunnelForegroundService.ACTION_STATUS)
        ContextCompat.registerReceiver(
            this,
            statusReceiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
    }

    override fun onStop() {
        runCatching { unregisterReceiver(statusReceiver) }
        super.onStop()
    }

    override fun onDestroy() {
        ioExecutor.shutdown()
        super.onDestroy()
    }

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !HyperOsGuide.hasNotificationPermission(this)
        ) {
            requestNotifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun buildLayout(localEndpointId: String, savedTicket: String): ScrollView {
        val pad = (16 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }

        val title = TextView(this).apply {
            text = "Workbench Iroh Tunnel"
            textSize = 20f
        }
        statusView = TextView(this).apply {
            text = "Idle — fixed loopback 127.0.0.1:${TunnelForegroundService.DEFAULT_FIXED_PORT}"
            setPadding(0, 8, 0, 12)
        }
        endpointIdView = TextView(this).apply {
            text = "Device EndpointId:\n$localEndpointId"
            setTextIsSelectable(true)
            setPadding(0, 0, 0, 16)
        }

        pairingTicketInput = EditText(this).apply {
            hint = "Pairing ticket (ALPN workbench/pair/v1)"
        }
        pairingTokenInput = EditText(this).apply {
            hint = "60s single-use pairing token"
        }
        val pairBtn = Button(this).apply {
            text = "Submit Pairing Proof"
            setOnClickListener { submitPairingProof() }
        }

        tunnelTicketInput = EditText(this).apply {
            hint = "Tunnel ticket (ALPN workbench/tcp-tunnel/v1)"
            setText(savedTicket)
        }
        val startBtn = Button(this).apply {
            text = "Start Tunnel & Open Workbench"
            setOnClickListener {
                pendingOpenTabOnConnect = true
                if (startTunnelService()) {
                    statusView.text = "Starting tunnel; Workbench will open once connected..."
                } else {
                    pendingOpenTabOnConnect = false
                }
            }
        }
        val openTabBtn = Button(this).apply {
            text = "Open 127.0.0.1:${TunnelForegroundService.DEFAULT_FIXED_PORT}"
            setOnClickListener { openCustomTabLoopback(boundHost, boundPort) }
        }
        val stopBtn = Button(this).apply {
            text = "Stop Tunnel"
            setOnClickListener { stopTunnelService() }
        }
        val guideBtn = Button(this).apply {
            text = "Keep-Alive & HyperOS Checklist"
            setOnClickListener { showKeepAliveChecklistDialog() }
        }

        listOf(
            title,
            statusView,
            endpointIdView,
            pairingTicketInput,
            pairingTokenInput,
            pairBtn,
            tunnelTicketInput,
            startBtn,
            openTabBtn,
            stopBtn,
            guideBtn,
        ).forEach { view ->
            root.addView(
                view,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ),
            )
        }
        return ScrollView(this).apply { addView(root) }
    }

    private fun submitPairingProof() {
        val ticket = pairingTicketInput.text.toString().trim()
        val token = pairingTokenInput.text.toString().trim()
        if (ticket.isEmpty() || token.isEmpty()) {
            statusView.text = "Enter both pairing ticket and 60s token"
            return
        }
        val secretHex = IrohBridge.loadOrCreateSecretHex(applicationContext)
        statusView.text = "Submitting pairing proof over workbench/pair/v1..."
        ioExecutor.execute {
            val result = IrohBridge.pairWithGateway(
                secretKeyHex = secretHex,
                pairingTicket = ticket,
                token = token,
                label = "${Build.MANUFACTURER} ${Build.MODEL}".trim(),
                relayMode = "default",
                relayUrls = null,
            )
            runOnUiThread {
                statusView.text = if (result.ok) {
                    "Pairing submitted (${result.code}). Approve this device on PC."
                } else {
                    "Pairing failed: ${result.code}"
                }
            }
        }
    }

    private fun startTunnelService(): Boolean {
        val ticket = tunnelTicketInput.text.toString().trim()
        if (ticket.isEmpty()) {
            statusView.text = "Enter a valid workbench/tcp-tunnel/v1 ticket first"
            return false
        }
        getSharedPreferences(IrohBridge.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(IrohBridge.KEY_TUNNEL_TICKET, ticket)
            .apply()

        val intent = Intent(this, TunnelForegroundService::class.java).apply {
            action = TunnelForegroundService.ACTION_START
            putExtra(TunnelForegroundService.EXTRA_TUNNEL_TICKET, ticket)
            putExtra(TunnelForegroundService.EXTRA_LOCAL_PORT, TunnelForegroundService.DEFAULT_FIXED_PORT)
            putExtra(TunnelForegroundService.EXTRA_RELAY_MODE, "default")
        }
        ContextCompat.startForegroundService(this, intent)
        return true
    }

    private fun stopTunnelService() {
        pendingOpenTabOnConnect = false
        val intent = Intent(this, TunnelForegroundService::class.java).apply {
            action = TunnelForegroundService.ACTION_STOP
        }
        startService(intent)
    }

    private fun openCustomTabLoopback(host: String, port: Int) {
        val url = "http://$host:$port/"
        val customTabsIntent = CustomTabsIntent.Builder()
            .setToolbarColor(Color.parseColor("#18181B"))
            .setShowTitle(true)
            .build()
        customTabsIntent.launchUrl(this, Uri.parse(url))
    }

    private fun showKeepAliveChecklistDialog() {
        val items = HyperOsGuide.buildChecklist(this)
        val summary = items.joinToString("\n\n") { item ->
            val mark = when (item.satisfied) {
                true -> "[OK]"
                false -> "[ACTION NEEDED]"
                null -> "[CHECK]"
            }
            "$mark ${item.title}\n${item.detail}"
        }
        AlertDialog.Builder(this)
            .setTitle("Background Keep-Alive Checklist")
            .setMessage(summary)
            .setPositiveButton("Ignore Battery Opt") { _, _ ->
                runCatching { startActivity(HyperOsGuide.buildIgnoreBatteryOptimizationIntent(this)) }
            }
            .setNeutralButton("HyperOS Settings") { _, _ ->
                runCatching { startActivity(HyperOsGuide.buildHyperOsAutostartIntent(this)) }
            }
            .setNegativeButton("Close", null)
            .show()
    }
}
