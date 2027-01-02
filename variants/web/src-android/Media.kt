package eu.glacierpane.shell

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import app.tauri.annotation.InvokeArg

/** What is currently playing (reported by `sound.rs`). */
@InvokeArg
class Status {
  var opened: Boolean = false
  var plays: Boolean = false
  var title: String = ""
  var subtitle: String = ""
  var seconds: Double = 0.0
  var duration: Double = 0.0
}

/**
 * Playback as known from music apps (D-047): notification and lock screen with title and pause, headphone buttons,
 * pause on calls and when the headphones are unplugged, and playing on in the background. The sound itself comes
 * from the audio library; only messages go in and commands come back here. Everything on the main thread.
 */
internal object Media {
  /** Command to the audio library: "play", "pause" or "seek". */
  var command: (op: String, seconds: Double?) -> Unit = { _, _ -> }
  var status = Status()
    private set
  var session: MediaSession? = null
    private set
  private val main = Handler(Looper.getMainLooper())
  private var focus = false
  /** Paused because of a call or the like: it continues by itself afterwards. */
  private var interrupted = false
  private var awake: PowerManager.WakeLock? = null

  fun show(context: Context, fresh: Status) {
    val app = context.applicationContext
    val playedBefore = status.plays
    status = fresh
    main.removeCallbacks(quiet)
    if (!fresh.opened) {
      releaseFocus(app)
      stayAwake(app, false)
      // Wait briefly: usually the app opens the next song right away.
      main.postDelayed(quiet, 3_000)
      return
    }
    val s = session ?: makeSession(app)
    s.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, fresh.title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, fresh.subtitle)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, (fresh.duration * 1000).toLong())
        .build()
    )
    s.setPlaybackState(
      PlaybackState.Builder()
        .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SEEK_TO)
        .setState(if (fresh.plays) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, (fresh.seconds * 1000).toLong(), if (fresh.plays) 1f else 0f)
        .build()
    )
    stayAwake(app, fresh.plays)
    if (fresh.plays) {
      interrupted = false
      fetchFocus(app)
      s.isActive = true
      startService(app)
    } else if (playedBefore || MediaService.running != null) {
      MediaService.running?.show()
      // After a minute of pause Android may put the app to sleep again.
      main.postDelayed(quiet, 60_000)
    }
  }

  private val quiet = Runnable {
    if (!status.opened) {
      MediaService.running?.stop(remove = true)
      session?.isActive = false
    } else if (!status.plays) {
      MediaService.running?.stop(remove = false)
    }
  }

  private fun startService(app: Context) {
    MediaService.running?.let { return it.show() }
    val intent = Intent(app, MediaService::class.java)
    try {
      app.startForegroundService(intent)
    } catch (e: IllegalStateException) {
      // Start from the background not allowed: the sound plays anyway, just without a notification.
      android.util.Log.w("glacierpane", "Media service: ${e.message}")
    }
  }

  private fun makeSession(app: Context): MediaSession {
    val s = MediaSession(app, "glacierpane")
    s.setCallback(object : MediaSession.Callback() {
      override fun onPlay() = command("play", null)
      override fun onPause() = command("pause", null)
      override fun onStop() = command("pause", null)
      override fun onSeekTo(pos: Long) = command("seek", pos / 1000.0)
    }, main)
    // Headphones unplugged: do not suddenly play on loudly.
    app.registerReceiver(object : BroadcastReceiver() {
      override fun onReceive(c: Context, i: Intent) {
        if (status.plays) command("pause", null)
      }
    }, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
    session = s
    return s
  }

  // --- Audio focus: only one app plays; pause on calls and announcements --------------------
  private val focusListener = AudioManager.OnAudioFocusChangeListener { kind ->
    when (kind) {
      AudioManager.AUDIOFOCUS_GAIN -> if (interrupted) command("play", null)
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> if (status.plays) {
        interrupted = true
        command("pause", null)
      }
      AudioManager.AUDIOFOCUS_LOSS -> {
        focus = false
        if (status.plays) command("pause", null)
      }
      // For short sounds (…_CAN_DUCK) Android lowers the volume itself.
    }
  }

  @Suppress("DEPRECATION") // shorter than AudioFocusRequest, does the same
  private fun fetchFocus(app: Context) {
    if (focus) return
    val r = (app.getSystemService(Context.AUDIO_SERVICE) as AudioManager)
      .requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
    focus = r == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    if (!focus) command("pause", null) // e.g. during a call
  }

  @Suppress("DEPRECATION")
  private fun releaseFocus(app: Context) {
    if (focus) (app.getSystemService(Context.AUDIO_SERVICE) as AudioManager).abandonAudioFocus(focusListener)
    focus = false
    interrupted = false
  }

  /** The processor must not fall asleep while playing, otherwise no more data arrives. */
  private fun stayAwake(app: Context, on: Boolean) {
    if (on) {
      val w = awake ?: (app.getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "glacierpane:sound").apply { setReferenceCounted(false) }.also { awake = it }
      w.acquire(6 * 60 * 60 * 1000L)
    } else if (awake?.isHeld == true) {
      awake?.release()
    }
  }
}

/** Foreground service: keeps the app alive while music plays and shows the notification. */
class MediaService : Service() {
  companion object {
    var running: MediaService? = null
      private set
    private const val CHANNEL = "glacierpane-media"
    private const val NUMBER = 1
    private const val TOGGLE = "eu.glacierpane.toggle"
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == TOGGLE) Media.command(if (Media.status.plays) "pause" else "play", null)
    running = this
    show()
    return START_NOT_STICKY
  }

  fun show() {
    val n = notification()
    if (Build.VERSION.SDK_INT >= 29) startForeground(NUMBER, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) else startForeground(NUMBER, n)
  }

  fun stop(remove: Boolean) {
    running = null
    stopForeground(if (remove) STOP_FOREGROUND_REMOVE else STOP_FOREGROUND_DETACH)
    stopSelf()
  }

  /** App swiped away from the overview: the page is gone, so the sound ends too. */
  override fun onTaskRemoved(rootIntent: Intent?) {
    stop(remove = true)
    android.os.Process.killProcess(android.os.Process.myPid())
  }

  override fun onDestroy() {
    running = null
    super.onDestroy()
  }

  @Suppress("DEPRECATION") // addAction with a number instead of an Icon: shorter, does the same
  private fun notification(): Notification {
    val status = Media.status
    (getSystemService(NOTIFICATION_SERVICE) as NotificationManager)
      .createNotificationChannel(NotificationChannel(CHANNEL, "Playback", NotificationManager.IMPORTANCE_LOW))
    val style = Notification.MediaStyle().setShowActionsInCompactView(0)
    Media.session?.let { style.setMediaSession(it.sessionToken) }
    val toggle = PendingIntent.getService(this, 1, Intent(this, MediaService::class.java).setAction(TOGGLE), PendingIntent.FLAG_IMMUTABLE)
    val open = PendingIntent.getActivity(this, 2, packageManager.getLaunchIntentForPackage(packageName), PendingIntent.FLAG_IMMUTABLE)
    return Notification.Builder(this, CHANNEL).setStyle(style)
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle(status.title)
      .setContentText(status.subtitle)
      .setContentIntent(open)
      .setOngoing(status.plays)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .addAction(if (status.plays) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play, if (status.plays) "Pause" else "Play", toggle)
      .build()
  }
}
