# RPP-WaWi-Lesevertrag v1

**Produktionsstand 29.11.2026:** Der read-only Router wurde zunächst aus Commit `3976b26a53de551999148307c9a66b63832a57e3` gezielt ausgerollt. GitHub-`main` wurde später auf `658fd9fd5779081b721240d9317768a4dd3f50ed` aktualisiert; dieser Commit enthält denselben Router und zusätzlich Dokumentation. Aktives WaWi-Deployment `6b563bf8-7422-46f1-986c-6c60358ab31d` übernahm danach die beiden unterschiedlichen, serverseitig gespeicherten Verbindungsschlüssel. Ein gültig signierter synthetischer Request aus dem Backend mit ausschließlich einer `example.invalid`-Adresse erhielt `503 store_currency_not_confirmed`: Authentisierung und Assertion wurden bestanden, anschließend verweigerte der ausgeschaltete Währungsschalter vor einer DB-Abfrage. Anonyme und falsch autorisierte Requests erhielten `401`. Die RPP-Bewerbungsanbindung und ein echter Abruf mit einem verifizierten Kundenkonto sind damit noch **nicht** aktiviert oder getestet. Die elf vorhandenen fremden vorgemerkten Railway-Änderungen wurden nicht übernommen.

## Zweck und Grenzen

`POST /api/rpp-read/aggregate` ist ausschließlich für das vertrauenswürdige **RPP-Backend**. Es liefert einen rechnerischen Marker und ein Aggregat über genau einen WaWi-Kunden und den Store `369research`; es ist kein allgemeiner Kunden-, Bestell-, Artikel- oder Schreibzugang. RPP muss die anfragende Person authentifizieren und deren Mailadresse tatsächlich selbst bestätigen, bevor es einen Beleg signiert. Ein öffentliches Formular darf niemals frei eingegebene Adressen als bestätigt signieren. Die E-Mail-Bestätigung beweist Kontrolle des Postfachs, nicht rechtliche Identität; geteilte Postfächer und frühere falsche WaWi-Zuordnungen bleiben manuell zu prüfen. Keine Identität wird geändert oder zusammengeführt.

Der 150-Euro-Marker ist **nur** ein Vergleich des nachfolgend beschriebenen technischen Bestellsummenaggregats, **keine Zulassung**, kein Vertragsschluss und keine Owner-Freigabe. Für Selbstbewerbung ist weiterhin eine gesonderte Owner-Freigabe erforderlich. Persönlicher Owner-Direktstart hat nach vorliegender Regel keine 150-Euro-Voraussetzung. Die fachlichen Berechnungsdetails (insbesondere Versand, Rabatt, Guthaben, Teilzahlungen/-versand und spätere Teilerstattungen) sind noch zu entscheiden. Die aktuell verfügbare Quelle kann nicht alle diese Sachverhalte sicher aufklären: **`admission_decision` ist daher immer `manual_review`**, auch bei `threshold_reached: true`. RPP darf daraus bis zur fachlichen Freigabe keine automatische positive Entscheidung ableiten.

## Serverseitige Konfiguration

