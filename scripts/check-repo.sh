#!/usr/bin/env bash
# Looks for what must not be in the repository (D-075): German leftovers, the former name, private addresses, keys.
# Exceptions are in scripts/check-repo.exceptions: files with words the program looks for in foreign content, and their
# test data. Apps use the script too: check-repo.sh /path/to/app
set -uo pipefail
# The same result on every computer: what counts as a letter otherwise depends on its language.
export LC_ALL=C.UTF-8
cd "${1:-$(dirname "$0")/..}"

fail=0
report() { # title, findings
  [ -z "$2" ] && return
  printf '\n%s:\n%s\n' "$1" "$(cut -c1-180 <<<"$2")"
  fail=1
}
# Tracked and new files, without binary ones (-I) and lock files.
look() { git grep --untracked -I "$@" -- . ':!*pnpm-lock.yaml' ':!*Cargo.lock' ':!scripts/check-repo.sh' "${except[@]}"; }

foreign=()
[ -f scripts/check-repo.exceptions ] && mapfile -t foreign < <(sed -n 's/^[^#]/:!&/p' scripts/check-repo.exceptions)

except=("${foreign[@]}")
words='und|oder|nicht|wird|werden|wurde|sind|eine|einen|einer|eines|einem|auch|wenn|dass|für|über|von|auf|aus|nach|bei|noch|kein|keine|dem|des|den|das|der|ein|zum|zur|nur|ohne|zwischen|damit|sonst|mehr|schon|immer|jede|jeder|jedes|hier|dort|dann|aber|weil|durch|gegen|unter|ordner|datei|dateien|fehler|hinweis|speichern|laden|abbrechen|schließen|öffnen|einstellungen|karte|karten|lied|lieder|liste|listen|seite|fenster|knopf|breite|höhe|farbe|zeile|spalte|zeit|uhr|heute|ja|nein|bitte|danke|gilt|puffer|fertig|neu|alle|wert|werte|größe|zustand|beispiel|entscheidung|sek|mio|bzw|usw|interpret'
report 'German words' "$(look -nwiE "($words)" | grep -vwE 'Listen|listen|DEN|DER|von Neumann' || true)"
# A single umlaut is a character the code handles (ä → ae), not a German word.
report 'Umlauts outside of test data and names' "$(look -nP '\b(?=\w{2})\w*[äöüÄÖÜß]\w*\b' | grep -vE 'Müsli|Böhm|Köln|Ärzte|Größte Hits|ÄÖÜ|äöü' || true)"

report 'German parts of names' "$(look -nP '[a-z](Laden|Datei|Ordner|Karte|Fehler|Zeile|Spalte|Fenster|Knopf|Lesen|Schreiben|Speichern|Eintrag|Auswahl|Zustand|Antwort|Anfrage|Befehl|Breite|Farbe|Puffer|Suche|Bild|Starten)(?![a-z])' || true)"

except=()
report 'Former name' "$(look -niE 'werkbank|__wb|\bwb-')"
# License texts of foreign software name their authors.
except=(':!packager/licenses')
report 'E-mail addresses' "$(look -noE '[A-Za-z0-9._+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}' | grep -vE 'example\.(com|org|invalid)|@2x\.png$' || true)"
except=()
report 'Keys' "$(look -nE -e '-----BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|sl\.[A-Za-z0-9_-]{40,}|app_secret' || true)"

[ "$fail" = 0 ] && echo "Repository clean."
exit "$fail"
