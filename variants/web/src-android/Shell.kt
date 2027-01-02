package eu.glacierpane.shell

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.PersistableBundle
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.Process
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.system.Os
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileNotFoundException
import kotlin.concurrent.thread

@InvokeArg
class ChooseArgs {
  var kind: String = "file"
  var multiple: Boolean = false
  var extensions: Array<String> = arrayOf()
  var name: String? = null
}

@InvokeArg
class PathArgs {
  lateinit var path: String
  var write: Boolean = false
}

@InvokeArg
class AddressArgs {
  lateinit var address: String
}

@InvokeArg
class MediaArgs {
  lateinit var channel: Channel
}

@InvokeArg
class SecretArgs {
  var name: String = ""
  var value: String = ""
  var title: String = ""
  var subtitle: String? = null
  var cancel: String? = null
}

@InvokeArg
class StoreArgs {
  var text: String = ""
  var secret: Boolean = false
  var clearAfter: Long? = null
}

@InvokeArg
class BrightArgs {
  var on: Boolean = false
}

@InvokeArg
class AutofillArgs {
  var request: String = ""
  /** JSON: {field: value} */
  var values: String = "{}"
  var cancel: Boolean = false
}

@InvokeArg
class AutofillOfferArgs {
  var request: String = ""
  /** JSON: [{id, title, subtitle?}] */
  var entries: String = "[]"
}

/**
 * The part of the app that talks to Android (called from `src/lib.rs` and `src/sound.rs`): files and folders, media
 * controls (`Media.kt`), background and quitting.
 *
 * Files and folders of the phone (D-045): the system's picker, then direct access.
 *
 * Android hands out “content://” addresses instead of paths. The app still gets paths as on the desktop
 * (`/storage/emulated/0/Download/Song.mp3`); this file records which address belongs to which path. The permission
 * is permanent, so a remembered path still works after a restart. For files without a path (cloud storage) there is
 * a substitute: `/documents/<id>/<name>`.
 */
@TauriPlugin
class Shell(private val activity: Activity) : Plugin(activity) {
  private val resolver get() = activity.contentResolver
  /** Permanent: path → address of a chosen file (“d:”) or folder (“o:”). */
  private val known = activity.getSharedPreferences("glacierpane-files", Context.MODE_PRIVATE)
  /** Files from folders that were read: path → address. */
  private val fromFolders = java.util.concurrent.ConcurrentHashMap<String, Uri>()

