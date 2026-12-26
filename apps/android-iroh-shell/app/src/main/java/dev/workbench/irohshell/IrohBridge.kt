package dev.workbench.irohshell

import android.content.Context
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean
import uniffi.workbench_iroh_uniffi.AndroidIrohException
import uniffi.workbench_iroh_uniffi.AndroidIrohTunnel
import uniffi.workbench_iroh_uniffi.AndroidTunnelEvent
import uniffi.workbench_iroh_uniffi.AndroidTunnelListener
import uniffi.workbench_iroh_uniffi.deriveEndpointId as nativeDeriveEndpointId
import uniffi.workbench_iroh_uniffi.pairWithGateway as nativePairWithGateway

/**
 * Direct JNI + UniFFI bridge for `libworkbench_iroh_uniffi.so`.
 *
 * - Installs Android's JNI DNS context once via `iroh::dns::install_android_jni_context`.
 * - Calls generated UniFFI 0.29 Kotlin bindings (`uniffi.workbench_iroh_uniffi.*`) directly
 *   with full compile-time type checking (zero reflection).
 */
object IrohBridge {
    private val nativeLoaded = AtomicBoolean(false)
    private val jniContextInstalled = AtomicBoolean(false)

    @JvmStatic
    external fun nativeInitAndroidContext(appContext: Context)

    fun ensureInitialized(context: Context): Boolean {
        if (nativeLoaded.compareAndSet(false, true)) {
            try {
                System.loadLibrary("workbench_iroh_uniffi")
            } catch (_: UnsatisfiedLinkError) {
                nativeLoaded.set(false)
                return false
            }
        }
        if (nativeLoaded.get() && jniContextInstalled.compareAndSet(false, true)) {
            try {
                nativeInitAndroidContext(context.applicationContext)
            } catch (_: Throwable) {
                jniContextInstalled.set(false)
            }
        }
        return nativeLoaded.get()
    }

    fun formatError(err: Throwable, fallback: String): String {
        return when (err) {
            is AndroidIrohException.InvalidConfig -> err.detail
            is AndroidIrohException.Transport -> err.detail
            else -> err.cause?.message ?: err.message ?: fallback
        }
    }

    fun generateLocalSecretHex(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    /**
     * Loads or generates a persistent 32-byte Ed25519 secret key in private SharedPreferences.
     */
    fun loadOrCreateSecretHex(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val existing = prefs.getString(KEY_SECRET_HEX, null)
        if (existing != null && existing.length == 64) {
            return existing
        }
        val created = generateLocalSecretHex()
        prefs.edit().putString(KEY_SECRET_HEX, created).apply()
        return created
    }

    fun deriveEndpointId(secretKeyHex: String): String {
        if (!nativeLoaded.get()) {
            return "native-lib-unavailable"
        }
        return try {
            nativeDeriveEndpointId(secretKeyHex)
        } catch (err: Throwable) {
            "error: ${formatError(err, "deriveEndpointId failed")}"
        }
    }

    data class PairingOutcome(val ok: Boolean, val code: String, val endpointId: String?)

    fun pairWithGateway(
        secretKeyHex: String,
        pairingTicket: String,
        token: String,
        label: String?,
        relayMode: String?,
        relayUrls: List<String>?,
    ): PairingOutcome {
        return try {
            val res = nativePairWithGateway(
                secretKeyHex = secretKeyHex,
                pairingTicket = pairingTicket,
                token = token,
                label = label,
                relayMode = relayMode,
                relayUrls = relayUrls,
            )
            PairingOutcome(res.ok, res.code, res.endpointId)
        } catch (err: Throwable) {
            PairingOutcome(false, formatError(err, "pairing bridge unavailable"), null)
        }
    }

    data class TunnelEvent(
        val kind: String,
        val attempt: Int?,
        val reason: String?,
    )

    interface TunnelHandle {
        fun setListener(listener: (TunnelEvent) -> Unit)
        fun start(): Pair<String, Int>
        fun networkChange()
        fun isConnected(): Boolean
        fun pathSummary(): String?
        fun stop()
    }

    fun createTunnel(
        secretKeyHex: String,
        ticket: String,
        fixedLoopbackPort: Int,
        relayMode: String?,
        relayUrls: List<String>?,
    ): TunnelHandle {
        require(fixedLoopbackPort in 0..65535) {
            "fixedLoopbackPort must be between 0 and 65535, got $fixedLoopbackPort"
        }
        val nativeTunnel = AndroidIrohTunnel(
            secretKeyHex = secretKeyHex,
            ticket = ticket,
            localPort = fixedLoopbackPort.toUInt(),
            relayMode = relayMode,
            relayUrls = relayUrls,
        )
        return object : TunnelHandle {
            private val closed = AtomicBoolean(false)

            override fun setListener(listener: (TunnelEvent) -> Unit) {
                if (closed.get()) return
                nativeTunnel.setListener(object : AndroidTunnelListener {
                    override fun onEvent(event: AndroidTunnelEvent) {
                        listener(
                            TunnelEvent(
                                kind = event.kind,
                                attempt = event.attempt?.toInt(),
                                reason = event.reason,
                            ),
                        )
                    }
                })
            }

            override fun start(): Pair<String, Int> {
                val info = nativeTunnel.start()
                return info.localHost to info.localPort.toInt()
            }

            override fun networkChange() {
                if (!closed.get()) {
                    nativeTunnel.networkChange()
                }
            }

            override fun isConnected(): Boolean {
                return !closed.get() && nativeTunnel.isConnected()
            }

            override fun pathSummary(): String? {
                if (closed.get()) return null
                val info = nativeTunnel.pathInfo() ?: return null
                return "%s (%.0f ms)".format(info.pathKind, info.rttMs)
            }

            override fun stop() {
                if (closed.compareAndSet(false, true)) {
                    try {
                        nativeTunnel.stop()
                    } finally {
                        runCatching { nativeTunnel.close() }
                    }
                }
            }
        }
    }

    const val PREFS_NAME = "workbench_iroh_shell"
    const val KEY_SECRET_HEX = "ed25519_secret_hex"
    const val KEY_TUNNEL_TICKET = "tunnel_ticket"
    const val KEY_RELAY_MODE = "relay_mode"
    const val KEY_RELAY_URLS = "relay_urls"
}
