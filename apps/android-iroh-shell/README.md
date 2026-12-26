# Android Lightweight `iroh` Tunnel Shell (`apps/android-iroh-shell`)

Minimal Kotlin Android shell that pairs with a PC Workbench Gateway over `workbench/pair/v1`, keeps an encrypted 1-RTT QUIC loopback tunnel (`workbench/tcp-tunnel/v1`) pinned to `127.0.0.1:43080`, and launches `dsh web` inside Chrome Custom Tabs (zero frontend duplication).

## Key Design Invariants

- **Fixed Loopback Port (`127.0.0.1:43080`)**: Preserves `window.isSecureContext === true` and 30-day DSH web login cookies across WiFi ↔ 5G switches and app restarts. Non-loopback bindings are rejected fail-closed in Rust (`NON_LOOPBACK_HOST_FORBIDDEN`).
- **Android 15/16 `specialUse` Foreground Service**: Declares `FOREGROUND_SERVICE_SPECIAL_USE` + `PROPERTY_SPECIAL_USE_FGS_SUBTYPE` and implements defensive `onTimeout(startId, fgsType)` to shut down cleanly.
- **Seamless WiFi ↔ 5G Migration**: `ConnectivityManager.NetworkCallback` debounces interface transitions and calls `AndroidIrohTunnel.networkChange()` -> `iroh::Endpoint::network_change().await`.
- **Android JNI DNS Context**: `IrohBridge.nativeInitAndroidContext(applicationContext)` invokes `iroh::dns::install_android_jni_context` before endpoint bind.
- **Fail-Closed Pairing**: Uses dedicated rate-limited ALPN `workbench/pair/v1` with a 60s single-use token; the PC Owner must still approve the verified Ed25519 `EndpointId` before `workbench/tcp-tunnel/v1` is admitted.

## Xiaomi HyperOS / MIUI Keep-Alive Checklist

1. Grant **Notifications** (`POST_NOTIFICATIONS`) on Android 13+.
2. Request **Ignore Battery Optimizations** (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`).
3. **App Info → Battery saver → No restrictions (无限制)**.
4. **Security → Permissions → Autostart (自启动)** → enable **Workbench Tunnel**.
5. Lock the app card in Recents overview (锁定后台).

## Building (CI / Local with Android SDK + NDK)

Automated builds run via `.github/workflows/android-build.yml` (`ubuntu-latest`, JDK 17, Android SDK 35 / NDK 27, `cargo-ndk`, UniFFI bindgen, `readelf` & `aapt2` verification).

```bash
cargo ndk -t arm64-v8a -p 26 -o apps/android-iroh-shell/app/src/main/jniLibs \
  build --release --manifest-path packages/transport-iroh/uniffi/Cargo.toml

cargo run --manifest-path packages/transport-iroh/uniffi/Cargo.toml \
  --bin uniffi-bindgen -- generate \
  --library apps/android-iroh-shell/app/src/main/jniLibs/arm64-v8a/libworkbench_iroh_uniffi.so \
  --language kotlin \
  --out-dir apps/android-iroh-shell/app/src/main/java

cd apps/android-iroh-shell && gradle assembleDebug
```
