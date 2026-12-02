# Wise-Webhooks: signierter Receive-only-Collector

`POST /api/webhooks/wise` empfängt ausschließlich signierte Wise-Produktionsereignisse. Es werden keine Aufträge, Bestände, Finanzdaten, CRM-Datensätze oder E-Mails geändert. Es gibt weder eine WaWi-Oberfläche noch eine öffentliche Leseschnittstelle für Ereignisse. Eine Wise-Subscription wird durch diesen Code nicht angelegt.

`GET /api/webhooks/wise` liefert nur `{"status":"ready","mode":"receive_only","version":"wise-receiver-v1"}` mit `Cache-Control: no-store`. Das Signal bestätigt den erreichbaren Endpunkt und seinen Modus, nicht die Datenbankgesundheit. Bestehende `/health`- und `/health/ready`-Verträge sowie die Resend-Raw-Body-Verarbeitung bleiben unverändert. Der Wise-Router steht vor dem globalen JSON-Parser und außerhalb der fachlichen Startup-Gates; seine separate, lazy Initialisierung kann die App-Readiness nicht ändern.

## Annahme und Speicherung

Wise signiert die unveränderten HTTP-Bodybytes mit RSA-SHA256. Der Receiver verwendet ausschließlich den fest eingebauten, offiziellen Produktions-Public-Key aus der Wise-Dokumentation. Es gibt keinen Environment-Override für Sandbox-, SCA- oder Testschlüssel. `X-Signature-SHA256` muss kanonisches Base64 einer RSA-2048-Signatur sein. JSON wird erst nach erfolgreicher Signaturprüfung interpretiert. Akzeptiert werden nur unkomprimierte `application/json`-Bodies bis 128 KiB. [1]

Das Envelope muss eine Subscription-UUID, `schema_version` `2.0.0` oder `4.0.0`, einen gültigen ISO-Zeitstempel `sent_at`, einen Ereignistyp und ein Objekt `data` enthalten. Für echte Ereignisse muss ein vorhandenes `data.resource.profile_id` exakt das freigegebene Geschäftsprofil `82107617` sein. Balance-Ressourcen sind ausschließlich EUR `146183881` und USD `146966515`; bei angegebener Währung muss sie zur Ressource passen. Die Balance-Ereignistypen verlangen eine passende `balance-account`-Ressource inklusive Profil. Fremde Profile, Balance-Ressourcen oder widersprüchliche Währungen werden mit 403 abgelehnt.

Unterstützt sind `balances#credit`, `balances#update`, `incoming-transfer#credited` und `account-details-payment#state-change`. Nicht unterstützte, gültig signierte Ereignistypen werden nach Envelope-/Kontoprüfung mit 200 und `tracked:false` ignoriert. Sie erzeugen keinen Datensatz. `incoming-transfer#credited` verlangt seine dokumentierte Incoming-Transfer-UUID und `occurred_at`. Da sein offizielles Thin-Envelope kein Profil enthält, wird es ausschließlich als signaturverifiziert, aber `awaiting_profile_and_payment_details` gespeichert. Auch Ereignisse mit bekanntem Profil bleiben `awaiting_payment_details`; kein Ereignis wird automatisch einer Bestellung zugeordnet. [2] [3] [4] [5]

Optional kann Railway `WISE_WEBHOOK_SUBSCRIPTION_IDS` als kommaseparierte UUID-Liste setzen. Ohne diese Variable funktionieren die erste UI-Verifikation und der anschließende echte Empfang anhand von Signatur und Kontogrenzen. Nicht erlaubte echte Subscriptions ergeben 403, eine fehlerhafte konfigurierte Liste 503. Signierte UI-Tests mit `X-Test-Notification: true` werden erst nach Signatur- und Envelopeprüfung mit 200, `tracked:false`, `test:true` quittiert, aber niemals gespeichert; Platzhalterkonten und noch nicht angelegte Subscriptions dürfen dabei vorkommen. Der Testheader ist nicht Teil der Body-Signatur und dient niemals als Zahlungsbeweis. [1]

Echte unterstützte Ereignisse werden atomar in der allein neuen Tabelle `public.wise_webhook_events` gespeichert: exakte Bodybytes als `bytea`, SHA256-Bodyhash als Primärschlüssel, Typ, Subscription, Schema, optional gültige Delivery-UUID, Sende-/Empfangszeit und unveränderlicher Receive-only-/Verifikations-/Pending-Modus. `X-Delivery-Id` ist nicht signiert und niemals ein Unique-/Deduplizierungsschlüssel. Identische signierte Bodies ergeben 200 mit `duplicate:true`; ein anderer gültig signierter Body mit gleicher Delivery-ID erhält einen eigenen Datensatz. Ein Bodyhash ist nur Zustellungsdeduplizierung, keine Banktransaktions-ID.

Die neue Tabelle wird lazy in einer eigenen checked-out PostgreSQL-Transaktion angelegt, ohne Migration oder Zugriff auf alte Tabellen. PUBLIC erhält auf die neue Tabelle keine Rechte. Es gibt maximal zwei parallele Collector-Transaktionen pro Prozess, eine auf 500 ms begrenzte Verbindungserwartung, serverseitig `statement_timeout <= 3000ms`, `lock_timeout = 250ms`, lokale Einstellungen und eine 3500-ms-Transaktions-Wallclockgrenze. `synchronous_commit = on` stellt vor dem HTTP-ACK den WAL-Commit sicher. SQL-Fehler werden zurückgerollt; ein hängender Socket wird zerstört, statt eine noch laufende `query_timeout`-Transaktion im Pool zurückzulassen. Ohne DB oder bei Persistenzfehlern gibt es 503 und keinen Erfolgs-ACK. Nach einem unklaren COMMIT-Ausgang ist die Wiederholung durch den Bodyhash sicher.

