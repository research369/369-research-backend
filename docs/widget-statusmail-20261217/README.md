# Widget-Statusmail – deaktivierter Kandidat

Stand: 17.12.2026. Dieser Kandidat ergänzt das bestehende Backend auf Mainbasis `07e87ebd69cd6c38dbd0077f08861f49961f2d1f`. Er ist standardmäßig deaktiviert. Die Vorbereitung umfasst einen separaten Featurebranch und einen Draft-PR, keinen Merge oder Deployment.

## Noch nicht aktivierbar

Die konkrete Empfängeradresse und die Behandlung der Statuswerte `zugestellt` und `abgeholt` sind noch nicht bestätigt. Ein verifizierter fester Absender und eine tatsächlich implementierte WaWi-Orderdetailroute fehlen ebenfalls. Dafür gibt es keine stillschweigenden Defaults. Alle vier Voraussetzungen müssen vor einer gesondert freigegebenen Aktivierung erfüllt sein.

Das Produktionsfrontend `research369/369-research-frontend/main` auf `22d595efa0bb8791ac7ddeeb62b097d0cef233fe` besitzt die Route `/wawi/orders`. Der expandierte Bestellungszustand ist interner Reactstate; ein Orderdetail-DeepLinkhandler ist dort noch nicht implementiert. Die Mail darf deshalb aktuell keine erfundene Detail-URL verwenden. Ein späterer minimaler GET-only-Handler bleibt eine getrennte Frontendänderung.

## Daten aus dem tatsächlichen Order-Lesepfad

`server/orderReadService.ts` extrahiert ausschließlich den bisherigen Core von `order.list` und `order.get`. Beide bestehenden geschützten Procedures verwenden die Helfer. Ihre Authentifizierung, Conditions, weitere DTO-Anreicherung und Geschäftslogik bleiben unverändert. Die Golden-Sourceguards prüfen die vollständigen Originaldateien nach genau gezählten erlaubten Deltas; ihre Baselinehashes stammen aus dem genannten Maincommit.

Der Job liest dieselben Helfer in der vorhandenen `withReadOnlyDatabase`-Transaktion mit `REPEATABLE READ READ ONLY`. Die Liste kommt aus dem echten `order.list`-Core, die Positionen aus dem echten `order.get`-Core. `order.get` akzeptiert weiterhin die kanonische `orderId` oder die vorhandene `externalOrderReference` und lädt Items nach der gefundenen kanonischen `order.orderId`.

Die Datenfelder sind `orderId`, `orderDate`, `firstName`/`lastName`, `total`, `status` sowie `order_items.name` und `order_items.quantity`. Der Job hängt Dosage nicht zusätzlich an den Namen. Bestellbestätigungen werden nicht ausgewertet. Ein fehlender oder inkonsistenter Detailabruf verhindert die gesamte neue Mail; es entsteht keine Teilmail mit erfundenen Positionen.

Reale Statuswerte: `offen`, `bezahlt`, `gepackt`, `versendet`, `zugestellt`, `abgeholt`, `storniert`. `alle` ist nur der vorhandene Listenfilter, kein Bestellstatus. Die Ausschlussmenge wird ausdrücklich konfiguriert und gegen diese Werte geprüft. `versendet` und `storniert` müssen in jedem Fall ausgeschlossen sein; eine Fehlkonfiguration kann diesen verbindlichen Auftrag nicht aufweichen. Die Entscheidung zu `zugestellt` und `abgeholt` bleibt offen.

## Exakter Mailvertrag

Betreff: `[369] Offene Bestellungen`.

Der reine Textbody enthält exakt drei Zeilen, ohne Markdown oder Zusatztext:

```text
===WIDGET-JSON===
<einzeiliges JSON>
===END===
```

Das JSON hat ausschließlich diese Struktur:

```json
{
  "generatedAt": "2026-12-17T06:00:00+01:00",
  "currency": "EUR",
  "totalOpenValue": 0,
  "orders": []
}
```

Jede ausgegebene Bestellung enthält genau `number`, `createdAt`, `customer`, `total`, `status`, `url`, `items`; jede Position genau `name` und `qty`. `customer` ist nur der Name. Die URL ist auf die konfigurierte HTTPS-WaWi-Origin begrenzt und enthält weder Zugangsdaten noch Auth-/Token-/Key-/Secretparameter.