  // --- The system's picker ---------------------------------------------------------------
  @Command
  fun choose(invoke: Invoke) {
    val a = invoke.parseArgs(ChooseArgs::class.java)
    val intent = when (a.kind) {
      "folder" -> Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
      "save" -> Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        val name = a.name ?: ("Untitled" + (a.extensions.firstOrNull()?.let { ".$it" } ?: ""))
        type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
        putExtra(Intent.EXTRA_TITLE, name)
      }
      else -> Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
        types(a.extensions)?.let { putExtra(Intent.EXTRA_MIME_TYPES, it) }
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, a.multiple)
      }
    }
    intent.addFlags(READ or WRITE or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
    try {
      startActivityForResult(invoke, intent, "chosen")
    } catch (e: Exception) {
      invoke.reject("Choosing a file is not possible: ${e.message}")
    }
  }

  @ActivityCallback
  fun chosen(invoke: Invoke, result: ActivityResult) {
    val data = result.data
    val addresses = mutableListOf<Uri>()
    if (result.resultCode == Activity.RESULT_OK && data != null) {
      val multiple = data.clipData
      if (multiple != null) for (i in 0 until multiple.itemCount) addresses.add(multiple.getItemAt(i).uri)
      else data.data?.let { addresses.add(it) }
    }
    val folder = invoke.parseArgs(ChooseArgs::class.java).kind == "folder"
    val rights = (data?.flags ?: 0) and (READ or WRITE)
    inBackground(invoke) {
      val paths = addresses.map { uri ->
        // Not every source allows permanent access; then it lasts until the app ends.
        try {
          if (rights != 0) resolver.takePersistableUriPermission(uri, rights)
        } catch (_: SecurityException) {
        }
        val path = if (folder) folderPath(uri) else filePath(uri)
        known.edit().putString((if (folder) "o:" else "d:") + path, uri.toString()).apply()
        path
      }
      JSObject().put("paths", JSArray.from(paths.toTypedArray()))
    }
  }

  // --- “Open with” and sharing (files.open, D-060) --------------------------------------------
  private var openedChannel: Channel? = null
  private val openedWaiting = mutableListOf<String>()

  /** Addresses with a scheme of the app (url.opened, D-064); the manifest lets only these through. */
  private var addressChannel: Channel? = null
  private val addressesWaiting = mutableListOf<String>()

  @Command
  fun connectAddress(invoke: Invoke) {
    val channel = invoke.parseArgs(MediaArgs::class.java).channel
    synchronized(addressesWaiting) {
      addressChannel = channel
      addressesWaiting.forEach { channel.send(JSObject().put("address", it)) }
      addressesWaiting.clear()
    }
    invoke.resolve(JSObject())
  }

  private fun addressOpened(address: String) {
    synchronized(addressesWaiting) {
      val channel = addressChannel
      if (channel == null) addressesWaiting.add(address) else channel.send(JSObject().put("address", address))
    }
  }

  override fun load(webView: android.webkit.WebView) {
    super.load(webView)
    // From the list of recent apps the old call arrives once more: do not open it again.
    val intent = activity.intent
    if (intent != null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) opened(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    opened(intent)
  }

  @Suppress("DEPRECATION")
  private fun opened(intent: Intent) {
    val addresses = when (intent.action) {
      Intent.ACTION_VIEW -> listOf(intent.data)
      Intent.ACTION_SEND -> listOf(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
      Intent.ACTION_SEND_MULTIPLE -> intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM) ?: listOf()
      else -> return
    }
    // Done: if the interface is rebuilt, the file should not arrive a second time.
    activity.intent = Intent(Intent.ACTION_MAIN)
    val own = intent.data?.takeIf { intent.action == Intent.ACTION_VIEW && it.scheme !in setOf(null, "content", "file") }
    if (own != null) return addressOpened(own.toString())
    // Only content://, and nothing of our own: another app must not pass our own files to us.
    val foreign = addresses.filterNotNull().filter { it.scheme == "content" && it.authority?.startsWith(activity.packageName) != true }
    if (foreign.isEmpty()) return
    thread {
      val paths = foreign.mapNotNull { uri ->
        try {
          val path = if (DocumentsContract.isDocumentUri(activity, uri)) filePath(uri) else fallback(uri, name(uri))
          fromFolders[path] = uri
          path
        } catch (e: Exception) {
          android.util.Log.w("glacierpane", "File not readable: $uri", e)
          null
        }
      }
      synchronized(openedWaiting) {
        val channel = openedChannel
        if (channel == null) openedWaiting.addAll(paths) else if (paths.isNotEmpty()) channel.send(JSObject().put("paths", JSArray.from(paths.toTypedArray())))
      }
    }
  }

  @Command
  fun connectOpened(invoke: Invoke) {
    val channel = invoke.parseArgs(MediaArgs::class.java).channel
    synchronized(openedWaiting) {
      openedChannel = channel
      if (openedWaiting.isNotEmpty()) channel.send(JSObject().put("paths", JSArray.from(openedWaiting.toTypedArray())))
      openedWaiting.clear()
    }
    invoke.resolve(JSObject())
  }

  /** Screen of this app bright and awake (barcodes at the entrance, D-059); only while it is in front. */
  @Command
  fun bright(invoke: Invoke) {
    val on = invoke.parseArgs(BrightArgs::class.java).on
    activity.runOnUiThread {
      val w = activity.window
      val awake = android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
      if (on) w.addFlags(awake) else w.clearFlags(awake)
      w.attributes = w.attributes.apply {
        screenBrightness = if (on) android.view.WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_FULL else android.view.WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
      }
      invoke.resolve(JSObject())
    }
  }

  // --- Reading -----------------------------------------------------------------------------
  /** Opens a file and passes it (file descriptor) to the Rust part, which reads it. */
  @Command
  fun open(invoke: Invoke) {
    val a = invoke.parseArgs(PathArgs::class.java)
    val path = a.path
    inBackground(invoke) {
      val uri = address(path)
      val file = if (uri != null) {
        resolver.openFileDescriptor(uri, if (a.write) "wt" else "r")
      } else {
        // Not a chosen path, e.g. a file in the app's own folder.
        val kind = if (a.write) ParcelFileDescriptor.MODE_WRITE_ONLY or ParcelFileDescriptor.MODE_CREATE or ParcelFileDescriptor.MODE_TRUNCATE else ParcelFileDescriptor.MODE_READ_ONLY
        ParcelFileDescriptor.open(File(path), kind)
      }
      JSObject().put("fd", (file ?: throw FileNotFoundException(path)).detachFd())
    }
  }

  /** All files of a chosen folder, also from subfolders; except hidden ones. */
  @Command
  fun list(invoke: Invoke) {
    val path = invoke.parseArgs(PathArgs::class.java).path.trimEnd('/')
    inBackground(invoke) {
      val (root, tree) = treeClosed(path) ?: throw FileNotFoundException("not a chosen folder: $path")
      val files = JSArray()
      for (d in read(root, tree)) {
        if (!d.path.startsWith("$path/")) continue
        files.put(JSObject().put("path", d.path).put("relative", d.path.substring(path.length + 1)).put("size", d.size))
      }
      JSObject().put("files", files)
    }
  }

  private class Entry(val path: String, val size: Long)

  private fun read(root: String, tree: Uri): List<Entry> {
    val files = mutableListOf<Entry>()
    val opened = ArrayDeque(listOf(root to DocumentsContract.getTreeDocumentId(tree)))
    val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE)
    while (opened.isNotEmpty()) {
      val (folder, id) = opened.removeFirst()
      resolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, id), columns, null, null, null)?.use { c ->
        while (c.moveToNext()) {
          val name = c.getString(1) ?: continue
          if (name.startsWith(".")) continue
          val path = "$folder/$name"
          if (c.getString(2) == Document.MIME_TYPE_DIR) {
            opened.add(path to c.getString(0))
          } else {
            fromFolders[path] = DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0))
            files.add(Entry(path, if (c.isNull(3)) 0 else c.getLong(3)))
          }
        }
      }
    }
    return files
  }

  private fun address(path: String): Uri? {
    known.getString("d:$path", null)?.let { return Uri.parse(it) }
    fromFolders[path]?.let { return it }
    // After a restart: a file from a folder chosen earlier.
    val (root, tree) = treeClosed(path) ?: return null
    read(root, tree)
    return fromFolders[path]
  }

  /** The chosen folder that contains `path` (or is that path itself). */
  private fun treeClosed(path: String): Pair<String, Uri>? =
    known.all.keys.filter { it.startsWith("o:") }.map { it.substring(2) }
      .filter { path == it || path.startsWith("$it/") }
      .maxByOrNull { it.length }
      ?.let { it to Uri.parse(known.getString("o:$it", null)) }

  // --- Address → path ------------------------------------------------------------------------
  private fun filePath(uri: Uri): String {
    val name = name(uri)
    val id = DocumentsContract.getDocumentId(uri)
    storagePath(uri, id)?.let { return it }
    // If the file is in the phone's storage, the opened file reveals its path.
    if (uri.authority in LOCAL) {
      try {
        resolver.openFileDescriptor(uri, "r")?.use { d ->
          val path = Os.readlink("/proc/self/fd/${d.fd}").replace(Regex("^/(data/media|mnt/user/\\d+/emulated)/"), "/storage/emulated/")
          if (path.startsWith("/storage/") && path.endsWith("/$name")) return path
        }
      } catch (_: Exception) {
      }
    }
    return fallback(uri, name)
  }

  private fun folderPath(tree: Uri): String {
    val id = DocumentsContract.getTreeDocumentId(tree)
    return storagePath(tree, id) ?: fallback(tree, name(DocumentsContract.buildDocumentUriUsingTree(tree, id)))
  }

  /** “primary:Music/Song.mp3” → /storage/emulated/0/Music/Song.mp3; “raw:/storage/…” already contains the path. */
  private fun storagePath(uri: Uri, id: String): String? {
    if (id.startsWith("raw:/")) return id.substring(4)
    if (uri.authority != STORAGE) return null
    val (drive, rest) = id.split(":", limit = 2).takeIf { it.size == 2 } ?: return null
    val root = if (drive == "primary") "/storage/emulated/0" else "/storage/$drive"
    return "$root/$rest".trimEnd('/')
  }

  private fun fallback(uri: Uri, name: String) = "/documents/${Integer.toHexString(uri.toString().hashCode())}/$name"

  private fun name(uri: Uri): String {
    val name = resolver.query(uri, arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
    return (name ?: uri.lastPathSegment ?: "file").replace('/', '_')
  }

  /**
   * Extensions → MIME types for the picker; `null` = show everything. For sound, images and video the whole group:
   * Android often classifies files differently than its own table (wav: audio/x-wav).
   */
  private fun types(extensions: Array<String>): Array<String>? {
    if (extensions.isEmpty()) return null
    val types = extensions.map { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it.lowercase()) ?: "application/octet-stream" }
    return types.map { if (it.substringBefore('/') in GROUPS) "${it.substringBefore('/')}/*" else it }.distinct().toTypedArray()
  }

  // --- Secrets (secret.*, D-051) -----------------------------------------------------------------
  @Command
  fun checkSecret(invoke: Invoke) = invoke.resolve(Secrets.check(activity))

  @Command
  fun storeSecret(invoke: Invoke) {
    val a = invoke.parseArgs(SecretArgs::class.java)
    val act = activity as? androidx.fragment.app.FragmentActivity ?: return invoke.reject("Not a FragmentActivity", "unavailable")
    Secrets.store(act, a.name, a.value, Confirmation(a.title, a.subtitle, a.cancel), { invoke.resolve(JSObject()) }, { invoke.reject(it.message, it.code) })
  }

  @Command
  fun fetchSecret(invoke: Invoke) {
    val a = invoke.parseArgs(SecretArgs::class.java)
    val act = activity as? androidx.fragment.app.FragmentActivity ?: return invoke.reject("Not a FragmentActivity", "unavailable")
    Secrets.fetch(act, a.name, Confirmation(a.title, a.subtitle, a.cancel), { invoke.resolve(JSObject().put("value", it)) }, { invoke.reject(it.message, it.code) })
  }

  @Command
  fun deleteSecret(invoke: Invoke) {
    Secrets.remove(activity, invoke.parseArgs(SecretArgs::class.java).name)
    invoke.resolve(JSObject())
  }

  // --- Clipboard (clipboard.write, D-054) -----------------------------------------------------------
  @Command
  fun writeClipboard(invoke: Invoke) {
    val a = invoke.parseArgs(StoreArgs::class.java)
    Handler(Looper.getMainLooper()).post {
      try {
        val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = ClipData.newPlainText(if (a.secret) "secret" else "text", a.text)
        // Android 13+: hides the system's preview; keyboards do not offer it as a suggestion.
        if (a.secret) clip.description.extras = PersistableBundle().apply {
          putBoolean(if (Build.VERSION.SDK_INT >= 33) ClipDescription.EXTRA_IS_SENSITIVE else "android.content.extra.IS_SENSITIVE", true)
        }
        cm.setPrimaryClip(clip)
        a.clearAfter?.let { sec ->
          Handler(Looper.getMainLooper()).postDelayed({
            try {
              // Clear only if our text is still in it (reading works only in the foreground; otherwise it stays).
              val now = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
              if (now == a.text) {
                if (Build.VERSION.SDK_INT >= 28) cm.clearPrimaryClip() else cm.setPrimaryClip(ClipData.newPlainText("", ""))
              }
            } catch (_: Exception) {}
          }, sec * 1000)
        }
        invoke.resolve(JSObject())
      } catch (e: Exception) {
        invoke.reject(e.message ?: "Clipboard", "failed")
      }
    }
  }

  // --- Autofill (autofill.*, D-052) ----------------------------------------------------------------
  private var enablePending: Invoke? = null

  @Command
  fun connectAutofill(invoke: Invoke) {
    AutofillBroker.app = activity
    AutofillBroker.connect(invoke.parseArgs(MediaArgs::class.java).channel)
    invoke.resolve(JSObject())
  }

  private fun autofillManager() =
    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) activity.getSystemService(android.view.autofill.AutofillManager::class.java) else null

  /** Is the service in this app's manifest? */
  private fun autofillInManifest(): Boolean = try {
    activity.packageManager.getServiceInfo(android.content.ComponentName(activity, GlacierpaneAutofillService::class.java), 0)
    true
  } catch (e: Exception) {
    false
  }

  @Command
  fun autofillStatus(invoke: Invoke) {
    val m = autofillManager()
    val available = m != null && m.isAutofillSupported && autofillInManifest()
    invoke.resolve(JSObject().put("available", available).put("enabled", available && m!!.hasEnabledAutofillServices()))
  }

  @Command
  fun enableAutofill(invoke: Invoke) {
    val m = autofillManager()
    if (m == null || !autofillInManifest()) return invoke.reject("There is no autofill in this app", "unsupported")
    if (m.hasEnabledAutofillServices()) return invoke.resolve(JSObject().put("enabled", true))
    val intent = Intent(android.provider.Settings.ACTION_REQUEST_SET_AUTOFILL_SERVICE).setData(Uri.parse("package:${activity.packageName}"))
    enablePending = invoke
    startActivityForResult(invoke, intent, "autofillEnabled")
  }

  @ActivityCallback
  private fun autofillEnabled(invoke: Invoke, result: ActivityResult) {
    enablePending = null
    invoke.resolve(JSObject().put("enabled", autofillManager()?.hasEnabledAutofillServices() == true))
  }

  @Command
  fun answerAutofill(invoke: Invoke) {
    val a = invoke.parseArgs(AutofillArgs::class.java)
    val o = org.json.JSONObject(a.values)
    val values = o.keys().asSequence().associateWith { o.getString(it) }
    if (AutofillBroker.answer(a.request, if (a.cancel) null else values)) invoke.resolve(JSObject())
    else invoke.reject("The request is no longer valid", "expired")
  }

  @Command
  fun offerAutofill(invoke: Invoke) {
    val a = invoke.parseArgs(AutofillOfferArgs::class.java)
    val list = org.json.JSONArray(a.entries)
    val entries = (0 until list.length()).map { i ->
      val o = list.getJSONObject(i)
      AutofillBroker.Entry(o.getString("id"), o.optString("title"), o.optString("subtitle").ifEmpty { null })
    }
    if (AutofillBroker.offer(a.request, entries)) invoke.resolve(JSObject())
    else invoke.reject("The query is no longer valid", "expired")
  }

  // --- Media controls, background, quitting -----------------------------------------------------
  @Command
  fun connectMedia(invoke: Invoke) {
    val channel = invoke.parseArgs(MediaArgs::class.java).channel
    Media.command = { op, seconds -> channel.send(JSObject().put("op", op).also { o -> seconds?.let { o.put("seconds", it) } }) }
    invoke.resolve(JSObject())
  }

  @Command
  fun media(invoke: Invoke) {
    val status = invoke.parseArgs(Status::class.java)
    activity.runOnUiThread { Media.show(activity, status) }
    invoke.resolve(JSObject())
  }

  /** Open an address in the browser (or the app that handles it) – `url.open`. */
  @Command
  fun openAddress(invoke: Invoke) {
    val a = invoke.parseArgs(AddressArgs::class.java)
    try {
      activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(a.address)))
      invoke.resolve(JSObject())
    } catch (e: Exception) {
      invoke.reject("No browser for ${a.address}: ${e.message ?: e}")
    }
  }

  @Command
  fun background(invoke: Invoke) {
    activity.moveTaskToBack(true)
    invoke.resolve(JSObject())
  }

  @Command
  fun stop(invoke: Invoke) {
    invoke.resolve(JSObject())
    activity.runOnUiThread {
      MediaService.running?.stop(remove = true)
      activity.finishAndRemoveTask()
      // The next start should be a fresh one, as on the desktop.
      Handler(Looper.getMainLooper()).postDelayed({ Process.killProcess(Process.myPid()) }, 300)
    }
  }

  private fun inBackground(invoke: Invoke, work: () -> JSObject) {
    thread {
      try {
        invoke.resolve(work())
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.toString())
      }
    }
  }

  private companion object {
    const val READ = Intent.FLAG_GRANT_READ_URI_PERMISSION
    const val WRITE = Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    const val STORAGE = "com.android.externalstorage.documents"
    val LOCAL = setOf(STORAGE, "com.android.providers.downloads.documents", "com.android.providers.media.documents")
    val GROUPS = setOf("audio", "image", "video")
  }
}