Wise erwartet eine 2xx-Antwort innerhalb fünf Sekunden und wiederholt fehlgeschlagene Zustellungen bis zu 25-mal innerhalb zwei Wochen. Der Collector führt keine externe Detailabfrage innerhalb des Webhookrequests aus. Logs enthalten nur den festen Fehlercode `storage_unavailable`, keine Payloads, Identifikatoren, Signaturen, PII oder DB-Fehlermeldungen. Rohereignisse bleiben private Backenddaten; Zugriff und Aufbewahrung sind betrieblich zu begrenzen. [1]

## Was für eine spätere Zahlungszuordnung noch fehlt

Die Wise-UI-Auswahl „Kontoeinzahlungsereignisse“ ist voraussichtlich `balances#credit`; der tatsächlich gelieferte `event_type` ist maßgeblich. Das offizielle Legacy-Schema 4.0.0 enthält Betrag, Währung, Ressourcenprofil, Balance und Zeitpunkt, aber **keine Bestellreferenz und keine stabile Banktransaktions-ID**. Betrag plus Zeitpunkt reicht deshalb nicht für sichere automatische Bezahlt-Markierung. `balances#update` besitzt weitere Schritte-/Transferreferenzdaten, ist aber auch für Belastungen und sonstige Balanceänderungen zuständig und enthält keinen vollständigen Incoming-Transfer-Kontext. Wise empfiehlt für vollständige Incoming-Details stattdessen `incoming-transfer#credited` mit autorisiertem Fetch der Incoming-Transfer-Ressource. [2] [3] [5] [6]

Neue ausschließlich lesende Live-Befunde des übergeordneten Integrationschecks vom 02.12.2026 zeigen, dass Standard-GETs für bekannte Wise-Transfer-IDs und eine profil-/datumsbegrenzte Transferliste erfolgreich sind. Bekannte eingehende Mailzahlungen wurden darin mit stabiler Transfer-ID, Geschäftsprofil, EUR-Betrag und Bestellreferenz gefunden. Das dabei verwendete `targetAccount` wurde separat als internes, dem Geschäftsprofil gehörendes EUR-Balancekonto verifiziert. Diese interne Transfer-Account-ID ist nicht automatisch dieselbe ID wie eine Webhook-Balance-Ressource. Der Collector selbst hat diese Leseabfragen nicht ausgeführt und verwendet keine Wise-API-Credentials.

Der Blocker ist daher nicht pauschal fehlender Standard-Detailszugang. Für eine spätere, gesondert freizugebende Integration fehlen die eindeutig belegte Webhook-zu-Transfer-ID-Quelle beziehungsweise sichere eventgetriggerte Kandidatenauswahl, Bankkonto-/Profil-/Statussemantik für echte Gutschriften, eine explizite Startbaseline ohne historischen Backfill und die sichere Backend-Credential-Integration. `outgoing_payment_sent` bei einem Standard-Transfer darf hier nicht ungeprüft als neuer Zahlungseingang interpretiert werden. Eine autorisierte Incoming-Details-Abfrage ist noch nicht implementiert. **Es wird derzeit nichts automatisch auf bezahlt gesetzt.**

## Tests ohne Produktionszugriff

Signaturen werden mit frisch generierten lokalen RSA-Schlüsseln über einen ausschließlich im Testcode verwendeten Dependency-Injection-Punkt geprüft. Der produktiv gemountete Router akzeptiert keinen Testkey aus Environment oder HTTP.

```bash
env -u DATABASE_URL ./node_modules/.bin/tsx --test server/wiseWebhookReceiver.test.ts
env -u DATABASE_URL ./node_modules/.bin/tsc --noEmit
```

Die echte PostgreSQL-Fixture akzeptiert ausschließlich `postgresql://wise_fixture@127.0.0.1:55448/wise_webhook_fixture`. Sie ist standardmäßig übersprungen und darf nur gegen einen eigens angelegten, leeren lokalen Wegwerfcluster ausgeführt werden. Sie liest weder `DATABASE_URL` noch eine reale Betriebsdatenbank.

```bash
env -u DATABASE_URL WISE_ISOLATED_POSTGRES=true \
  ./node_modules/.bin/tsx --test server/wiseWebhookReceiver.postgres.test.ts
```

Abgedeckt sind gültige/gefälschte/manipulierte Signaturen, striktes Base64, unsignierte Tests, UI-Platzhalter, Envelope-/Kontogrenzen, Subscription-Allowlist, Thin-Event-Quarantäne, Bodyhash-Deduplizierung, Delivery-ID-Kollisionen, Raw-Parser-/Resend-/JSON-Reihenfolge, Größe/Kompression, DB-Ausfall, ACK erst nach Commit, echter PostgreSQL-Sperrfehler mit Wiederholung, Transaktionsrollback, private Raw-Byte-Persistenz und unveränderte synthetische Fachdatensätze.

## References

[1]: https://docs.wise.com/guides/developer/webhooks/event-handling.md "Wise Webhook event handling and production public key"
[2]: https://docs.wise.com/api-reference/legacy/webhook-event/eventbalancescredit "Wise Legacy balance credit event"
[3]: https://docs.wise.com/api-reference/webhook-event/eventbalancesupdate "Wise Balance update event"
[4]: https://docs.wise.com/api-reference/webhook-event/eventaccountdetailspaymentstatechange "Wise Account details payment state change event"
[5]: https://docs.wise.com/api-reference/webhook-event/eventincomingtransfercredited "Wise Incoming transfer credited event"
[6]: https://docs.wise.com/guides/product/receive-money/incoming-transfer-notifications "Wise Manage incoming transfers notification and fetch"
