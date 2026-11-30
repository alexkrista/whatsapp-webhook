# KRISTERMIN – Entwicklungsstand 30.11.2026

## Implementiert und lokal geprüft

- Terminbezogener Portalzugang mit zufälliger Terminnummer und Passwort; scrypt-Hash für Anmeldung, AES-GCM für die erneute Zusendung per E-Mail.
- Portal unter `/kundenportal/termin`: Terminansicht, JPG/PNG/WebP/PDF-Upload, keine Unterlagen, Storno und Ersatzterminwahl.
- Server prüft Session, Origin, CSRF, Dateisignaturen und Größen. Dokumente liegen außerhalb öffentlicher Dateien; Zugriff fürs Büro über geschützte Downloadroute.
- Kern verwaltet Zeitpuffer, Ausnahmen, Konflikte, atomare Änderungen und Historie. JSON-Speicher ist für **einen Node-Prozess** gedacht.
- Erinnerungsaufträge zwei Stunden vorher für beide Beteiligten und vorhandene Kontaktkanäle; Unterlagenmail am Vortag um 09:00 Europe/Vienna; unterdrückt nach Upload oder „keine Unterlagen“.
- Mailtexte enthalten Portal-Anleitung und Zugangsdaten, keine Upload-Links. Anbieterabsage enthält Entschuldigung und verfügbare Alternativen, soweit abrufbar.
- eTermin-Pflichtfelder im öffentlichen Formular überprüft und in `kristermin-config.js` erfasst. Es wurde kein Termin gebucht.

## Noch nicht live-fähig

Der Server registriert das Portal nur mit `KRISTERMIN_PORTAL_ENABLED=true`; Buchung und Worker bleiben im Server bewusst deaktiviert. Dieser Stand ersetzt eTermin nicht.

Vor Freischaltung fehlen:

1. Produktiver eTermin/Outlook-Adapter einschließlich Import vorhandener Buchungen, eindeutiger externer IDs, Konfliktprüfung, Wiederholung und Abgleich von Storno/Änderung. `calendar.create`, `calendar.reschedule`, `calendar.cancel` müssen externen und lokalen Zustand konsistent koordinieren. `calendar.busy` wird an den Kern weitergereicht; Fehler dürfen nicht als freie Zeiten gelten. Ein direkter zweiter Outlook-Schreiber ohne eTermin-Abgleich reicht nicht.
2. Produktiver Versandadapter mit prüfbarer Annahme/Zustellung. Für WhatsApp darf fehlende Versandmöglichkeit nicht als Erfolg gelten. Es wurden keine WhatsApp-Vorlagen angelegt und keine Nachrichten geschickt.
3. Geprüfte Betreiberkontakte, dediziertes dauerhaftes `KRISTERMIN_CREDENTIAL_KEY`, Arbeitszeit-Ausnahmen und Entscheidung zur bisherigen eTermin-Erinnerung (Doppelversand vermeiden).
4. Öffentliches Buchungsformular mit allen Pflichtfeldern und Betreiberoberfläche, sowie sichtbarer Einstieg vom bestehenden Kundenportal. Der vorhandene Pilot bietet die Kundenverwaltung eines bereits erstellten Termins.
5. End-to-End-Test über die echten Anbindungen, anschließend kontrollierte Aktivierung.

## Adaptervertrag

`registerKristermin(app, options)` akzeptiert `dataDir`, `publicBaseUrl`, `requireAdmin`, `config`, `calendar`, `sendJob` und `startWorker`.

- `calendar.busy({from,to,excludeId,metadata})` liefert belegte UTC-Intervalle `{start,end}` oder wirft. Eigene externe Ereignisse beim Verschieben ausschließen; private und ganztägige Belegungen berücksichtigen.
- `calendar.create({input,store})`, `reschedule({id,start,store})`, `cancel({id,details,store})` koordinieren externe Änderung und lokalen Store. Storno muss bei externem Ausfall dauerhaft zur Wiederholung vorgemerkt werden, ohne den Kunden zu verlieren.
- `sendJob(job,{store,slots})` erhält einen geleasten Auftrag; `createSender` erzeugt Texte und ruft Mail-/WhatsApp-Adapter. Fehler führen zu Wiederholung. SMTP bietet keine garantierte Exactly-once-Zustellung bei Prozessabsturz nach Versand; feste Message-ID reduziert diese Grenze nicht auf eine Garantie.
- Worker minütlich, nur ein Prozess. Geheimnisse/Passwörter niemals protokollieren.

## Lokale Vorschau

`node tools/kristermin-preview.js` startet nur auf Loopback Port 4318 mit erfundenem Termin, leeren externen Belegungen und ohne Nachrichtenversand. Die im Terminal ausgegebenen Zugangsdaten gelten nur für diese kurzlebige Demo. Nicht als Produktionsstarter verwenden.

Tests: `node --test TEST/kristermin-*.test.js` (Express/jsdom-Abhängigkeiten aus package.json erforderlich).
