package dev.workbench.irohshell

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat

/**
 * Xiaomi HyperOS / MIUI and Android 15/16 background keep-alive checklist & settings intents.
 * Prevents aggressive OEM task killing during screen-off or WiFi <-> 5G transitions.
 */
object HyperOsGuide {

    data class ChecklistItem(
        val id: String,
        val title: String,
        val detail: String,
        val satisfied: Boolean?,
    )

    fun isXiaomiOrHyperOs(): Boolean {
        val m = Build.MANUFACTURER.orEmpty().lowercase()
        val b = Build.BRAND.orEmpty().lowercase()
        return m.contains("xiaomi") || b.contains("xiaomi") || b.contains("redmi") || b.contains("poco")
    }

    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    fun hasNotificationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun buildChecklist(context: Context): List<ChecklistItem> {
        val items = mutableListOf(
            ChecklistItem(
                id = "notifications",
                title = "Allow Foreground Service Notification (Android 13+)",
                detail = "Grant POST_NOTIFICATIONS so the specialUse tunnel indicator stays visible.",
                satisfied = hasNotificationPermission(context),
            ),
            ChecklistItem(
                id = "battery",
                title = "Disable Battery Optimization",
                detail = "Request REQUEST_IGNORE_BATTERY_OPTIMIZATIONS so Doze does not suspend QUIC keepalives.",
                satisfied = isIgnoringBatteryOptimizations(context),
            ),
        )
        if (isXiaomiOrHyperOs()) {
            items += ChecklistItem(
                id = "hyperos-battery",
                title = "HyperOS Battery Saver -> No restrictions",
                detail = "App Info -> Battery saver -> select 'No restrictions' (无限制).",
                satisfied = null,
            )
            items += ChecklistItem(
                id = "hyperos-autostart",
                title = "HyperOS Background Autostart",
                detail = "Security -> Permissions -> Autostart (自启动) -> enable Workbench Tunnel.",
                satisfied = null,
            )
            items += ChecklistItem(
                id = "hyperos-lock-card",
                title = "Lock App Card in Recents",
                detail = "Open Recents, long-press Workbench Tunnel card, and tap the Lock icon (锁定后台).",
                satisfied = null,
            )
        }
        return items
    }

    fun buildIgnoreBatteryOptimizationIntent(context: Context): Intent {
        return Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:${context.packageName}")
        }
    }

    fun buildHyperOsAutostartIntent(context: Context): Intent {
        val miuiIntent = Intent().apply {
            component = ComponentName(
                "com.miui.securitycenter",
                "com.miui.permcenter.autostart.AutoStartManagementActivity",
            )
        }
        return if (miuiIntent.resolveActivity(context.packageManager) != null) {
            miuiIntent
        } else {
            buildAppDetailsIntent(context)
        }
    }

    fun buildHyperOsBatteryIntent(context: Context): Intent {
        val powerKeeper = Intent().apply {
            component = ComponentName(
                "com.miui.powerkeeper",
                "com.miui.powerkeeper.ui.HiddenAppsConfigActivity",
            )
            putExtra("package_name", context.packageName)
            putExtra("package_label", context.getString(R.string.app_name))
        }
        return if (powerKeeper.resolveActivity(context.packageManager) != null) {
            powerKeeper
        } else {
            buildAppDetailsIntent(context)
        }
    }

    fun buildAppDetailsIntent(context: Context): Intent {
        return Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.parse("package:${context.packageName}")
        }
    }
}