`generatedAt` trägt den tatsächlichen Europe/Berlin-Offset. Die Liste ist nach Datum absteigend und bei Gleichstand stabil nach Bestellnummer sortiert, maximal 40 Einträge. Die Bruttosumme und der stabile Fingerprint berücksichtigen dagegen **alle** offenen Bestellungen und deren Detailpositionen. Eine Änderung der 41. Bestellung und der Abgang der letzten Bestellung werden dadurch erkannt. Der Fingerprint enthält keinen Generierungszeitstempel.

Bruttobeträge werden aus den gespeicherten Dezimalwerten centgenau mit BigInt verarbeitet. Null, fehlende, negative, exponentielle oder nichtnumerische Beträge werden nicht in Nullwerte umgedeutet; echte Nullbeträge bleiben gültig. Es gibt keine neue Steuer- oder Rabattrechnung.

Es werden keine E-Mailadressen, Telefonnummern, Versand-/Rechnungsadressen, Notizen, SKU-, Schlüssel- oder Tokenfelder in die Projektion übernommen. Freitext und URLs werden strikt validiert.

## Ereignisse, Tageslauf und dauerhafter Zustand

Der app-native Worker nutzt PostgreSQL `LISTEN/NOTIFY` und die vorhandene App-Laufzeit. Änderungen werden nach COMMIT ohne Nutzdaten im Notify-Payload signalisiert. Bei ROLLBACK gibt es kein Ereignis. Tageslauf ist 06:00 Europe/Berlin mit DST-bewusster Berechnung. Reconnect und Start führen einen aktuellen Abgleich aus; es gibt keinen Manus-Pollingdienst.

Nur bei ausdrücklich aktiviertem Start werden zwei eigene Tabellen und eigene Trigger/Function installiert: `public.widget_status_mail_state`, `public.widget_status_mail_outbox` und der leere Notifykanal `widget_status_mail_changed`. Operative Order-/Itemdatensätze werden nicht verändert. Die DDL verwendet eine eigene Advisorylock-Namespace, begrenzte Lock-/Statementtimeouts und kontrollierten Cleanup. Ohne Aktivierung gibt es keine Schema-, Datenbank-, Listener-, Timer- oder Provideraktion.

Eine Session-Advisorylease über alle Instanzen schützt Stage, Versand und ACK. Während des Provideraufrufs bleibt keine Businesstransaktion offen. Ein unveränderlicher Pendingbody und seine UUID werden vor dem ersten Versand gespeichert. Erst bestätigte Providerannahme mit ID wird atomar quittiert. Bei unbekanntem Ausgang, Sendfehler oder ACKfehler bleiben Body und Idempotenzschlüssel für den Retry gleich. Nach Annahme folgt ein frischer Abgleich für Änderungen während des Versands.

Verwendet wird der bestehende Resendprovider und dessen vorhandener API-Key, kein neuer Maildienst. Providerannahme ist kein Zustellnachweis. Resend speichert Idempotenzschlüssel 24 Stunden; ungeklärte Pendingeinträge werden ab 23 Stunden für Operatorreview gesperrt, statt nach Ablauf blind erneut zu senden. Änderungen der Empfänger-/Routenkonfiguration sperren ein dazu nicht passendes Pending ebenfalls. Kein automatisches Löschen oder Umadressieren des Pending.

Ein eigener PG-Client-Errorlistener verhindert, dass Verbindungsabbrüche während Snapshot-/Providerwartezeit als ungefangenes Error-Event den Server beenden. Die Session wird danach verworfen. Das Pendingalter wird mit einer frischen injizierbaren Uhr unmittelbar vor dem Transport geprüft, nicht mit dem Kickstartzeitpunkt. Auch ein Datenabruf über 60 Sekunden erzeugt damit kein fälschlich zukünftiges Pending.

## Konfiguration ohne Defaults

| Variable | Vorgabe bei späterer Aktivierung |
|---|---|
| `WIDGET_STATUS_MAIL_ENABLED` | Nur der exakte Wert `true` startet den Job. Fehlend oder anders: deaktiviert. |
| `WIDGET_STATUS_MAIL_FROM` | Bestätigter fester Absender als einzelne E-Mailadresse. |
| `WIDGET_STATUS_MAIL_TO` | Konkrete autorisierte Empfängeradresse. |
| `WIDGET_STATUS_MAIL_SENDER_VERIFIED` | Exakt `true` nach belegter Senderverifikation. |
| `WIDGET_STATUS_MAIL_EXCLUDED_STATUSES` | Explizite kommagetrennte Menge echter Statuswerte, ohne Duplikate. |
| `WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE` | Echte veröffentlichte Detailroute, exakt einmal `{orderId}`. |
| `WIDGET_STATUS_MAIL_WAWI_ORIGIN` | Exakte HTTPS-Origin der tatsächlichen WaWi. |
| `WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA` | 40-stelliger Commit-SHA des belegten DeepLinkhandlers. |

