package dev.workbench.irohshell

import android.content.Context
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

/**
 * JNI + UniFFI bridge for `libworkbench_iroh_uniffi.so`.
 *
 * - Installs Android's JNI DNS context once via `iroh::dns::install_android_jni_context`.
 * - Wraps generated UniFFI bindings (`uniffi.workbench_iroh_uniffi.*`) cleanly so
 *   `TunnelForegroundService` and `MainActivity` never call raw JNI directly.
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
        return try {
            val clazz = Class.forName("uniffi.workbench_iroh_uniffi.WorkbenchIrohUniffiKt")
            val method = clazz.getMethod("deriveEndpointId", String::class.java)
            method.invoke(null, secretKeyHex) as String
        } catch (_: Throwable) {
            "native-lib-pending"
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
            val clazz = Class.forName("uniffi.workbench_iroh_uniffi.WorkbenchIrohUniffiKt")
            val method = clazz.getMethod(
                "pairWithGateway",
                String::class.java,
                String::class.java,
                String::class.java,
                String::class.java,
                String::class.java,
                List::class.java,
            )
            val res = method.invoke(null, secretKeyHex, pairingTicket, token, label, relayMode, relayUrls)
            val resClass = res.javaClass
            val ok = resClass.getMethod("getOk").invoke(res) as Boolean
            val code = resClass.getMethod("getCode").invoke(res) as String
            val endpointId = resClass.getMethod("getEndpointId").invoke(res) as? String
            PairingOutcome(ok, code, endpointId)
        } catch (err: Throwable) {
            val msg = err.cause?.message ?: err.message ?: "pairing bridge unavailable"
            PairingOutcome(false, msg, null)
        }
    }

    interface TunnelHandle {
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
        val tunnelClass = Class.forName("uniffi.workbench_iroh_uniffi.AndroidIrohTunnel")
        val ctor = tunnelClass.getConstructor(
            String::class.java,
            String::class.java,
            Int::class.javaPrimitiveType,
            String::class.java,
            List::class.java,
        )
        val instance = ctor.newInstance(
            secretKeyHex,
            ticket,
            fixedLoopbackPort,
            relayMode,
            relayUrls,
        )
        return object : TunnelHandle {
            override fun start(): Pair<String, Int> {
                val info = tunnelClass.getMethod("start").invoke(instance)
                val infoClass = info.javaClass
                val host = infoClass.getMethod("getLocalHost").invoke(info) as String
                val port = (infoClass.getMethod("getLocalPort").invoke(info) as Number).toInt()
                return host to port
            }

            override fun networkChange() {
                tunnelClass.getMethod("networkChange").invoke(instance)
            }

            override fun isConnected(): Boolean {
                return tunnelClass.getMethod("isConnected").invoke(instance) as Boolean
            }

            override fun pathSummary(): String? {
                val info = tunnelClass.getMethod("pathInfo").invoke(instance) ?: return null
                val infoClass = info.javaClass
                val kind = infoClass.getMethod("getPathKind").invoke(info) as String
                val rtt = (infoClass.getMethod("getRttMs").invoke(info) as Number).toDouble()
                return "%s (%.0f ms)".format(kind, rtt)
            }

            override fun stop() {
                tunnelClass.getMethod("stop").invoke(instance)
            }
        }
    }

    const val PREFS_NAME = "workbench_iroh_shell"
    const val KEY_SECRET_HEX = "ed25519_secret_hex"
    const val KEY_TUNNEL_TICKET = "tunnel_ticket"
    const val KEY_RELAY_MODE = "relay_mode"
    const val KEY_RELAY_URLS = "relay_urls"
}
