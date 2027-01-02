package id.eduos.portal

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.ActivityManager
import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject
import java.io.File

class MainActivity : AppCompatActivity() {

    private lateinit var schoolStorage: SchoolStorage
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private lateinit var launcherContainer: ScrollView
    private lateinit var offlineContainer: LinearLayout
    private lateinit var schoolUrlInput: EditText
    private lateinit var schoolUrlError: TextView
    private lateinit var btnOpenSchool: Button
    private lateinit var btnCancelSwitch: Button
    private lateinit var recentSchoolsContainer: LinearLayout
    private lateinit var recentSchoolsList: LinearLayout
    private lateinit var appVersionLabel: TextView
    private lateinit var offlineDetailText: TextView

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraPhotoUri: Uri? = null
    private var pendingCameraPhotoFile: File? = null
    private var pendingCaptureParams: WebChromeClient.FileChooserParams? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var lastBackPressedAt: Long = 0L
    private var activeSchoolUrl: String = ""
    private var activeSchoolHost: String = ""
    private var exambroSessionToken: String = ""
    private var notifPermissionPrompted: Boolean = false

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> }

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val webReq = pendingWebPermissionRequest
            pendingWebPermissionRequest = null
            if (webReq != null) {
                if (granted) {
                    webReq.grant(webReq.resources)
                } else {
                    webReq.deny()
                    Toast.makeText(
                        this,
                        "Izin kamera ditolak. Aktifkan izin kamera di Pengaturan HP.",
                        Toast.LENGTH_SHORT
                    ).show()
                }
                return@registerForActivityResult
            }

            val captureParams = pendingCaptureParams
            pendingCaptureParams = null
            if (filePathCallback == null) return@registerForActivityResult

            if (granted) {
                launchDirectCameraOrFallback(captureParams)
            } else {
                Toast.makeText(
                    this,
                    "Izin kamera ditolak — membuka pemilih galeri/berkas sebagai alternatif.",
                    Toast.LENGTH_SHORT
                ).show()
                launchFileChooserWithOptionalCamera(captureParams, includeCameraInChooser = false)
            }
        }

    private val fcmTokenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val token = intent?.getStringExtra(EduOSMessagingService.EXTRA_FCM_TOKEN)?.trim().orEmpty()
            if (token.isNotEmpty()) {
                dispatchFcmTokenToWeb(token)
            }
        }
    }

    @Volatile
    var isExambroActive: Boolean = false
        private set

    private val filePickerLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = filePathCallback
            val cameraUri = pendingCameraPhotoUri
            val cameraFile = pendingCameraPhotoFile
            filePathCallback = null
            pendingCameraPhotoUri = null
            pendingCameraPhotoFile = null
            if (callback == null) return@registerForActivityResult

            if (result.resultCode == Activity.RESULT_OK) {
                val data = result.data
                val clipData = data?.clipData
                if (clipData != null && clipData.itemCount > 0) {
                    val uris = Array(clipData.itemCount) { i -> clipData.getItemAt(i).uri }
                    callback.onReceiveValue(uris)
                } else if (data?.data != null) {
                    callback.onReceiveValue(arrayOf(data.data!!))
                } else if (cameraUri != null && cameraFile != null && cameraFile.exists() && cameraFile.length() > 0L) {
                    callback.onReceiveValue(arrayOf(cameraUri))
                } else {
                    callback.onReceiveValue(null)
                }
            } else {
                try {
                    cameraFile?.delete()
                } catch (_: Exception) {
                    // ignore temp file cleanup error
                }
                callback.onReceiveValue(null)
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        schoolStorage = SchoolStorage(this)

        swipeRefresh = findViewById(R.id.swipeRefresh)
        webView = findViewById(R.id.webView)
        progressBar = findViewById(R.id.progressBar)
        launcherContainer = findViewById(R.id.schoolLauncherContainer)
        offlineContainer = findViewById(R.id.offlineContainer)
        schoolUrlInput = findViewById(R.id.schoolUrlInput)
        schoolUrlError = findViewById(R.id.schoolUrlError)
        btnOpenSchool = findViewById(R.id.btnOpenSchool)
        btnCancelSwitch = findViewById(R.id.btnCancelSwitch)
        recentSchoolsContainer = findViewById(R.id.recentSchoolsContainer)
        recentSchoolsList = findViewById(R.id.recentSchoolsList)
        appVersionLabel = findViewById(R.id.appVersionLabel)
        offlineDetailText = findViewById(R.id.offlineDetailText)

        appVersionLabel.text = "EduOS Universal v${BuildConfig.VERSION_NAME} · Siap Mode Ujian & Notif Suara"

        NotificationHelper.ensureChannels(this)
        ContextCompat.registerReceiver(
            this,
            fcmTokenReceiver,
            IntentFilter(EduOSMessagingService.ACTION_FCM_TOKEN_REFRESHED),
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
        initFcmTokenSafely()

        setupWebView()
        setupLauncherUi()
        setupOfflineUi()
        setupBackNavigation()

        val handledDeepLink = handleIncomingIntent(intent)
        if (!handledDeepLink) {
            val saved = schoolStorage.getSavedSchoolUrl()
            if (saved.isNotEmpty()) {
                openSchoolUrl(saved)
            } else {
                showLauncherScreen(allowCancel = false)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onDestroy() {
        try {
            unregisterReceiver(fcmTokenReceiver)
        } catch (_: Exception) {
            // ignore
        }
        super.onDestroy()
    }

    fun getCurrentFcmToken(): String {
        return schoolStorage.getFcmToken()
    }

    fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (notifPermissionPrompted) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            notifPermissionPrompted = true
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun initFcmTokenSafely() {
        try {
            if (FirebaseApp.getApps(this).isEmpty()) {
                return
            }
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                val clean = token?.trim().orEmpty()
                if (clean.isNotEmpty()) {
                    schoolStorage.saveFcmToken(clean)
                    dispatchFcmTokenToWeb(clean)
                }
            }
        } catch (_: Exception) {
            // Firebase google-services.json not bundled in this build; graceful in-app fallback remains active
        }
    }

    private fun dispatchFcmTokenToWeb(token: String) {
        val quoted = JSONObject.quote(token)
        val js = "window.dispatchEvent(new CustomEvent('eduos-fcm-token', { detail: $quoted }));"
        runOnUiThread {
            try {
                webView.evaluateJavascript(js, null)
            } catch (_: Exception) {
                // ignore when WebView not initialized yet
            }
        }
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
        if (isExambroActive) {
            notifyExambroViolation("app_backgrounded")
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus && isExambroActive) {
            notifyExambroViolation("window_focus_lost")
        }
    }

    override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean, newConfig: Configuration) {
        super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig)
        if (isInMultiWindowMode && isExambroActive) {
            notifyExambroViolation("multi_window_detected")
        }
    }

    fun isCurrentlyInMultiWindow(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            isInMultiWindowMode
        } else {
            false
        }
    }

    fun isLockTaskRunning(): Boolean {
        return try {
            val am = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.lockTaskModeState != ActivityManager.LOCK_TASK_MODE_NONE
            } else {
                @Suppress("DEPRECATION")
                am.isInLockTaskMode
            }
        } catch (_: Exception) {
            false
        }
    }

    fun setExambroMode(enable: Boolean, token: String) {
        isExambroActive = enable
        exambroSessionToken = if (enable) token.trim() else ""

        if (enable) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            swipeRefresh.isEnabled = false
            try {
                startLockTask()
            } catch (_: Exception) {
                // Screen pinning prompt may be unavailable on some ROMs; JS violation guards remain active
            }
            if (isCurrentlyInMultiWindow()) {
                notifyExambroViolation("multi_window_detected")
            }
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            swipeRefresh.isEnabled = true
            try {
                if (isLockTaskRunning()) {
                    stopLockTask()
                }
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private fun notifyExambroViolation(reason: String) {
        val safeReason = reason.replace("'", "")
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('eduos:exambro-violation', { detail: { reason: '$safeReason', ts: ${System.currentTimeMillis()} } }));",
                null
            )
        }
    }

    fun launchCustomTab(url: String) {
        val normalized = SchoolStorage.normalizeSchoolUrl(url, preserveQuery = true) ?: return
        // Use full Chrome browser (NOT Chrome Custom Tabs) for Google OAuth handoff.
        // Chrome Custom Tabs isolates window.opener, which causes Google GSI's
        // accounts.google.com/gsi/transform popup bridge to hang on a blank white screen.
        try {
            val chromeIntent = Intent(Intent.ACTION_VIEW, Uri.parse(normalized)).apply {
                setPackage("com.android.chrome")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(chromeIntent)
        } catch (_: Exception) {
            try {
                val browserIntent = Intent(Intent.ACTION_VIEW, Uri.parse(normalized)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(browserIntent)
            } catch (_: Exception) {
                try {
                    val colorParams = CustomTabColorSchemeParams.Builder()
                        .setToolbarColor(ContextCompat.getColor(this, R.color.eduos_primary))
                        .build()
                    val customTabsIntent = CustomTabsIntent.Builder()
                        .setShowTitle(true)
                        .setDefaultColorSchemeParams(colorParams)
                        .build()
                    customTabsIntent.launchUrl(this, Uri.parse(normalized))
                } catch (_: Exception) {
                    openExternalApp(normalized)
                }
            }
        }
    }

    fun openExternalApp(url: String) {
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            startActivity(intent)
        } catch (_: Exception) {
            Toast.makeText(this, "Tidak ada aplikasi untuk membuka tautan ini.", Toast.LENGTH_SHORT).show()
        }
    }

    fun showSchoolSwitcherFromWeb() {
        if (isExambroActive) {
            Toast.makeText(this, "Tidak dapat mengganti sekolah saat Mode Ujian aktif.", Toast.LENGTH_SHORT).show()
            return
        }
        showLauncherScreen(allowCancel = activeSchoolUrl.isNotEmpty())
    }

    private fun sanitizeSpaDeepLinkPath(rawPath: String, fallback: String = "/app"): String {
        val cleaned = rawPath.trim()
        if (
            cleaned.isEmpty() ||
            !cleaned.startsWith("/") ||
            cleaned.startsWith("//") ||
            cleaned.contains("\\") ||
            cleaned.any { it.code < 0x20 || it.code == 0x7f } ||
            cleaned.startsWith("/api/", ignoreCase = true) ||
            cleaned.startsWith("/uploads/", ignoreCase = true)
        ) {
            return fallback
        }
        val allowedPrefixes = listOf("/app", "/ujian", "/ppdb", "/login", "/s/")
        val ok = allowedPrefixes.any { prefix ->
            cleaned == prefix ||
                cleaned.startsWith("$prefix/") ||
                cleaned.startsWith("$prefix?") ||
                cleaned.startsWith("$prefix#") ||
                (prefix == "/s/" && cleaned.startsWith("/s/"))
        }
        return if (ok) cleaned.take(240) else fallback
    }

    private fun handleIncomingIntent(incoming: Intent?): Boolean {
        val notifDeepLink = incoming?.getStringExtra(NotificationHelper.EXTRA_DEEP_LINK)?.trim().orEmpty()
        if (notifDeepLink.isNotEmpty()) {
            // Never allow notification deep links to escape an active CBT Exambro exam session
            if (isExambroActive) return true
            val savedOrigin = SchoolStorage.extractOrigin(activeSchoolUrl)
                ?: SchoolStorage.extractOrigin(schoolStorage.getSavedSchoolUrl())
            if (!savedOrigin.isNullOrEmpty()) {
                val safePath = sanitizeSpaDeepLinkPath(notifDeepLink, "/app")
                if (activeSchoolUrl.isEmpty()) {
                    activeSchoolUrl = savedOrigin
                    activeSchoolHost = Uri.parse(savedOrigin).host?.lowercase().orEmpty()
                }
                showWebViewScreen()
                loadWithAppHeaders("$savedOrigin$safePath")
                return true
            }
        }

        val data: Uri = incoming?.data ?: return false
        if (data.scheme?.lowercase() != "eduos") return false

        when (data.host?.lowercase()) {
            "auth-callback" -> {
                // Never allow external auth callbacks while CBT Exambro kiosk mode is active
                if (isExambroActive) return true
                val code = data.getQueryParameter("code")?.trim().orEmpty()
                val originParam = data.getQueryParameter("origin")?.trim().orEmpty()
                val nextParam = sanitizeSpaDeepLinkPath(
                    data.getQueryParameter("next")?.trim().orEmpty(),
                    "/login"
                )
                val configuredOrigin = SchoolStorage.extractOrigin(activeSchoolUrl)
                    ?: SchoolStorage.extractOrigin(schoolStorage.getSavedSchoolUrl())
                val requestedOrigin = SchoolStorage.extractOrigin(originParam)

                // Always lock auth-callback to the already-configured school origin (never trust arbitrary attacker origin)
                val safeOrigin = if (!configuredOrigin.isNullOrEmpty()) {
                    if (requestedOrigin != null && !requestedOrigin.equals(configuredOrigin, ignoreCase = true)) {
                        Toast.makeText(this, "Callback login ditolak: domain tidak cocok dengan sekolah aktif.", Toast.LENGTH_LONG).show()
                        return true
                    }
                    configuredOrigin
                } else {
                    requestedOrigin
                }

                if (code.isNotEmpty() && !safeOrigin.isNullOrEmpty()) {
                    if (activeSchoolUrl.isEmpty()) {
                        schoolStorage.saveSchoolUrl(safeOrigin)
                        activeSchoolUrl = safeOrigin
                        activeSchoolHost = Uri.parse(safeOrigin).host?.lowercase().orEmpty()
                    }
                    val redeemUrl = "$safeOrigin/api/auth/mobile-handoff/redeem?code=${Uri.encode(code)}&next=${Uri.encode(nextParam)}"
                    showWebViewScreen()
                    loadWithAppHeaders(redeemUrl)
                    return true
                }
            }
            "open" -> {
                if (isExambroActive) return true
                val targetUrl = data.getQueryParameter("url")?.trim().orEmpty()
                val normalized = SchoolStorage.normalizeSchoolUrl(targetUrl) ?: return true
                val configuredOrigin = SchoolStorage.extractOrigin(activeSchoolUrl)
                    ?: SchoolStorage.extractOrigin(schoolStorage.getSavedSchoolUrl())
                val targetOrigin = SchoolStorage.extractOrigin(normalized) ?: return true

                // Open seamlessly only if it matches the already-configured school origin; otherwise require explicit user confirmation
                if (!configuredOrigin.isNullOrEmpty() && targetOrigin.equals(configuredOrigin, ignoreCase = true)) {
                    openSchoolUrl(normalized)
                    return true
                }

                AlertDialog.Builder(this)
                    .setTitle("Buka Portal Sekolah?")
                    .setMessage("Tautan eksternal ingin membuka alamat portal berikut:\n\n$normalized\n\nPastikan alamat ini benar milik sekolah Anda sebelum melanjutkan.")
                    .setPositiveButton("Buka & Simpan") { _, _ ->
                        val saved = schoolStorage.saveSchoolUrl(normalized)
                        if (saved != null) {
                            openSchoolUrl(saved)
                        }
                    }
                    .setNegativeButton("Batal", null)
                    .show()
                return true
            }
        }
        return false
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = "$userAgentString EduOSApp/Android/${BuildConfig.VERSION_NAME}"
        }

        webView.addJavascriptInterface(EduOSBridge(this), "EduOSNative")

        swipeRefresh.setColorSchemeColors(ContextCompat.getColor(this, R.color.eduos_primary))
        swipeRefresh.setOnRefreshListener {
            if (!isExambroActive) {
                webView.reload()
            } else {
                swipeRefresh.isRefreshing = false
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                progressBar.progress = newProgress
                progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val originHost = request.origin?.host?.lowercase().orEmpty()
                val isTrustedOrigin = activeSchoolHost.isNotEmpty() &&
                    (originHost == activeSchoolHost || originHost.endsWith(".$activeSchoolHost"))
                if (!isTrustedOrigin) {
                    request.deny()
                    return
                }

                val wantsCamera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                if (!wantsCamera) {
                    request.deny()
                    return
                }

                val granted = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    runOnUiThread { request.grant(request.resources) }
                } else {
                    pendingWebPermissionRequest?.deny()
                    pendingWebPermissionRequest = request
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                pendingCameraPhotoUri = null
                pendingCameraPhotoFile = null
                pendingCaptureParams = null

                val acceptTypes = fileChooserParams?.acceptTypes.orEmpty()
                    .map { it.trim().lowercase() }
                    .filter { it.isNotEmpty() }
                val acceptsImage = acceptTypes.isEmpty() || acceptTypes.any {
                    it == "*/*" || it.startsWith("image/") || it in setOf(".jpg", ".jpeg", ".png", ".webp")
                }
                val wantsDirectCamera = fileChooserParams?.isCaptureEnabled == true && acceptsImage

                if (wantsDirectCamera) {
                    val hasCameraPerm = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.CAMERA
                    ) == PackageManager.PERMISSION_GRANTED
                    if (hasCameraPerm) {
                        return launchDirectCameraOrFallback(fileChooserParams)
                    }
                    pendingCaptureParams = fileChooserParams
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    return true
                }

                val hasCameraPerm = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                return launchFileChooserWithOptionalCamera(
                    fileChooserParams,
                    includeCameraInChooser = acceptsImage && hasCameraPerm
                )
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val url = uri.toString()
                val scheme = uri.scheme?.lowercase().orEmpty()
                val host = uri.host?.lowercase().orEmpty()

                if (scheme == "eduos") {
                    handleIncomingIntent(Intent(Intent.ACTION_VIEW, uri))
                    return true
                }

                // Never pass raw accounts.google.com popup URLs out of WebView (causes blank gsi/transform).
                // Redirect cleanly to the school's mobileHandoff login page in full Chrome instead.
                if (host == "accounts.google.com") {
                    val currentUrl = view?.url ?: activeSchoolUrl
                    val safeOrigin = SchoolStorage.extractOrigin(currentUrl)
                        ?: SchoolStorage.extractOrigin(activeSchoolUrl)
                    if (!safeOrigin.isNullOrEmpty()) {
                        val currentPath = try {
                            Uri.parse(currentUrl).encodedPath?.takeIf { it.contains("/login") } ?: "/login"
                        } catch (_: Exception) {
                            "/login"
                        }
                        launchCustomTab("$safeOrigin$currentPath?mobileHandoff=1")
                    }
                    return true
                }

                // External native apps (WhatsApp, tel, mailto, Google Drive, YouTube, AI Studio)
                if (scheme in setOf("tel", "mailto", "whatsapp", "intent") ||
                    host == "wa.me" ||
                    host.endsWith(".whatsapp.com") ||
                    host == "api.whatsapp.com" ||
                    host == "drive.google.com" ||
                    host == "docs.google.com" ||
                    host == "youtu.be" ||
                    host.endsWith("youtube.com") ||
                    host == "aistudio.google.com"
                ) {
                    if (isExambroActive) {
                        Toast.makeText(this@MainActivity, "Tautan eksternal diblokir selama Mode Ujian.", Toast.LENGTH_SHORT).show()
                        return true
                    }
                    openExternalApp(url)
                    return true
                }

                // Keep school portal & same-root domain inside WebView
                if (scheme == "https" || (scheme == "http" && (host == "localhost" || host == "10.0.2.2"))) {
                    if (activeSchoolHost.isNotEmpty() && (host == activeSchoolHost || host.endsWith(".$activeSchoolHost"))) {
                        return false
                    }
                }

                // Any other external website opens safely in external browser (blocked in Exambro)
                if (isExambroActive) {
                    Toast.makeText(this@MainActivity, "Navigasi keluar portal diblokir selama Mode Ujian.", Toast.LENGTH_SHORT).show()
                    return true
                }
                openExternalApp(url)
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                offlineContainer.visibility = View.GONE
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                swipeRefresh.isRefreshing = false
                progressBar.visibility = View.GONE
                CookieManager.getInstance().flush()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) {
                    swipeRefresh.isRefreshing = false
                    progressBar.visibility = View.GONE
                    offlineDetailText.text =
                        "Gagal memuat $activeSchoolUrl.\nPastikan internet aktif dan alamat portal sekolah benar."
                    offlineContainer.visibility = View.VISIBLE
                }
            }
        }

        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (isExambroActive) {
                Toast.makeText(this, "Unduhan dinonaktifkan selama Mode Ujian.", Toast.LENGTH_SHORT).show()
                return@setDownloadListener
            }
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                openExternalApp(url)
                return@setDownloadListener
            }
            try {
                val request = DownloadManager.Request(Uri.parse(url))
                val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                request.setMimeType(mimeType)
                val cookies = CookieManager.getInstance().getCookie(url)
                if (!cookies.isNullOrEmpty()) {
                    request.addRequestHeader("Cookie", cookies)
                }
                request.addRequestHeader("User-Agent", userAgent)
                request.setTitle(fileName)
                request.setDescription("Mengunduh berkas dari EduOS")
                request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(request)
                Toast.makeText(this, "Mengunduh $fileName...", Toast.LENGTH_SHORT).show()
            } catch (_: Exception) {
                openExternalApp(url)
            }
        }
    }

    private fun setupLauncherUi() {
        btnOpenSchool.setOnClickListener {
            submitSchoolUrlFromInput()
        }

        schoolUrlInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                submitSchoolUrlFromInput()
                true
            } else {
                false
            }
        }

        btnCancelSwitch.setOnClickListener {
            if (activeSchoolUrl.isNotEmpty()) {
                showWebViewScreen()
            }
        }
    }

    private fun setupOfflineUi() {
        findViewById<Button>(R.id.btnRetryOffline).setOnClickListener {
            offlineContainer.visibility = View.GONE
            if (activeSchoolUrl.isNotEmpty()) {
                webView.reload()
            } else {
                showLauncherScreen(allowCancel = false)
            }
        }

        findViewById<Button>(R.id.btnChangeSchoolOffline).setOnClickListener {
            if (!isExambroActive) {
                showLauncherScreen(allowCancel = false)
            }
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (isExambroActive) {
                    Toast.makeText(
                        this@MainActivity,
                        "Tombol Kembali dikunci selama Mode Ujian berlangsung.",
                        Toast.LENGTH_SHORT
                    ).show()
                    return
                }

                if (launcherContainer.visibility == View.VISIBLE && activeSchoolUrl.isNotEmpty()) {
                    showWebViewScreen()
                    return
                }

                if (webView.canGoBack()) {
                    webView.goBack()
                    return
                }

                val now = System.currentTimeMillis()
                if (now - lastBackPressedAt < 2000L) {
                    finish()
                } else {
                    lastBackPressedAt = now
                    Toast.makeText(this@MainActivity, "Tekan sekali lagi untuk keluar.", Toast.LENGTH_SHORT).show()
                }
            }
        })
    }

    private fun submitSchoolUrlFromInput() {
        val raw = schoolUrlInput.text?.toString().orEmpty()
        val saved = schoolStorage.saveSchoolUrl(raw)
        if (saved == null) {
            schoolUrlError.text = "Alamat website tidak valid. Contoh yang benar: dipowagir.sch.id"
            schoolUrlError.visibility = View.VISIBLE
            return
        }
        schoolUrlError.visibility = View.GONE
        openSchoolUrl(saved)
    }

    private fun showLauncherScreen(allowCancel: Boolean) {
        launcherContainer.visibility = View.VISIBLE
        swipeRefresh.visibility = View.GONE
        offlineContainer.visibility = View.GONE
        btnCancelSwitch.visibility = if (allowCancel) View.VISIBLE else View.GONE
        schoolUrlError.visibility = View.GONE

        if (activeSchoolUrl.isNotEmpty()) {
            schoolUrlInput.setText(activeSchoolUrl.removePrefix("https://"))
        }

        val recents = schoolStorage.getRecentSchools()
        recentSchoolsList.removeAllViews()
        if (recents.isNotEmpty()) {
            recentSchoolsContainer.visibility = View.VISIBLE
            recents.forEach { url ->
                val btn = Button(this).apply {
                    text = url.removePrefix("https://")
                    isAllCaps = false
                    textAlignment = View.TEXT_ALIGNMENT_VIEW_START
                    setTextColor(ContextCompat.getColor(this@MainActivity, R.color.eduos_primary))
                    setOnClickListener {
                        schoolStorage.saveSchoolUrl(url)?.let { saved ->
                            openSchoolUrl(saved)
                        }
                    }
                }
                recentSchoolsList.addView(btn)
            }
        } else {
            recentSchoolsContainer.visibility = View.GONE
        }
    }

    private fun showWebViewScreen() {
        launcherContainer.visibility = View.GONE
        offlineContainer.visibility = View.GONE
        swipeRefresh.visibility = View.VISIBLE
    }

    private fun openSchoolUrl(url: String) {
        activeSchoolUrl = url
        activeSchoolHost = try {
            Uri.parse(url).host?.lowercase().orEmpty()
        } catch (_: Exception) {
            ""
        }
        showWebViewScreen()
        loadWithAppHeaders(url)
    }

    private fun createCameraCaptureIntent(): Intent? {
        return try {
            val captureDir = File(cacheDir, "camera_captures").apply {
                if (!exists()) mkdirs()
            }
            // Purge stale temporary photos older than 24h to keep app cache clean
            val cutoff = System.currentTimeMillis() - 24L * 60L * 60L * 1000L
            captureDir.listFiles()?.forEach { old ->
                if (old.isFile && old.lastModified() < cutoff) {
                    try {
                        old.delete()
                    } catch (_: Exception) {
                        // ignore
                    }
                }
            }

            val photoFile = File(captureDir, "eduos_surat_${System.currentTimeMillis()}.jpg")
            val photoUri = FileProvider.getUriForFile(
                this,
                "${BuildConfig.APPLICATION_ID}.fileprovider",
                photoFile
            )
            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                clipData = android.content.ClipData.newRawUri("", photoUri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            if (intent.resolveActivity(packageManager) == null) {
                return null
            }
            pendingCameraPhotoFile = photoFile
            pendingCameraPhotoUri = photoUri
            intent
        } catch (_: Exception) {
            pendingCameraPhotoFile = null
            pendingCameraPhotoUri = null
            null
        }
    }

    private fun launchDirectCameraOrFallback(params: WebChromeClient.FileChooserParams?): Boolean {
        val cameraIntent = createCameraCaptureIntent()
        if (cameraIntent != null) {
            return try {
                filePickerLauncher.launch(cameraIntent)
                true
            } catch (_: Exception) {
                pendingCameraPhotoFile = null
                pendingCameraPhotoUri = null
                launchFileChooserWithOptionalCamera(params, includeCameraInChooser = false)
            }
        }
        return launchFileChooserWithOptionalCamera(params, includeCameraInChooser = false)
    }

    private fun launchFileChooserWithOptionalCamera(
        params: WebChromeClient.FileChooserParams?,
        includeCameraInChooser: Boolean
    ): Boolean {
        return try {
            val baseIntent = try {
                params?.createIntent()
            } catch (_: Exception) {
                null
            } ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
            }

            if (includeCameraInChooser) {
                val cameraIntent = createCameraCaptureIntent()
                if (cameraIntent != null) {
                    val chooser = Intent(Intent.ACTION_CHOOSER).apply {
                        putExtra(Intent.EXTRA_INTENT, baseIntent)
                        putExtra(Intent.EXTRA_TITLE, "Ambil Foto atau Pilih Berkas")
                        putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(cameraIntent))
                    }
                    filePickerLauncher.launch(chooser)
                    return true
                }
            }

            filePickerLauncher.launch(baseIntent)
            true
        } catch (_: Exception) {
            filePathCallback?.onReceiveValue(null)
            filePathCallback = null
            pendingCameraPhotoFile = null
            pendingCameraPhotoUri = null
            Toast.makeText(this, "Gagal membuka kamera atau pemilih berkas.", Toast.LENGTH_SHORT).show()
            false
        }
    }

    private fun loadWithAppHeaders(url: String) {
        val headers = mutableMapOf(
            "X-EduOS-App" to "Android/${BuildConfig.VERSION_NAME}"
        )
        if (isExambroActive && exambroSessionToken.isNotEmpty()) {
            headers["X-EduOS-Exambro"] = exambroSessionToken
        }
        webView.loadUrl(url, headers)
    }
}
