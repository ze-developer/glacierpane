package eu.glacierpane.shell

import android.app.Activity
import android.app.PendingIntent
import android.app.assist.AssistStructure
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BlendMode
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.service.autofill.AutofillService
import android.service.autofill.Dataset
import android.service.autofill.FillCallback
import android.service.autofill.FillRequest
import android.service.autofill.FillResponse
import android.service.autofill.InlinePresentation
import android.service.autofill.SaveCallback
import android.service.autofill.SaveRequest
import android.text.InputType
import android.view.View
import android.view.autofill.AutofillId
import android.view.autofill.AutofillManager
import android.view.autofill.AutofillValue
import android.widget.RemoteViews
import androidx.autofill.inline.v1.InlineSuggestionUi
import app.tauri.plugin.Channel
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.security.MessageDigest
import java.util.UUID
import java.util.regex.Pattern

/**
 * Autofill of the system (D-052, D-079): other apps and browsers ask for data for their fields.
 *
 * Flow: Android asks [GlacierpaneAutofillService] as soon as the user taps a field. The service looks for fields of the
 * kinds the app has chosen ([FieldNames]). The address of a page counts only from known browsers ([Browsers]). If the app is running, it silently asks which entries match (`autofill.query` →
 * `autofill.offer`, names only); it offers those, plus “<app> …” – in the list below the field and, from Android 11
 * on, in the keyboard bar. When the user taps one, Android starts [AutofillActivity], which reports the request to
 * the page ([AutofillBroker] → host → app: `autofill.request` with the package name or host name, and with `entry`
 * for an offered entry).
 * For “<app> …” it brings the app to the front right away; the app unlocks, lets the user choose and replies
 * (`autofill.fill`). For an entry it waits briefly for the reply and only brings the app to the front if none comes
 * (e.g. locked). The values go to Android as the result, Android fills them in, and the user is (back) in the other
 * app.
 *
 * The service is only in the manifest of apps that want it (the app's `autofill` detail).
 */
object AutofillBroker {
  class Request(
    val id: String,
    val app: String?,
    val appName: String?,
    val domain: String?,
    val kind: String,
    val fields: List<String>,
    val activity: AutofillActivity,
    val entry: String? = null,
  ) {
    /** The app was brought to the front (and has to go away again after the reply). */
    @Volatile var prefetched = false
  }

  /** An offered entry (without values). */
  class Entry(val id: String, val title: String, val subtitle: String?)

  private val opened = LinkedHashMap<String, Request>()
  /** Silent queries (`autofill.query`) waiting for `autofill.offer`. */
  private val ask = LinkedHashMap<String, (List<Entry>?) -> Unit>()
  private var channel: Channel? = null
  /** The app itself (activity of the page), to send it to the background after the reply. */
  var app: Activity? = null

  @Synchronized
  fun connect(k: Channel) {
    channel = k
    opened.values.forEach { report(k, it) }
  }

  @Synchronized
  fun fresh(a: Request) {
    opened[a.id] = a
    channel?.let { report(it, a) }
  }

  @Synchronized
  fun forget(id: String) {
    opened.remove(id)
  }

  /** Is the app's page connected (is the app running)? */
  @Synchronized
  fun connected() = channel != null

  /**
   * Silently ask the app what matches. `reply` comes exactly once: with the entries or with null (the app is not
   * running, does not answer in time, cancelled).
   */
  fun ask(app: String?, appName: String?, domain: String?, kind: String, fields: List<String>, wait: Long, abort: CancellationSignal, reply: (List<Entry>?) -> Unit) {
    val id = UUID.randomUUID().toString()
    val k = synchronized(this) {
      channel?.also { ask[id] = reply }
    } ?: return reply(null)
    val end = { synchronized(this) { ask.remove(id) }?.invoke(null); Unit }
    Handler(Looper.getMainLooper()).postDelayed(end, wait)
    abort.setOnCancelListener { end() }
    k.send(target(id, app, appName, domain, kind, fields).put("question", true))
  }

  /** The app's reply to a silent query. false: too late. */
  fun offer(id: String, entries: List<Entry>): Boolean {
    val reply = synchronized(this) { ask.remove(id) } ?: return false
    reply(entries)
    return true
  }

  private fun target(id: String, app: String?, appName: String?, domain: String?, kind: String, fields: List<String>): JSObject {
    val target = JSObject()
    app?.let { target.put("app", it) }
    appName?.let { target.put("appName", it.take(256)) }
    domain?.let { target.put("domain", it) }
    val list = JSArray()
    fields.forEach { list.put(it) }
    return JSObject().put("request", id).put("target", target).put("kind", kind).put("fields", list)
  }