- `RPP_WAWI_READ_SECRET`: eigene zufällige 32 Bytes als 64 Hex-Zeichen; nur RPP-Backend und WaWi-Backend.
- `RPP_WAWI_ASSERTION_SECRET`: **andere** zufällige 32 Bytes als 64 Hex-Zeichen; nur RPP-Backend und WaWi-Backend. Beispiel zur lokalen Generierung jedes einzelnen Secrets: `openssl rand -hex 32`. Nicht aus Beispielen übernehmen, nicht im Code/Browser/loggen. Rotation beider Seiten koordiniert vornehmen; keine Fallback-Keys. Bei fehlender Konfiguration, gleichem Secret oder Gleichheit zu Jarvy-, Internal-, JWT-, Operations-, Guardian- oder PepGPT-Keys fail-closed.
- `RPP_WAWI_369RESEARCH_EUR_GROSS_CONFIRMED=true` ist bislang nicht gesetzt; die API meldet deshalb `503 store_currency_not_confirmed`. Das Flag ist eine betriebliche Konvention und **kein** Nachweis jeder historischen Zeile. Der Shop bezeichnet Preise als EUR inklusive MwSt.; der WaWi-Checkout berechnet `subtotal - discount + shipping` und speichert zweistellig, und der Jarvy-Vertrag bezeichnet EUR. Im Schema `orders` existiert jedoch kein Währungsfeld; eine historische Migration ordnete alte Zeilen pauschal dem Store `369research` zu, ohne Herkunft und Währung einzeln zu prüfen. Bei Aktivierung muss dieser Vorbehalt dokumentiert und ein unklarer Fall dem Owner zur Prüfung zugänglich sein. Versand ist im Endbetrag enthalten, eingelöstes Guthaben bereits abgezogen und eine vollständige Teilrefundhistorie ist nicht nachgewiesen. Eine vollständige historische oder steuerrechtliche Prüfung ist damit nicht behauptet.
- Ausschließlich HTTPS; Secrets und Mail/Assertion nicht in URL, Proxy-, Request-, Fehler- oder Anwendungslogs speichern; TLS-Terminierung und Netz-/Gateway-Regeln gesondert betreiben. Nur Serverzugriff, Browser-`Origin` wird abgewiesen. WaWi verwendet zusätzlich IP-Limit 120/min und RPP-weites Limit 30/min **pro Prozess**; bei mehreren Instanzen oder Neustarts ist ein geteiltes bzw. Gateway-Rate-Limit nachzurüsten. Gegen Fehlversuche und Missbrauch sind Monitoring und Zugriffskontrolle erforderlich; die lokale Begrenzung ist nicht replikaübergreifend.

## RPP-Assertion und Request

RPP signiert für jeden Abruf serverseitig ein HS256-JWT mit dem separaten `RPP_WAWI_ASSERTION_SECRET`. Claims müssen exakt dieses Schema haben (keine zusätzlichen Claims):

```json
{
  "iss": "369-rpp",
  "aud": "369-wawi-rpp-read",
  "sub": "opake_RPP_Account_ID",
  "store_key": "369research",
  "email": "person@example.invalid",
  "email_verified_at": 1795900000,
  "iat": 1795900100,
  "exp": 1795900400
}
```

Zeitwerte sind Unix-Sekunden, `email_verified_at <= iat`, `exp > iat`, höchstens 300 Sekunden Laufzeit. `iat` darf höchstens 15 Sekunden in der Zukunft liegen und maximal 300 Sekunden alt sein; `exp` muss zum Abruf noch in der Zukunft liegen. `sub` ist eine opake serverseitig authentifizierte Konto-ID (1–128 `[A-Za-z0-9_-]`); die Mail ist max. 320 Zeichen, ASCII, gültige Syntax, keine äußeren Leerzeichen. Sie muss **exakt** der WaWi-Kundenadresse entsprechen, Groß-/Kleinschreibung eingeschlossen. Nicht die Mail-Adresse aus einem ungeprüften Public-Request verwenden; `email_verified_at` muss aus dem vertrauenswürdigen RPP-Account-Verifizierungsdatensatz stammen. Die Assertion ist kurzzeitig wiederverwendbar, also wie ein Secret behandeln; sie hat keinen persistenten Replay-Speicher. WaWi bezieht den Store aus dem festen Contract und prüft zugleich den signierten Store-Wert; andere Stores sind nicht freigeschaltet.

```http
POST /api/rpp-read/aggregate HTTP/1.1
Authorization: Bearer <RPP_WAWI_READ_SECRET>
Content-Type: application/json

{"assertion":"<HS256-JWT>"}
```

Kein Query-Parameter, kein frei übergebener Customer-ID-Filter, keine zusätzlichen Body-Felder; maximal 6 KiB JSON, JWT maximal 4096 Zeichen, keine komprimierten Bodys. Die Route befindet sich hinter der existierenden WaWi-Readiness-Sperre. Alle Antworten `Cache-Control: no-store`.