Keine Empfänger-, Absender- oder URLwerte werden mit diesem Draft konfiguriert. Der SHA ist ein verpflichtender Betriebsbeleg, keine automatische Verifikation des Frontenddeployments.

## Prüfungen und Grenzen

Der integrierte Lauf bestand mit 198 Tests. Nach drei zusätzlichen Konfigurationsregressionen bestand der finale schlüsselfreie CI-Harness mit 192 Widgettests; separat bestanden alle neun bestehenden RPP/emailService-Regressionen. Der abschließende Prüfbereich umfasst damit 201 bestandene Tests, null Fehler und null Skips. Sie enthält Projektion/DST/Datenschutz, Store/Fault-Cleanup, Runner/Disabled/Retry/Concurrency, Main-Sourceguards und eine echte isolierte PostgreSQL-Prüfgruppe. Die native Gruppe belegt gemeinsame list/get-Positionsquelle, kanonische und externe Referenz, Notify erst nach COMMIT, keinen Notify nach ROLLBACK, unveränderlichen Retry über neuen Store, Mehrinstanzenschutz und Empty-Mail nach Abgang der letzten Bestellung.

`bash scripts/test-widget-statusmail.sh` startet eine eigene kurzlebige PostgreSQL16-Instanz nur am Unixsocket, führt alle Widgettests mit leerer Provider-/DB-Konfiguration aus und beendet und entfernt den Cluster kontrolliert. PostgreSQL16-Binaries müssen lokal vorhanden sein; bei Bedarf kann `WIDGET_TEST_PG_BIN` gesetzt werden. Das bestehende CI-Manifest erkennt diesen neuen expliziten Fixtureowner. Keine bestehende Fixture wird aus dem Unitrunner entfernt oder umklassifiziert. Die neue dedizierte Workflowdatei führt Code-Typecheck und Harness auf Pull Requests aus; sie besitzt keinen Deployschritt und keine Providersecrets.

Die ursprünglichen Auth-/DB-/Env-/Mail-/Status-/RPP-/Schema-/Package-/Lockquellen werden bytegleich geschützt. Nur `orderRouter.ts` und `index.ts` haben eng begrenzte Änderungen an bestehenden Runtimequellen. Alle anderen Änderungen sind neue Feature-/Reader-/Testdateien, der neue CI-Harness/Workflow oder diese Dokumentation.

Die komplette Code-Typprüfung verwendet `tsc --noEmit --declaration false` bei unverändertem `tsconfig.json`. Der normale Aufruf `tsc --noEmit` reproduziert unter dem lokalen pnpm-Layout 51 bestehende TS2742-Deklarationsportabilitätsfehler. Datei, Fehlercode und Anzahl sind auf unverändertem Main und Kandidat identisch. Der Draft behebt diese unabhängige Baseline nicht und behauptet keinen pauschalen Standard-Typecheck-PASS.

Es wurden keine produktiven Authrequests, Bestellungen, Kunden, Provider-Mails oder Status-/Stammdatenänderungen durchgeführt. Hauptshop, Commerce-Staging, produktive WaWi, Payment, DHL und bestehende Bestätigungsmails wurden nicht deployed oder umkonfiguriert. Live-authentifiziertes list/get und Mailzustellung gehören nicht zum abgeschlossenen lokalen Prüfbereich.

## Quellen

- [Main-Orderrouter](https://github.com/research369/369-research-backend/blob/07e87ebd69cd6c38dbd0077f08861f49961f2d1f/server/orderRouter.ts)
- [Bestehender Readonly-DB-Kontext](https://github.com/research369/369-research-backend/blob/07e87ebd69cd6c38dbd0077f08861f49961f2d1f/server/db.ts)
- [Productionfrontend-Router](https://github.com/research369/369-research-frontend/blob/22d595efa0bb8791ac7ddeeb62b097d0cef233fe/client/src/App.tsx)
- [Resend-Idempotenzvertrag](https://resend.com/docs/dashboard/emails/idempotency-keys)