  private fun report(k: Channel, a: Request) =
    k.send(target(a.id, a.app, a.appName, a.domain, a.kind, a.fields).also { o -> a.entry?.let { o.put("entry", it) } })

  /** The app's reply: values by field, null = cancelled. false: unknown request (expired). */
  @Synchronized
  fun answer(id: String, values: Map<String, String>?): Boolean {
    val a = opened.remove(id) ?: return false
    // First send the app away, then finish the activity: that way the other app is in front afterwards.
    if (a.prefetched) app?.runOnUiThread { app?.moveTaskToBack(true) }
    a.activity.stop(values)
    return true
  }
}

/** Invisible activity between Android and the app: waits for the app's reply. */
class AutofillActivity : Activity() {
  private var id: String? = null
  /** Field of the protocol → field of the other app. */
  private var ids: Map<String, AutofillId> = emptyMap()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    ids = (intent.getStringArrayExtra(FIELDS) ?: emptyArray()).zip(autofillIds(intent)).toMap()
    val fresh = UUID.randomUUID().toString()
    id = fresh
    val app = intent.getStringExtra(APP)
    val entry = intent.getStringExtra(ENTRY)
    val request = AutofillBroker.Request(fresh, app, app?.let { appName(it) }, intent.getStringExtra(DOMAIN), intent.getStringExtra(KIND) ?: "login", ids.keys.toList(), this, entry)
    this.request = request
    // Entry chosen and the app is running: wait briefly for the reply, show the app only after that.
    val immediately = entry == null || !AutofillBroker.connected()
    AutofillBroker.fresh(request)
    if (immediately) prefetch() else wait.postDelayed(::prefetch, WAIT_FOR_ENTRY)
  }

  private val wait = Handler(Looper.getMainLooper())
  private var request: AutofillBroker.Request? = null

  /** Bring the app to the front (if it is not running yet, it starts and fetches the request after connecting). */
  private fun prefetch() {
    if (id == null || isFinishing) return
    request?.prefetched = true
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
      startActivity(it)
    }
  }

  /** Display name of the other app (as on the home screen); null if Android does not reveal it. */
  private fun appName(appPackage: String): String? = try {
    packageManager.getApplicationLabel(packageManager.getApplicationInfo(appPackage, 0)).toString().trim().ifEmpty { null }
  } catch (_: Exception) {
    null
  }

  @Suppress("DEPRECATION")
  private fun autofillIds(i: Intent): List<AutofillId> =
    (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) i.getParcelableArrayListExtra(IDS, AutofillId::class.java) else i.getParcelableArrayListExtra(IDS)) ?: emptyList()

  /** Result for Android; null = cancelled. */
  fun stop(values: Map<String, String>?) = runOnUiThread {
    wait.removeCallbacksAndMessages(null)
    val filled = ids.filterKeys { values?.containsKey(it) == true }
    if (values == null || filled.isEmpty()) {
      setResult(RESULT_CANCELED)
    } else {
      val display = RemoteViews(packageName, android.R.layout.simple_list_item_1).apply { setTextViewText(android.R.id.text1, applicationInfo.loadLabel(packageManager)) }
      @Suppress("DEPRECATION")
      val ds = Dataset.Builder(display)
      filled.forEach { (name, id) -> ds.setValue(id, AutofillValue.forText(values[name])) }
      setResult(RESULT_OK, Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, ds.build()))
    }
    id = null
    finish()
  }

  override fun onDestroy() {
    id?.let { AutofillBroker.forget(it) } // ended without a reply (e.g. by the system)
    super.onDestroy()
  }

  companion object {
    const val KIND = "glacierpane.autofill.kind"
    const val FIELDS = "glacierpane.autofill.fields"
    const val IDS = "glacierpane.autofill.ids"
    const val APP = "glacierpane.autofill.app"
    const val DOMAIN = "glacierpane.autofill.domain"
    const val ENTRY = "glacierpane.autofill.entry"
    /** How long the app may take for a chosen entry before it is shown. */
    const val WAIT_FOR_ENTRY = 1500L
  }
}

