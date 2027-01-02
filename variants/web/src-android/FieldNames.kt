package eu.glacierpane.shell

/**
 * Which field of the protocol (`AutofillField`, D-079) a field of another app is – from the hints of the app, the HTML
 * attributes of a page or, as a last resort, its names. Without classes of Android, so that it can be tested alone.
 */
internal object FieldNames {
  /** What is known about a field; everything in lower case. */
  class Clues(
    val hints: List<String> = emptyList(),
    val autocomplete: String = "",
    val htmlType: String? = null,
    val words: String = "",
    val password: Boolean = false,
    val email: Boolean = false,
  )

  /** `certain`: the app or page says so itself. */
  data class Result(val name: String, val certain: Boolean)

  /** Hints of Android (`View.AUTOFILL_HINT_…`, androidx `HintConstants`) and values of `autocomplete` in HTML. */
  private val KNOWN = mapOf(
    "username" to "username", "newusername" to "username",
    "password" to "password", "newpassword" to "password", "current-password" to "password", "new-password" to "password",
    "smsotpcode" to "oneTimeCode", "emailotpcode" to "oneTimeCode", "2faappotpcode" to "oneTimeCode", "one-time-code" to "oneTimeCode",
    "name" to "name", "personname" to "name",
    "persongivenname" to "givenName", "given-name" to "givenName",
    "personfamilyname" to "familyName", "family-name" to "familyName",
    "organization" to "organization",
    "emailaddress" to "email", "email" to "email",
    "phone" to "phone", "phonenumber" to "phone", "phonenational" to "phone", "tel" to "phone", "tel-national" to "phone",
    "postaladdress" to "street", "streetaddress" to "street", "street-address" to "street", "address-line1" to "street",
    "extendedaddress" to "street2", "address-line2" to "street2",
    "postalcode" to "postalCode", "postal-code" to "postalCode",
    "addresslocality" to "city", "address-level2" to "city",
    "addressregion" to "region", "address-level1" to "region",
    "addresscountry" to "country", "country" to "country", "country-name" to "country",
    "creditcardnumber" to "cardNumber", "cc-number" to "cardNumber",
    "cc-name" to "cardHolder",
    "creditcardexpirationdate" to "cardExpiry", "cc-exp" to "cardExpiry",
    "creditcardexpirationmonth" to "cardExpiryMonth", "cc-exp-month" to "cardExpiryMonth",
    "creditcardexpirationyear" to "cardExpiryYear", "cc-exp-year" to "cardExpiryYear",
    "creditcardsecuritycode" to "cardCode", "cc-csc" to "cardCode",
  )

  // As in browser/content.js; the first match counts.
  private val NAMES = listOf(
    "cardCode" to "cvc|cvv|security.?code|card.?code",
    "cardNumber" to "(card|cc).?(number|num|no)\\b|kartennummer",
    "cardHolder" to "card.?holder|name.?on.?card|cc.?name|karteninhaber",
    "cardExpiryMonth" to "exp.{0,8}month",
    "cardExpiryYear" to "exp.{0,8}year",
    "cardExpiry" to "(card|cc).?exp|expir|ablaufdatum",
    "oneTimeCode" to "one.?time|\\botp\\b|totp|2fa|verification.?code|einmalcode",
    "givenName" to "(first|given).?name|vorname",
    "familyName" to "(last|family).?name|surname|nachname",
    "organization" to "company|organi[sz]ation|firma",
    "email" to "e-?mail",
    "phone" to "phone|mobile|telefon",
    "postalCode" to "post(al)?.?code|\\bzip|postleitzahl|\\bplz\\b",
    "street2" to "address.?(line)?.?2",
    "street" to "street|address.?(line)?.?1|stra(ss|\\u00df)e",
    "city" to "\\bcity|\\btown\\b|wohnort",
    "region" to "\\bregion|\\bprovince|bundesland",
    "country" to "\\bcountry",
    "name" to "full.?name|your.?name",
  ).map { (name, words) -> name to Regex(words) }