## Antworten

Rechnerisches Ergebnis nach erfolgreichem Matching (`HTTP 200`):

```json
{
  "status": "ok",
  "store_key": "369research",
  "currency": "EUR",
  "gross_total_cents": "15000",
  "threshold_cents": 15000,
  "threshold_reached": true,
  "eligible_order_count": "2",
  "scope": "linked_orders_only",
  "admission_decision": "manual_review",
  "as_of": "2026-11-29T01:00:00.000Z"
}
```

Die Cent-Summe und Bestellanzahl sind Dezimal-Strings, um Überläufe/Fließkommafehler in anderen Sprachen zu vermeiden; die konstante Schwelle ist Integer 15000. Ein `ok` heißt ausschließlich technisch aggregiert. `scope` begrenzt den Aussagebereich auf die tatsächlich zugewiesenen Daten. Ein Nullwert bedeutet **nicht**, dass keine anderen bislang nicht zugeordneten oder anders erfassten Bestellungen existieren.

`HTTP 200 {"status":"manual_review"}` enthält absichtlich keine Summe, wenn keine oder mehrere Kandidaten passen, die eindeutige Mail nicht exakt übereinstimmt, eine gleichlautende Store-Bestellung einem anderen bzw. keinem Kunden zugeordnet ist oder ein relevantes Status-/Geldfeld widersprüchlich oder unvollständig erscheint. Nicht als Schwelle nicht erreicht, Registrierungserfolg oder Kundenexistenznachweis behandeln; sicher an ein befugtes manuelles Verfahren leiten. Auch technisch erfolgreiche Aggregate stehen immer unter der oben genannten `admission_decision: manual_review`.

`400 invalid_request`: falscher Body; `401 unauthorized` oder `invalid_assertion`: Bearer bzw. Beleg ungültig; `403 server_to_server_only`: Browser-Origin; `405 aggregate_only`: Methode/Pfad; `413 invalid_request`: Body zu groß; `429 rate_limited`: später erneut versuchen; `503 rpp_not_configured`, `store_currency_not_confirmed` oder `wawi_unavailable`: nicht als negatives Prüfungsergebnis behandeln, kontrolliert später erneut versuchen. Initialisierung kann das vorhandene allgemeine `503` liefern. Nichts davon erlaubt Zugang oder ersetzt die Owner-Freigabe.

## Datenmodell, Status und Vollständigkeit