/** The service the user selects as autofill in the settings. */
class GlacierpaneAutofillService : AutofillService() {
  override fun onFillRequest(request: FillRequest, abort: CancellationSignal, reply: FillCallback) {
    val structure = request.fillContexts.lastOrNull()?.structure ?: return reply.onSuccess(null)
    val app = structure.activityComponent.packageName
    if (app == packageName) return reply.onSuccess(null) // not in our own app
    val search = Fields(isBrowser(app))
    val f = search.search(structure, kinds()) ?: return reply.onSuccess(null)
    val page = search.page
    // Only encrypted pages, and those on this device.
    if (page != null && page.encrypted == false && page.domain !in LOCAL) return reply.onSuccess(null)

    val targetApp = if (page == null) app else null // Browser: the page counts, not the browser
    val targetName = targetApp?.let { p ->
      try { packageManager.getApplicationLabel(packageManager.getApplicationInfo(p, 0)).toString().trim().ifEmpty { null } } catch (_: Exception) { null }
    }
    // If the app is running, silently ask what matches (reply after WAIT ms at most, otherwise without entries).
    AutofillBroker.ask(targetApp, targetName, page?.domain, f.kind, f.fields.keys.toList(), WAIT, abort) { entries ->
      Handler(Looper.getMainLooper()).post {
        try {
          reply.onSuccess(buildReply(request, f, targetApp, page?.domain, entries.orEmpty()))
        } catch (_: IllegalStateException) {
          // already answered or expired
        }
      }
    }
  }

  /** Kinds of data the app has chosen (detail `autofill`, in the manifest by dev/android.mjs). */
  private fun kinds(): Set<String> = try {
    packageManager.getServiceInfo(ComponentName(this, GlacierpaneAutofillService::class.java), PackageManager.GET_META_DATA)
      .metaData?.getString("glacierpane.autofill")
  } catch (_: PackageManager.NameNotFoundException) {
    null
  }?.split(',')?.toSet() ?: setOf("login")

  /** A browser we know, with the signature of its maker. */
  @Suppress("DEPRECATION")
  private fun isBrowser(app: String): Boolean {
    val known = Browsers.KNOWN[app] ?: return false
    return try {
      val signers = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        packageManager.getPackageInfo(app, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo?.apkContentsSigners
      } else {
        packageManager.getPackageInfo(app, PackageManager.GET_SIGNATURES).signatures
      }
      !signers.isNullOrEmpty() && signers.all { s ->
        MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) } in known
      }
    } catch (_: PackageManager.NameNotFoundException) {
      false
    }
  }

  /** One suggestion per offered entry, plus “<app> …” to open the app. */
  private fun buildReply(request: FillRequest, f: FieldNames.Choice<AutofillId>, targetApp: String?, domain: String?, entries: List<AutofillBroker.Entry>): FillResponse {
    val name = applicationInfo.loadLabel(packageManager).toString()
    val ids = f.fields.values
    val inline = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) request.inlineSuggestionsRequest else null
    val inlineSeats = inline?.maxSuggestionCount ?: 0
    val reply = FillResponse.Builder()
    val suggestions = entries.take(MAX_ENTRIES).map { Triple(it.title.ifBlank { "–" }, it.subtitle, it.id) } + Triple("$name …", null, null)
    suggestions.forEachIndexed { i, (title, subtitle, entry) ->
      val intent = Intent(this, AutofillActivity::class.java)
        .putExtra(AutofillActivity.APP, targetApp)
        .putExtra(AutofillActivity.DOMAIN, domain)
        .putExtra(AutofillActivity.KIND, f.kind)
        .putExtra(AutofillActivity.FIELDS, f.fields.keys.toTypedArray())
        .putParcelableArrayListExtra(AutofillActivity.IDS, ArrayList(ids))
        .apply {
          entry?.let { putExtra(AutofillActivity.ENTRY, it) }
        }
      val sender = PendingIntent.getActivity(this, ((System.nanoTime() + i) and 0xffffff).toInt(), intent, PendingIntent.FLAG_CANCEL_CURRENT or PendingIntent.FLAG_MUTABLE).intentSender
      val display = listenRow(if (subtitle != null) "$title · $subtitle" else title)
      // The keyboard bar has only a few places; “<app> …” always gets one.
      val seat = if (entry == null) minOf(i, inlineSeats - 1) else i
      val chip = if (entry == null || i < inlineSeats - 1) inlineDisplay(request, seat, if (entry == null) name else title, if (entry == null) null else subtitle) else null
      @Suppress("DEPRECATION")
      val ds = Dataset.Builder(display)
      for (id in ids) {
        // With an “always matches” filter: without it Android hides suggestions without a value as soon as there is
        // something in the field (filled by the browser or typed).
        @Suppress("DEPRECATION")
        when {
          chip != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> ds.setValue(id, null, ALL, display, chip)
          Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1 -> ds.setValue(id, null, ALL, display)
          else -> ds.setValue(id, null, display)
        }
      }
      // Values only exist after the tap (authentication of the entry).
      ds.setAuthentication(sender)
      reply.addDataset(ds.build())
    }
    return reply.build()
  }

  /** Row in the list below the field: icon of the app and text. */
  private fun listenRow(text: String) = RemoteViews(packageName, android.R.layout.activity_list_item).apply {
    setTextViewText(android.R.id.text1, text)
    setImageViewResource(android.R.id.icon, applicationInfo.icon)
  }

  /** Entry in the keyboard bar (Android 11+), if the keyboard offers it. */
  private fun inlineDisplay(request: FillRequest, seat: Int, title: String, subtitle: String?): InlinePresentation? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    val specs = request.inlineSuggestionsRequest?.inlinePresentationSpecs ?: return null
    if (specs.isEmpty() || seat < 0) return null
    val spec = specs[minOf(seat, specs.size - 1)]
    val mapping = PendingIntent.getService(this, 0, Intent(this, GlacierpaneAutofillService::class.java), PendingIntent.FLAG_IMMUTABLE)
    // Icon in its own colors (otherwise the keyboard would tint it).
    val symbol = Icon.createWithResource(this, applicationInfo.icon).apply { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) setTintBlendMode(BlendMode.DST) }
    val content = InlineSuggestionUi.newContentBuilder(mapping).setTitle(title).setStartIcon(symbol).apply { subtitle?.let { setSubtitle(it) } }.build()
    return InlinePresentation(content.slice, spec, false)
  }

  override fun onSaveRequest(request: SaveRequest, reply: SaveCallback) = reply.onSuccess()

  companion object {
    /** How long the service waits for the app's entries before it offers without them. */
    const val WAIT = 800L
    const val MAX_ENTRIES = 8
    private val LOCAL = setOf("localhost", "127.0.0.1", "[::1]", "::1")
    /** A filter that matches any text in the field. */
    val ALL: Pattern = Pattern.compile(".*", Pattern.DOTALL)
  }
}