  private val USER = Regex("user|login|account|konto|benutzer|anmeld|identifier")

  fun kindOf(name: String) = when {
    name == "username" || name == "password" -> "login"
    name == "oneTimeCode" -> "code"
    name.startsWith("card") -> "card"
    else -> "address"
  }

  fun of(c: Clues): Result? {
    (c.hints + c.autocomplete.split(' ', '\t')).firstNotNullOfOrNull { KNOWN[it] }?.let { return Result(it, true) }
    if (c.hints.any { "password" in it } || c.password || c.htmlType == "password") {
      // A security code is often a password field too.
      return if (Regex("cvc|cvv").containsMatchIn(c.words)) Result("cardCode", false) else Result("password", true)
    }
    if (c.email || c.htmlType == "email") return Result("email", true)
    if (USER.containsMatchIn(c.words)) return Result("username", false)
    return NAMES.firstOrNull { (_, r) -> r.containsMatchIn(c.words) }?.let { Result(it.first, false) }
  }

  /** One field of the screen; `T`: how the system names it. */
  class Found<T>(val id: T, val result: Result?, val focused: Boolean)

  class Choice<T>(val kind: String, val fields: LinkedHashMap<String, T>)

  /**
   * What belongs to the field the user is in: kind and fields. null if it is of no kind in `wanted`. `found`: all visible
   * text fields of the same page or app, in their order.
   */
  fun <T> choose(found: List<Found<T>>, wanted: Set<String>): Choice<T>? {
    val at = found.indexOfFirst { it.focused }.takeIf { it >= 0 } ?: found.indexOfFirst { it.result?.name == "password" }.takeIf { it >= 0 }
      ?: found.indexOfFirst { it.result != null }.takeIf { it >= 0 } ?: return null
    val focus = found[at]
    val name = focus.result?.name
    if (name != null && name != "email" && kindOf(name) != "login") {
      others(found, focus, wanted)?.let { return it }
      if (focus.result.certain) return null
    }
    return login(found, at, wanted, true) ?: (if (name == "email") others(found, focus, wanted) else null) ?: login(found, at, wanted, false)
  }

  private fun <T> others(found: List<Found<T>>, focus: Found<T>, wanted: Set<String>): Choice<T>? {
    val own = focus.result ?: return null
    val kind = kindOf(own.name)
    if (kind !in wanted) return null
    val fields = linkedMapOf<String, T>()
    for (f in found) {
      val name = f.result?.name ?: continue
      if (kindOf(name) == kind && (f === focus || (name != own.name && name !in fields))) fields[name] = f.id
    }
    // A single word is not enough: a field called “city” alone may be a search.
    val enough = when (kind) {
      "address" -> fields.size >= 2
      "card" -> own.certain || "cardNumber" in fields
      else -> true
    }
    return if (enough) Choice(kind, fields) else null
  }

  private fun <T> login(found: List<Found<T>>, at: Int, wanted: Set<String>, onlyWithPassword: Boolean): Choice<T>? {
    if ("login" !in wanted) return null
    val user = { f: Found<T> -> f.result?.name == "username" || f.result?.name == "email" }
    val focus = found[at]
    val fields = linkedMapOf<String, T>()
    val password = if (focus.result?.name == "password") at else found.indexOfFirst { it.result?.name == "password" }
    if (password >= 0) {
      val before = found.subList(0, password).filter { it.result == null || user(it) }
      val name = before.firstOrNull { it === focus } ?: before.lastOrNull(user) ?: before.lastOrNull()
      // In a text field that has nothing to do with the password.
      if (at != password && name !== focus) return null
      name?.let { fields["username"] = it.id }
      fields["password"] = found[password].id
    } else {
      // Without a password field only if it is a user name (otherwise for every search).
      if (onlyWithPassword || !user(focus)) return null
      fields["username"] = focus.id
    }
    return Choice("login", fields)
  }
}
