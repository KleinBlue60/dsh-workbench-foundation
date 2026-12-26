package dev.workbench.irohshell

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Android 15/16 `specialUse` Foreground Service maintaining the encrypted iroh QUIC
 * loopback tunnel on a fixed `127.0.0.1:<FIXED_PORT>` endpoint.
 *
 * Key invariants:
 * - Always binds to `127.0.0.1:<FIXED_PORT>` so Custom Tabs preserves `window.isSecureContext`
 *   and 30-day DSH web login cookies across reconnects and app restarts.
 * - Registers `ConnectivityManager.NetworkCallback` to invoke `endpoint.network_change()`
 *   on WiFi <-> 5G handoff for sub-3s QUIC path migration.
 * - Verifies actual tunnel health (`isConnected()` + `AndroidTunnelListener` events) before
 *   advertising Connected, so `PEER_NOT_ALLOWED` / `PEER_REVOKED` never shows false-positive Connected.
 * - Implements defensive `onTimeout(startId, fgsType)` to shut down cleanly on Android 15/16.
 */
class TunnelForegroundService : Service() {

    private val worker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "wb-tunnel-fgs").apply { isDaemon = true }
    }
    private val running = AtomicBoolean(false)
    private val connected = AtomicBoolean(false)
    private val lastNetworkChangeMs = AtomicLong(0L)

    @Volatile
    private var activeTunnel: IrohBridge.TunnelHandle? = null

    @Volatile
    private var activeHost: String = FIXED_LOOPBACK_HOST

    @Volatile
    private var activePort: Int = DEFAULT_FIXED_PORT

    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        IrohBridge.ensureInitialized(applicationContext)
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopTunnelAndSelf(startId, preserveStatus = false)
                return START_NOT_STICKY
            }
            ACTION_START, null -> {
                val ticket = intent?.getStringExtra(EXTRA_TUNNEL_TICKET)
                    ?: getSharedPreferences(IrohBridge.PREFS_NAME, Context.MODE_PRIVATE)
                        .getString(IrohBridge.KEY_TUNNEL_TICKET, null)
                val fixedPort = intent?.getIntExtra(EXTRA_LOCAL_PORT, DEFAULT_FIXED_PORT)
                    ?: DEFAULT_FIXED_PORT
                val relayMode = intent?.getStringExtra(EXTRA_RELAY_MODE) ?: "default"
                val relayUrls = intent?.getStringArrayListExtra(EXTRA_RELAY_URLS)

                if (ticket.isNullOrBlank()) {
                    stopSelf(startId)
                    return START_NOT_STICKY
                }

                running.set(true)
                connected.set(false)
                activeHost = FIXED_LOOPBACK_HOST
                activePort = fixedPort
                val connectingMsg = "Connecting $FIXED_LOOPBACK_HOST:$fixedPort..."
                startInForeground(connectingMsg)
                updateStatusBroadcast(connectingMsg)
                startTunnel(ticket, fixedPort, relayMode, relayUrls)
                return START_REDELIVER_INTENT
            }
            else -> return START_NOT_STICKY
        }
    }

    /**
     * Defensive Android 15/16 FGS timeout handler: stops active tunnel cleanly instead of
     * letting the platform raise a fatal `RemoteServiceException`.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        connected.set(false)
        updateStatusBroadcast("FGS timeout received; stopping tunnel cleanly")
        stopTunnelAndSelf(startId, preserveStatus = true)
    }

    override fun onDestroy() {
        unregisterNetworkCallback()
        val tunnel = activeTunnel
        activeTunnel = null
        running.set(false)
        connected.set(false)
        if (tunnel != null) {
            worker.execute { runCatching { tunnel.stop() } }
        }
        worker.shutdown()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startInForeground(statusText: String) {
        val notification = buildNotification(statusText)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun startTunnel(
        ticket: String,
        fixedPort: Int,
        relayMode: String,
        relayUrls: List<String>?,
    ) {
        val secretHex = IrohBridge.loadOrCreateSecretHex(applicationContext)
        worker.execute {
            var createdHandle: IrohBridge.TunnelHandle? = null
            try {
                activeTunnel?.let {
                    activeTunnel = null
                    runCatching { it.stop() }
                }
                connected.set(false)

                val handle = IrohBridge.createTunnel(
                    secretKeyHex = secretHex,
                    ticket = ticket,
                    fixedLoopbackPort = fixedPort,
                    relayMode = relayMode,
                    relayUrls = relayUrls?.takeIf { it.isNotEmpty() },
                )
                createdHandle = handle

                val stoppedDuringStart = AtomicReference<String?>(null)
                handle.setListener { event ->
                    // Dispatch off the Rust Tokio runtime thread so calling back into
                    // UniFFI (`isConnected()`, `pathSummary()`, `stop()`) never nests `block_on`.
                    if (activeTunnel !== handle) {
                        if (event.kind == "stopped") {
                            stoppedDuringStart.compareAndSet(null, event.reason ?: "stopped")
                        }
                        return@setListener
                    }
                    runCatching {
                        worker.execute {
                            handleTunnelEvent(handle, event)
                        }
                    }
                }

                val (boundHost, boundPort) = handle.start()
                activeHost = boundHost
                activePort = boundPort
                activeTunnel = handle

                val earlyStop = stoppedDuringStart.get()
                if (earlyStop != null || !handle.isConnected()) {
                    val reason = earlyStop ?: "tunnel connection rejected"
                    connected.set(false)
                    running.set(false)
                    updateStatusBroadcast("Error: $reason")
                    stopTunnelAndSelf(null, preserveStatus = true)
                    return@execute
                }

                running.set(true)
                connected.set(true)
                registerNetworkCallback()

                val path = handle.pathSummary() ?: "direct/relay"
                val msg = "Connected $boundHost:$boundPort ($path)"
                updateNotification(msg)
                updateStatusBroadcast(msg)
            } catch (err: Throwable) {
                if (createdHandle != null && activeTunnel !== createdHandle) {
                    runCatching { createdHandle.stop() }
                }
                connected.set(false)
                running.set(false)
                val reason = IrohBridge.formatError(err, "tunnel start failed")
                updateStatusBroadcast("Error: $reason")
                stopTunnelAndSelf(null, preserveStatus = true)
            }
        }
    }

    private fun handleTunnelEvent(
        source: IrohBridge.TunnelHandle,
        event: IrohBridge.TunnelEvent,
    ) {
        if (activeTunnel !== source) return
        val host = activeHost
        val port = activePort
        when (event.kind) {
            "connected" -> {
                if (source.isConnected()) {
                    connected.set(true)
                    val path = source.pathSummary() ?: "direct/relay"
                    val msg = "Connected $host:$port ($path)"
                    updateNotification(msg)
                    updateStatusBroadcast(msg)
                }
            }
            "reconnecting" -> {
                connected.set(false)
                val attempt = event.attempt ?: 1
                val msg = "Reconnecting $host:$port (attempt #$attempt)..."
                updateNotification(msg)
                updateStatusBroadcast(msg)
            }
            "error" -> {
                connected.set(false)
                val reason = event.reason ?: "transport error"
                val msg = "Error: $reason"
                updateNotification(msg)
                updateStatusBroadcast(msg)
            }
            "stopped" -> {
                connected.set(false)
                running.set(false)
                val reason = event.reason ?: "disconnected"
                updateStatusBroadcast("Disconnected: $reason")
                stopTunnelAndSelf(null, preserveStatus = true)
            }
        }
    }

    private fun registerNetworkCallback() {
        unregisterNetworkCallback()
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        connectivityManager = cm
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                triggerNetworkChangeDebounced()
            }

            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                triggerNetworkChangeDebounced()
            }

            override fun onLost(network: Network) {
                triggerNetworkChangeDebounced()
            }
        }
        networkCallback = cb
        runCatching { cm.registerNetworkCallback(request, cb) }
    }

    private fun unregisterNetworkCallback() {
        val cm = connectivityManager
        val cb = networkCallback
        if (cm != null && cb != null) {
            runCatching { cm.unregisterNetworkCallback(cb) }
        }
        networkCallback = null
    }

    private fun triggerNetworkChangeDebounced() {
        val now = System.currentTimeMillis()
        val prev = lastNetworkChangeMs.get()
        if (now - prev < NETWORK_CHANGE_DEBOUNCE_MS) return
        if (!lastNetworkChangeMs.compareAndSet(prev, now)) return

        val tunnel = activeTunnel ?: return
        val host = activeHost
        val port = activePort
        worker.execute {
            runCatching {
                tunnel.networkChange()
                if (tunnel.isConnected()) {
                    connected.set(true)
                    val path = tunnel.pathSummary() ?: "migrating"
                    val msg = "Connected $host:$port ($path)"
                    updateNotification(msg)
                    updateStatusBroadcast(msg)
                } else {
                    connected.set(false)
                    val msg = "Reconnecting $host:$port..."
                    updateNotification(msg)
                    updateStatusBroadcast(msg)
                }
            }
        }
    }

    private fun stopTunnelAndSelf(startId: Int?, preserveStatus: Boolean) {
        unregisterNetworkCallback()
        running.set(false)
        connected.set(false)
        val tunnel = activeTunnel
        activeTunnel = null
        worker.execute {
            if (tunnel != null) {
                runCatching { tunnel.stop() }
            }
            if (!preserveStatus) {
                updateStatusBroadcast("Stopped")
            }
            stopForeground(STOP_FOREGROUND_REMOVE)
            if (startId != null) stopSelf(startId) else stopSelf()
        }
    }

    private fun createNotificationChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.channel_tunnel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.channel_tunnel_desc)
            setShowBadge(false)
        }
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(statusText: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            1,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            2,
            Intent(this, TunnelForegroundService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(statusText)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .addAction(0, "Stop", stopIntent)
            .build()
    }

    private fun updateNotification(statusText: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIFICATION_ID, buildNotification(statusText))
    }

    private fun updateStatusBroadcast(status: String) {
        sendBroadcast(
            Intent(ACTION_STATUS)
                .setPackage(packageName)
                .putExtra(EXTRA_STATUS_TEXT, status)
                .putExtra(EXTRA_RUNNING, running.get())
                .putExtra(EXTRA_CONNECTED, connected.get())
                .putExtra(EXTRA_BOUND_HOST, activeHost)
                .putExtra(EXTRA_BOUND_PORT, activePort),
        )
    }

    companion object {
        const val FIXED_LOOPBACK_HOST = "127.0.0.1"
        const val DEFAULT_FIXED_PORT = 43080
        const val CHANNEL_ID = "workbench_iroh_tunnel"
        const val NOTIFICATION_ID = 43080

        const val ACTION_START = "dev.workbench.irohshell.ACTION_START"
        const val ACTION_STOP = "dev.workbench.irohshell.ACTION_STOP"
        const val ACTION_STATUS = "dev.workbench.irohshell.ACTION_STATUS"

        const val EXTRA_TUNNEL_TICKET = "tunnel_ticket"
        const val EXTRA_LOCAL_PORT = "local_port"
        const val EXTRA_RELAY_MODE = "relay_mode"
        const val EXTRA_RELAY_URLS = "relay_urls"
        const val EXTRA_STATUS_TEXT = "status_text"
        const val EXTRA_RUNNING = "running"
        const val EXTRA_CONNECTED = "connected"
        const val EXTRA_BOUND_HOST = "bound_host"
        const val EXTRA_BOUND_PORT = "bound_port"

        private const val NETWORK_CHANGE_DEBOUNCE_MS = 500L
    }
}