/** The text fields of a screen of the other app, each with the page it belongs to. */
private class Fields(private val isBrowser: Boolean) {
  /** Host name of a page and whether it is encrypted (null: the browser does not say). */
  data class Page(val domain: String, val encrypted: Boolean?)

  private val all = mutableListOf<Pair<Page?, FieldNames.Found<AutofillId>>>()
  var page: Page? = null
    private set

  /** Kind and fields for the field the user is in; only fields of the same page. */
  fun search(s: AssistStructure, wanted: Set<String>): FieldNames.Choice<AutofillId>? {
    for (i in 0 until s.windowNodeCount) go(s.getWindowNodeAt(i).rootViewNode, null)
    page = (all.firstOrNull { it.second.focused } ?: all.firstOrNull { it.second.result?.name == "password" } ?: all.firstOrNull { it.second.result != null } ?: return null).first
    return FieldNames.choose(all.filter { it.first == page }.map { it.second }, wanted)
  }

  private fun go(n: AssistStructure.ViewNode, above: Page?) {
    val scheme = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) n.webScheme else null
    val page = n.webDomain?.takeIf { isBrowser && it.isNotBlank() }?.let { Page(it.lowercase(), scheme?.let { s -> s == "https" }) } ?: above
    val id = n.autofillId
    if (n.visibility == View.VISIBLE && n.alpha >= 0.5f && id != null && n.autofillType == View.AUTOFILL_TYPE_TEXT) {
      all += page to FieldNames.Found(id, FieldNames.of(clues(n)), n.isFocused)
    }
    for (i in 0 until n.childCount) go(n.getChildAt(i), page)
  }

  private fun clues(n: AssistStructure.ViewNode): FieldNames.Clues {
    val html = n.htmlInfo?.attributes?.associate { it.first.lowercase() to (it.second ?: "").lowercase() } ?: emptyMap()
    val variant = n.inputType and InputType.TYPE_MASK_VARIATION
    val kind = n.inputType and InputType.TYPE_MASK_CLASS
    val isText = kind == InputType.TYPE_CLASS_TEXT
    return FieldNames.Clues(
      hints = n.autofillHints?.map { it.lowercase() } ?: emptyList(),
      autocomplete = html["autocomplete"] ?: "",
      htmlType = html["type"],
      words = listOfNotNull(n.idEntry, n.hint, html["name"], html["id"]).joinToString(" ").lowercase(),
      password = (isText && variant in setOf(InputType.TYPE_TEXT_VARIATION_PASSWORD, InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD, InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD)) ||
        (kind == InputType.TYPE_CLASS_NUMBER && variant == InputType.TYPE_NUMBER_VARIATION_PASSWORD),
      email = isText && variant in setOf(InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS),
    )
  }
}
