# KRISTERMIN – direkter Wechsel von eTermin, 30.11.2026

Der Betreiber hat eTermin zum 31.12.2026 gekündigt. Keine zukünftigen Termine sind zu übernehmen. Kein Parallelbetrieb: nach geprüfter Freischaltung ersetzt KRISTERMIN die eTermin-Buchungsseite. Outlook bleibt direkt angebunden. eTermin ist nur noch Archivquelle.

## Implementiert und lokal geprüft

- Terminbezogener Portalzugang mit zufälliger Terminnummer und Passwort; scrypt-Hash für Anmeldung, AES-GCM für die erneute Zusendung per E-Mail.
- Portal unter `/kundenportal/termin`: Terminansicht, JPG/PNG/WebP/PDF-Upload, keine Unterlagen, Storno und Ersatzterminwahl.
- Server prüft Session, Origin, CSRF, Dateisignaturen und Größen. Dokumente liegen außerhalb öffentlicher Dateien; Zugriff fürs Büro über geschützte Downloadroute.
- Kern verwaltet Zeitpuffer, Ausnahmen, Konflikte, atomare Änderungen und Historie. JSON-Speicher ist für **einen Node-Prozess** gedacht.
- Erinnerungsaufträge zwei Stunden vorher für beide Beteiligten und vorhandene Kontaktkanäle; Unterlagenmail am Vortag um 09:00 Europe/Vienna; unterdrückt nach Upload oder „keine Unterlagen“.
- Mailtexte enthalten Portal-Anleitung und Zugangsdaten, keine Upload-Links. Anbieterabsage enthält Entschuldigung und verfügbare Alternativen, soweit abrufbar.
- eTermin-Pflichtfelder im öffentlichen Formular überprüft und in `kristermin-config.js` erfasst. Es wurde kein Termin gebucht.

## Anbindungen und Freischaltung

`KRISTERMIN_PORTAL_ENABLED=true` registriert das Portal, `/termin` und `/kristermin-admin`. Buchung und Versand werden ausdrücklich über `KRISTERMIN_BOOKING_ENABLED` und `KRISTERMIN_NOTIFICATIONS_ENABLED` aktiviert. Die Betreiberoberfläche verwendet die vorhandene Administrator-Anmeldung.

Implementierte Anbindungen und verbleibende Betriebsprüfungen:

1. Direkter Outlook-Client mit UTC-Zeiten, Eigentumsmarkierung, Transaktionskennungen und geschützten Änderungen. Eigene Buchungen werden serialisiert. Unklare Erstellung wird abgeglichen, nicht blind wiederholt. Graph bietet keine atomare Reservierung gegenüber gleichzeitigen manuellen Fremdbuchungen.
2. Dauerhafte Versandbelege unterscheiden angenommen von zugestellt. Unklare Transportausgänge werden zur Prüfung blockiert. WhatsApp wird nur mit freigegebenen Vorlagen für booked/reminder/cancelled/rescheduled aktiviert; andernfalls bleibt E-Mail aktiv.
3. Betreiber-E-Mail über `KRISTERMIN_PROVIDER_EMAIL`; WhatsApp über `KRISTERMIN_PROVIDER_WHATSAPP` oder CHEF_PHONE. Der Zugangsschlüssel kommt aus `KRISTERMIN_CREDENTIAL_KEY` oder wird einmalig auf dem persistenten Volume in `_system/kristermin/credential.key` mit Modus 0600 erzeugt. Zusammen mit dem Terminspeicher sichern.
4. Öffentliches Buchungsformular mit bestätigten Pflichtfeldern, Betreiberoberfläche, Unterlagen-Downloads und persönlichen Absagen sind implementiert. Website-Buchungslink muss beim Wechsel auf `/termin` zeigen.
5. Vor dem Wechsel Archiv, Outlook, SMTP und neue Oberflächen prüfen; eTermin-Onlinebuchung ausschalten und KRISTERMIN freischalten. Kündigung ist bereits erfolgt. Keine erneute Vertragsänderung ausführen.

Der geschützte Endpunkt `/admin/api/kristermin/readiness` zeigt Build `KRISTERMIN-20261130.1` und prüft die echte Outlook-Leseverbindung. Erst nach erfolgreichem Deployment und Laufzeitprüfung live melden. Brain-PC-Dienste werden nicht verändert oder neu gestartet.

## Bearbeitbare Nachrichten und Website

In der Terminverwaltung stehen E-Mail- und WhatsApp-Text sowie E-Mail-Betreff pro Anlass und Empfänger zur Verfügung. Eine Vorschau verwendet ausschließlich Beispieldaten. Speicherung erfolgt mit Versionsprüfung; Änderungen aus einem anderen Browser werden nicht überschrieben. Notwendige Termindaten und Portalzugang werden automatisch ergänzt. Bereits begonnene Nachrichten behalten einen verschlüsselten Textstand für sichere Wiederholungen. Die lokale WhatsApp-Bearbeitung erteilt keine Meta-Freigabe und aktiviert keinen Versand ohne genehmigte Vorlage.

Robert von Ausgefuchst pflegt die externe Website. Buchungsbutton: `https://protokoll.krista.at/termin`. Kundenportal: `https://protokoll.krista.at/kundenportal/termin`. Die Website selbst wird nicht aus diesem Repository veröffentlicht; die Einbindung muss Robert vornehmen.

Die vorhandenen CI-Fehler in Office time classification und Collection source completeness wurden am 30.11.2026 auf unverändertem main `10a295e54d61a68c30de3d2ac7f0ebb1e3d4a4a1` reproduziert: identischer 409/200-Konflikt bei released-time-separation und identische zehn Collection-Fehler. Diese Bestandsfehler werden hier nicht mitgeändert.

## Adaptervertrag

`registerKristermin(app, options)` akzeptiert `dataDir`, `publicBaseUrl`, `requireAdmin`, `config`, `calendar`, `sendJob` und `startWorker`.

- `calendar.busy({from,to,excludeId,metadata})` liefert belegte UTC-Intervalle `{start,end}` oder wirft. Eigene externe Ereignisse beim Verschieben ausschließen; private und ganztägige Belegungen berücksichtigen.
- `calendar.create({input,store})`, `reschedule({id,start,store})`, `cancel({id,details,store})` koordinieren externe Änderung und lokalen Store. Storno muss bei externem Ausfall dauerhaft zur Wiederholung vorgemerkt werden, ohne den Kunden zu verlieren.
- `sendJob(job,{store,slots})` erhält einen geleasten Auftrag; `createSender` erzeugt Texte und ruft Mail-/WhatsApp-Adapter. Fehler führen zu Wiederholung. SMTP bietet keine garantierte Exactly-once-Zustellung bei Prozessabsturz nach Versand; feste Message-ID reduziert diese Grenze nicht auf eine Garantie.
- Worker minütlich, nur ein Prozess. Geheimnisse/Passwörter niemals protokollieren.

## Lokale Vorschau

`node tools/kristermin-preview.js` startet nur auf Loopback Port 4318 mit erfundenem Termin, leeren externen Belegungen und ohne Nachrichtenversand. Die im Terminal ausgegebenen Zugangsdaten gelten nur für diese kurzlebige Demo. Nicht als Produktionsstarter verwenden.

Tests: `node --test TEST/kristermin-*.test.js` (Express/jsdom-Abhängigkeiten aus package.json erforderlich).