- `customers.email` ist nicht einzigartig und im WaWi-Schema nicht als verifiziert markiert. Erst werden maximal zwei Kandidaten via `lower(btrim(email))` gefunden; exakt ein Kandidat ist erforderlich und dessen gespeicherte E-Mail muss vollständig exakt der vom RPP bestätigten Adresse entsprechen. Keine fuzzy Suche. Die Ermittlung der Summe erfolgt danach **nur** über `orders.customer_id` dieses Kunden, nicht über E-Mail. Identische E-Mail verknüpft niemals zusätzliche Aufträge. Bei einer Store-Bestellung mit dieser Mail, aber anderer oder fehlender `customer_id`, wird geprüft statt geraten. Anderslautende oder leere E-Mails bei unzugeordneten Altbestellungen sind nicht zuverlässig auffindbar. Die WaWi-Kunden werden global geführt, nicht pro Store; Store-Grenze wird daher für Aufträge ausdrücklich angewendet.
- Die Quelle ist `orders.total numeric(10,2)` und die Filter `orders.store_key='369research'`, `orders.customer_id=<eindeutiger Kunde>`, `paid_at IS NOT NULL`, `shipped_at IS NOT NULL`, `status IN ('versendet','zugestellt')`, `cancelled_at IS NULL`, `total > 0`. `status='storniert'` oder ein `cancelled_at` schließt immer aus. Ein nicht abgeschlossener unbezahlter/unversendeter Auftrag zählt nicht. Widerspruch (beispielsweise versendet ohne Zahlung/Zeitstempel oder beide Marker bei unpassendem Status) führt zu `manual_review`; nicht zu einem negativen oder positiven Erfüllungsbescheid.
- WaWi-`paid_at` und `shipped_at` sind die autorisierten Statusquellen; keine unabhängigen Bank- oder Speditionsnachweise werden verlangt. `updateStatus` setzt die WaWi-Zeitstempel bei Statusänderungen. Das ist ein interner Betriebsstatus, kein unabhängiger Beleg tatsächlicher Bank- oder Zustellereignisse. `abgeholt` zählt nicht als Versand.
- SQL summiert PostgreSQL-`numeric` exakt und konvertiert erst nach der Summe in Cent; `BigInt` vergleicht mit 15000. Ein-/Ausgabe enthält keine Kunden- oder Bestelllisten. `orders.total` enthält Versand, berücksichtigt bereits den checkoutseitig im Discount enthaltenen Guthabeneinsatz und kann nicht ohne weitere fachliche Entscheidung als Bruttowarenwert ohne Versand interpretiert werden. `subtotal`, `discount`, `shipping` müssen nichtnegativ und exakt zur Summe passend sein, sonst Review. Der bestehende Checkout lässt in Einzelfällen bis zu zwei Cent Toleranz zu; solche Fälle sind hier absichtlich Review.
- Teilrückerstattungen, Retouren, Teilzahlungen und Teilversand werden nicht vollständig aus diesem Modell belegt oder automatisch verrechnet. `cancelled_at`/Stornostatus erkennen ganze Stornos; ihr Fehlen beweist keine Freiheit von Teilerstattungen. Alte fehlerhaft zugewiesene Aufträge, gelöschte Aufträge, abweichende oder leere Adressen können ebenfalls die Vollständigkeit einschränken. Keine vorgetäuschte Vollständigkeit oder finale RPP-Zulassung. Manuelle Prüfung muss diese Grenzen berücksichtigen.
- Alle DB-Abfragen laufen parameterisiert in einer `REPEATABLE READ READ ONLY`-Transaktion mit lokalem 5-Sekunden-Statement-Timeout. Es erfolgt keine Migration, Tabellenänderung, Identitätskorrektur oder Schreiboperation. Der lesende Snapshot ist kein dauerhaftes Echtzeitversprechen; zeitnah vor einer separaten Owner-Entscheidung erneut prüfen.

## Testen und Anschluss

`scripts/test-rpp-read.sh` benötigt installierte Node-Abhängigkeiten und lokale PostgreSQL-16-Binaries. Es erzeugt eine neue temporäre Instanz nur auf einem privaten Unix-Socket ohne TCP-Listener, ausschließlich synthetische Daten und löscht sie anschließend. Nie gegen echte Kunden-/Produktivdaten umstellen. Danach `npx tsc --noEmit`.

Für den tatsächlichen Anschluss fehlen insbesondere der in den Produktivstand integrierte RPP-seitige Aufrufer mit persönlicher Mailbestätigung, Zugriffskontrolle und JWT-Signatur, ein manueller Prüfprozess sowie die gesonderte Owner-Freigabe. Die beiden neuen Secrets sind auf beiden Seiten gespeichert, der WaWi-Prozess hat sie übernommen und die öffentliche HTTPS-Strecke wurde synthetisch bis zum abgeschalteten Währungsgate geprüft. Ein replikaübergreifendes Gateway-Rate-Limit ist weiterhin gesondert zu betreiben. Ein isolierter RPP-Bewerbungskandidat mit synthetischem Cross-Router-Test ist vorhanden, jedoch noch nicht produktiv zusammengeführt. Er muss Fälle `manual_review` und möglicherweise unvollständige, unterschwellige Historie zur Ownerprüfung leiten statt sie als definitive Nichterfüllung darzustellen; insbesondere normalisiert RPP E-Mails, während WaWi bislang exakte Schreibweise verlangt. Die Nutzerregel lautet mindestens 150 Euro insgesamt, bezahlt und versendet; die erkannten Datenmodellgrenzen sind im manuellen Review offenzulegen, nicht stillschweigend als vollständige Historie zu behandeln.
