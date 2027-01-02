package eu.glacierpane.shell

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import app.tauri.plugin.JSObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Error with a code for the protocol (cancelled, unavailable, not_found, invalidated). */
class SecretError(val code: String, text: String) : Exception(text)

/** What the system's dialog shows. */
class Confirmation(val title: String, val subtitle: String?, val cancel: String?)

/**
 * The app's secrets (`secret.*`, D-051), e.g. a master password for unlocking with the fingerprint – the way
 * Android intends it:
 *
 * - One AES key (256 bits, GCM) per secret in the Android Keystore. It never leaves the secure storage of the
 *   device and can only be used after the user has just confirmed with a strong biometric feature (BiometricPrompt
 *   with a CryptoObject, “Class 3”).
 * - If a new fingerprint is added or all are removed, Android discards the key
 *   (setInvalidatedByBiometricEnrollment): then the secret is gone (`invalidated`) and the app asks for the
 *   password again. So nobody can get in later with their own finger.
 * - Only the encrypted form (IV and ciphertext) is stored, in the app's private preferences.
 * - Storing again uses a new key under another alias; the old one goes only when the new ciphertext is saved. So a
 *   cancelled confirmation leaves the secret that was there before.
 */
object Secrets {
  private const val STORAGE = "glacierpane-secrets"
  private const val KEYSTORE = "AndroidKeyStore"

  /** `slot`: which key of this secret; empty for secrets from before there were slots. */
  private fun alias(name: String, slot: String) = "glacierpane-secret-$name" + if (slot.isEmpty()) "" else "#$slot"

  /** Slot of the key that the saved text (`iv:ciphertext` or `iv:ciphertext:slot`) was encrypted with. */
  private fun slotOf(text: String?): String = text?.split(":")?.getOrNull(2) ?: ""

  private fun store(ctx: Context) = ctx.getSharedPreferences(STORAGE, Context.MODE_PRIVATE)

  fun check(ctx: Context): JSObject {
    val o = JSObject()
    when (BiometricManager.from(ctx).canAuthenticate(BIOMETRIC_STRONG)) {
      BiometricManager.BIOMETRIC_SUCCESS -> o.put("available", true)
      BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> o.put("available", false).put("reason", "none-enrolled")
      BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE, BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE -> o.put("available", false).put("reason", "no-hardware")
      else -> o.put("available", false).put("reason", "unsupported")
    }
    return o
  }

  private fun keystore() = KeyStore.getInstance(KEYSTORE).apply { load(null) }

  private fun newKey(alias: String): SecretKey {
    val b = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .setUserAuthenticationRequired(true)
      .setInvalidatedByBiometricEnrollment(true)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      b.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG) // confirm again for every use
    } else {
      @Suppress("DEPRECATION")
      b.setUserAuthenticationValidityDurationSeconds(-1)
    }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    gen.init(b.build())
    return gen.generateKey()
  }

  fun remove(ctx: Context, name: String) {
    val slot = slotOf(store(ctx).getString(name, null))
    store(ctx).edit().remove(name).apply()
    runCatching { keystore().deleteEntry(alias(name, slot)) }
  }

  fun store(act: FragmentActivity, name: String, value: String, question: Confirmation, done: () -> Unit, error: (SecretError) -> Unit) {
    if (BiometricManager.from(act).canAuthenticate(BIOMETRIC_STRONG) != BiometricManager.BIOMETRIC_SUCCESS) {
      return error(SecretError("unavailable", "No fingerprint or face is set up."))
    }
    val before = alias(name, slotOf(store(act).getString(name, null)))
    val slot = System.currentTimeMillis().toString()
    val fresh = alias(name, slot)
    val discard = { runCatching { keystore().deleteEntry(fresh) } }
    val cipher = try {
      Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, newKey(fresh)) }
    } catch (e: Exception) {
      discard()
      return error(SecretError("unavailable", "Key not created: ${e.message ?: e}"))
    }
    confirm(act, question, cipher, { c ->
      val ciphertext = c.doFinal(value.toByteArray(Charsets.UTF_8))
      val text = Base64.encodeToString(c.iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(ciphertext, Base64.NO_WRAP) + ":" + slot
      // commit, not apply: the old key may go only when the new text is really saved.
      if (!store(act).edit().putString(name, text).commit()) throw IllegalStateException("The secret could not be saved.")
      if (before != fresh) runCatching { keystore().deleteEntry(before) }
      done()
    }, { e ->
      discard()
      error(e)
    })
  }

  fun fetch(act: FragmentActivity, name: String, question: Confirmation, done: (String) -> Unit, error: (SecretError) -> Unit) {
    val text = store(act).getString(name, null) ?: return error(SecretError("not_found", "No secret “$name”."))
    // Only the first two parts are Base64; the third one is the slot.
    val (iv, ciphertext) = text.split(":").take(2).map { Base64.decode(it, Base64.NO_WRAP) }
    val key = keystore().getKey(alias(name, slotOf(text)), null) as SecretKey?
    if (key == null) {
      remove(act, name)
      return error(SecretError("invalidated", "The key is missing; please set it up again."))
    }
    val cipher = try {
      Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv)) }
    } catch (e: KeyPermanentlyInvalidatedException) {
      remove(act, name)
      return error(SecretError("invalidated", "The fingerprints of the device have changed; please set it up again."))
    } catch (e: Exception) {
      return error(SecretError("unavailable", e.message ?: e.toString()))
    }
    confirm(act, question, cipher, { c -> done(String(c.doFinal(ciphertext), Charsets.UTF_8)) }, error)
  }

  private fun confirm(act: FragmentActivity, question: Confirmation, cipher: Cipher, next: (Cipher) -> Unit, error: (SecretError) -> Unit) {
    act.runOnUiThread {
      val info = BiometricPrompt.PromptInfo.Builder()
        .setTitle(question.title)
        .apply { question.subtitle?.let { setSubtitle(it) } }
        .setNegativeButtonText(question.cancel ?: act.getString(android.R.string.cancel))
        .setAllowedAuthenticators(BIOMETRIC_STRONG)
        .build()
      val callback = object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          val c = result.cryptoObject?.cipher ?: return error(SecretError("unavailable", "No confirmation received."))
          try {
            next(c)
          } catch (e: Exception) {
            error(SecretError("unavailable", e.message ?: e.toString()))
          }
        }

        override fun onAuthenticationError(code: Int, text: CharSequence) {
          val kind = when (code) {
            BiometricPrompt.ERROR_NEGATIVE_BUTTON, BiometricPrompt.ERROR_USER_CANCELED, BiometricPrompt.ERROR_CANCELED -> "cancelled"
            else -> "unavailable" // locked after too many attempts, no hardware …
          }
          error(SecretError(kind, text.toString()))
        }
        // Failed attempts (wrong finger) are shown by the dialog itself; it stays open.
      }
      BiometricPrompt(act, ContextCompat.getMainExecutor(act), callback).authenticate(info, BiometricPrompt.CryptoObject(cipher))
    }
  }
}
