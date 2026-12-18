# Widget-Statusmail – app-nativer Hauptbackend-Job

Stand: 17.12.2026. Der ursprüngliche deaktivierte Kandidat auf `07e87ebd69cd6c38dbd0077f08861f49961f2d1f` wurde additiv mit dem aktuellen Main `76cb3c6f0ccbfa261f414c05177b8ab99cdaf4b7` zusammengeführt. Die bestehenden Paid-BAC-/Packworkspaceänderungen aus Main bleiben vollständig erhalten. Es gibt keinen Rebase, Forcepush, Commerce-Staging-Port oder Austausch bestehender Router.

## Bestätigter Auftrag und verbleibende Betriebsbelege

Die Nutzerantwort vom 17.12.2026, 13:48 CET bestätigt Empfänger, Statussemantik und Wiederverwendung des vorhandenen NoReply-Absenders. Finalisierung, koordinierter Gitmerge und bestehender Produktionsdeployweg sind freigegeben. Eine zusätzliche Routinefreigabe für diese Werte ist nicht erforderlich. Die konkrete Empfängeradresse bleibt ausschließlich in der privaten Betriebskonfiguration, nicht in diesem öffentlichen Repository.

Offen sind ausschließlich `offen`, `bezahlt`, `gepackt`. Ausgeschlossen werden ausdrücklich `versendet,zugestellt,abgeholt,storniert`. Der vorhandene zentrale NoReply-Absender ist `noreply@coreversand.de`; die bestehende Resenddomain ist verifiziert und Sending aktiviert. Keine neue Domain, kein neuer Maildienst und kein zusätzlicher Providerkey.

Die ausdrückliche Nutzerfreigabe vom 18.12.2026, 04:36 CET ersetzt den bisherigen Frontend-Veröffentlichungsblocker: Aktivierung im expliziten URLmodus `empty` ist erlaubt. Jede ausgegebene Order enthält dabei das Feld `url` exakt als leeren String; kein Feldverlust und kein erfundener Link. Standardmäßig bleibt der Job deaktiviert. Vor Aktivierung ist der bestehende produktive Sender-/Providerscope weiterhin tatsächlich zu prüfen. Ein Konfigurationswert `SENDER_VERIFIED=true` allein ist kein Sendernachweis.

Production-Frontendbasis ist `research369/369-research-frontend/main` auf `0f9e46e65afc887f2d8751d7368454b689fb4bf4`. Der getrennte Frontendowner implementiert den minimalen Handler auf der bestehenden Route `/wawi/orders?orderId=<encoded canonical orderId>`. Ein Querylink darf nicht die normale Liste mounten, da deren bestehender Mount AutoInvoiceaktionen auslösen kann. Ohne Query bleibt die bestehende Liste unverändert. Ein sicherer lokaler Loginreturn muss den Link erhalten; kein OpenRedirect und keine neue Auth-/Tokenanlage. Erst ein späterer Wechsel auf `detail` benötigt tatsächlichen Handler-Publish-ACK und belegte Production-Origin-/Site-/Branchbindung. Es gibt keinen automatischen Moduswechsel.

## Tatsächlicher Order-Lesepfad

`server/orderReadService.ts` extrahiert ausschließlich den bisherigen Core von `order.list` und `order.get`. Beide geschützten Procedures verwenden diese Helfer. Authentifizierung, Conditions, DTO-Anreicherung und Geschäftslogik bleiben unverändert. Die Golden-Sourceguards prüfen die vollständigen Originaldateien nach exakt gezählten erlaubten Widgetdeltas gegen den aktuellen Main. Die ursprünglichen Goldens auf `07e87…` bleiben in der unveränderten Gitgeschichte und den ursprünglichen Prüfbelegen erhalten.

Der Job liest dieselben Helfer in der vorhandenen `withReadOnlyDatabase`-Transaktion mit `REPEATABLE READ READ ONLY`. Die Liste kommt aus dem echten `order.list`-Core, Positionen aus dem gemeinsamen tatsächlichen `order.get`-Core. `order.get` akzeptiert weiterhin kanonische `orderId` oder `externalOrderReference`; Items werden nach der gefundenen kanonischen `order.orderId` geladen.

Verwendet werden `orderId`, `orderDate`, `firstName`/`lastName`, `total`, `status` sowie `order_items.name` und `order_items.quantity`. Keine Auswertung von Bestellbestätigungen und kein zusätzliches Dosageanhängen. Fehlende oder inkonsistente Details verhindern die gesamte neue Mail; keine Teilmail mit erfundenen Positionen. Reale Statuswerte sind `offen`, `bezahlt`, `gepackt`, `versendet`, `zugestellt`, `abgeholt`, `storniert`; `alle` ist nur Listenfilter. Die Ausschlussmenge wird explizit validiert; versendet und storniert sind immer zwingend ausgeschlossen.

## Exakter Mailvertrag

Betreff: `[369] Offene Bestellungen`.

Der reine Textbody besteht exakt aus drei Zeilen, ohne Markdown, Zusatztext oder Leerzeichen an den Markern:

```text
===WIDGET-JSON===
<einzeiliges JSON>
===END===
```

JSON-Felder: `generatedAt`, `currency: "EUR"`, `totalOpenValue`, `orders`. Pro Order ausschließlich `number`, `createdAt`, `customer`, `total`, `status`, `url`, `items`; pro Position ausschließlich `name`, `qty`. `customer` enthält nur den Namen. URL: konfigurierte HTTPS-WaWi-Origin, keine Zugangsdaten und keine Auth-/Token-/Key-/Secretparameter.

`generatedAt` trägt den Europe/Berlin-Offset. Orders stehen nach Datum absteigend und bei Gleichstand stabil nach Bestellnummer, maximal 40 Einträge. Bruttosumme und stabiler Fingerprint berücksichtigen dagegen **alle** offenen Bestellungen und deren tatsächliche Detailpositionen. Auch Änderung der 41. Order oder Abgang der letzten Order wird erkannt. Der Fingerprint enthält keinen Generierungszeitstempel.

Gespeicherte Bruttobeträge werden centgenau mit BigInt verarbeitet. Fehlend, null, negativ, exponentiell oder nichtnumerisch wird nicht als Nullbetrag umgedeutet; echte Nullbeträge bleiben gültig. Keine neue Steuer-/Rabattrechnung. Keine E-Mail-, Telefon-, Versand-/Rechnungsadress-, Notiz-, SKU-, Schlüssel- oder Tokenfelder in der Projektion; Freitext und URLs werden strikt validiert.

## App-native Ereignisse und dauerhafter Zustand

Der Worker nutzt PostgreSQL `LISTEN/NOTIFY` und die vorhandene App-Laufzeit. Änderungen erzeugen erst nach COMMIT ein leeres Notify; kein Ereignis nach ROLLBACK. Tageslauf: 06:00 Europe/Berlin mit DST. Reconnect und Start gleichen frisch ab. Kein Manus-Pollingdienst oder zusätzlicher Scheduler.

Nur aktivierter Start installiert zwei eigene Tabellen (`public.widget_status_mail_state`, `public.widget_status_mail_outbox`) und eigene Trigger/Function mit leerem Kanal `widget_status_mail_changed`. Operative Order-/Itemdatensätze werden nicht verändert. DDL: eigene Advisorylock-Namespace, begrenzte Lock-/Statementtimeouts, kontrollierter Cleanup. Deaktiviert: keine Schema-, DB-, Listener-, Timer- oder Provideraktion.

Eine Session-Advisorylease über alle Instanzen schützt Stage, Versand und ACK. Keine Businesstransaktion während Provider-I/O. Unveränderlicher Pendingbody und UUID werden vor dem Versand gespeichert. Nur bestätigte Providerannahme mit ID wird atomar quittiert. Unbekannter Ausgang, Send- oder ACKfehler behalten denselben Body/Idempotenzschlüssel. Nach Annahme folgt frischer Abgleich für Änderungen während des Versands.

Bestehender Resendprovider und produktiver bestehender API-Key. Annahme ist kein Zustellnachweis. Resend-Idempotenzfenster: 24 Stunden; ungeklärtes Pending wird ab 23 Stunden für Operatorreview gesperrt, statt nach Ablauf blind erneut gesendet. Geänderte Empfänger-/Routenkonfiguration sperrt unpassendes Pending; kein automatisches Löschen oder Umadressieren.

Ein eigener PG-Client-Errorlistener verhindert ungefangene Verbindungsfehler während Snapshot-/Providerwartezeit; defekte Session wird verworfen. Pendingalter wird unmittelbar vor Transport mit frischer injizierbarer Uhr geprüft, nicht mit Kickstartzeitpunkt. DailyDue wird nach dem Snapshot frisch berechnet.

## Explizite Konfiguration

| Variable | Vorgabe |
|---|---|
| `WIDGET_STATUS_MAIL_ENABLED` | Nur exakt `true` startet; fehlend oder anders deaktiviert. |
| `WIDGET_STATUS_MAIL_FROM` | Vorhandene bestätigte NoReply-E-Mailadresse. |
| `WIDGET_STATUS_MAIL_TO` | Private, konkret autorisierte Empfängeradresse. |
| `WIDGET_STATUS_MAIL_SENDER_VERIFIED` | Exakt `true` erst nach Betriebsnachweis. |
| `WIDGET_STATUS_MAIL_EXCLUDED_STATUSES` | `versendet,zugestellt,abgeholt,storniert`. |
| `WIDGET_STATUS_MAIL_URL_MODE` | Explizit `empty` für Aktivierung ohne Frontendrelease; später `detail`. Fehlend bleibt ausschließlich mit gültiger Detailkonfiguration kompatibel; unbekannte Werte werden abgelehnt. |
| `WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE` | Nur in `detail`: exakt `<origin>/wawi/orders?orderId={orderId}`, keine zusätzlichen Parameter oder Pfade. |
| `WIDGET_STATUS_MAIL_WAWI_ORIGIN` | Nur in `detail`: exakte HTTPS-Origin der tatsächlichen Production-WaWi. |
| `WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA` | Nur in `detail`: 40-stelliger Commit-SHA des veröffentlichten Handlers. |

Kein Absender-/Empfängerdefault und kein impliziter Leermodus. `empty` benötigt keine Frontendvariablen, ruft keinen URLgenerator auf und berücksichtigt ungenutzte Detailvariablen nicht im Konfigurationshash. Der Modus ist Teil des Konfigurationshashs; ein offenes Pending mit anderem Hash bleibt unverändert gesperrt. Vor einem späteren Moduswechsel muss das ursprüngliche Pending korrekt abgeschlossen oder ein ungeklärter Ausgang separat durch den Operator geprüft werden: kein Umschreiben unter gleicher UUID und kein blindes Resend. Private Laufzeitwerte werden nicht mit dem Featurebranch in Git konfiguriert. Im Detailmodus ist Source-SHA ein verpflichtender Betriebsbeleg, keine automatische Deploymentverifikation.

Produktionskonfiguration und Aktivierung ausschließlich im bestehenden Backenddienst und dessen Production-Environment. Fremde Railway-Pendingänderungen (Domains, PostgreSQL, PITR und andere Dienste) dürfen weder mit angewandt noch verworfen werden. Ein erfolgreicher Gitdeploy oder Healthcheck ist kein Beleg für aktiven Widgetstart oder Providerannahme. Diese werden gesondert ohne Mailbody-/PII-Logging geprüft; keine Testorder, Statusmutation oder manuelle Dummy-Mail als Jobbeleg.

## Prüfungen und Grenzen

Der additive URLmodus-Nachtrag vom 18.12.2026 auf Main `867d463eda7e833e2c1c1bcac5364b159908e2d3` besteht **250/250 native Widgettests auf Node22 und exakt Node18.20.8**, jeweils null Fehler und null Skips. Darin enthalten: 57 neue URLmodus-/Konfigurations-/Pendingregressionen, voller 41-Order-Fingerprint bei Top40, Callbackfreiheit im Leermodus und streng gebundener späterer Detailmodus. Zusätzlich neun bestehende zentrale Mail-/RPP-Regressionsfälle bestanden, Code-Typecheck `--noEmit --declaration false` EXIT0 und 14 aktuelle Mainquellen bytegleich geschützt. Bestehende Tests, der gemeinsame tatsächliche Orderreader, Outbox/ACK, Auth, Businessquellen, Package und Lock bleiben unverändert. Der initial fehlende lokale PostgreSQL16-Fixtureprerequisite wurde ausschließlich unter `/tmp` aus offiziellen Paketen bereitgestellt; kein dauerhafter Datenbankdienst. Gitdeploy, tatsächlicher aktivierter Start und Providerannahme sind davon getrennte Betriebsbelege.

Auf der aktuellen Mainbasis bestanden **193 Widgettests, null Fehler, null Skips**, einschließlich der bestätigten Status-/NoReply-Konfigurationsregression. Native PostgreSQL16-Fixture belegt tatsächlichen gemeinsamen list/get-Reader, kanonische/externe Referenz, Notify erst nach COMMIT, kein Rollbacknotify, persistenten Retry über neuen Store, Mehrinstanzenschutz und Empty-Mail nach letztem Orderabgang. Projektion/DST/Datenschutz, Fault-Cleanup, Disabled/Retry/Concurrency und 14 aktuelle Main-Sourceguards sind enthalten.

`bash scripts/test-widget-statusmail.sh` startet eine eigene kurzlebige PostgreSQL16-Instanz nur am Unixsocket mit leerer Provider-/DB-Konfiguration und entfernt sie nach kontrolliertem Shutdown. Optional `WIDGET_TEST_PG_BIN`. Die bestehende CI-Fixtureklassifikation erkennt den neuen expliziten Fixtureowner; keine bestehende Fixture wird entfernt oder umklassifiziert. Neue dedizierte Workflowdatei: Code-Typecheck und Harness, ohne Deployschritt/Providersecrets.

Code-Typecheck `tsc --noEmit --declaration false`: EXIT0 bei unverändertem `tsconfig.json`. Historischer normaler Deklarationscheck unter pnpm reproduzierte 51 TS2742 auf unverändertem ursprünglichem Main und Kandidat mit identischer Datei-/Code-/Anzahl. Keine unabhängige tsconfig-/Package-/Lockkorrektur und kein pauschaler Standard-Typecheck-PASS.

Die ursprüngliche final geprüfte Draftversion hatte 192 Widgettests plus neun bestehende RPP/emailService-Regressionen, alle bestanden. Originalfails, Reviewkorrekturen und ursprüngliche CI-/Gitbelege bleiben erhalten. Neue Main-/Provider-/Frontend-/Produktionsbelege werden getrennt ergänzt, nicht rückwirkend als frühere Liveabnahme ausgegeben.

Bestehende Runtimequellen haben nur eng begrenzte Widgetänderungen in `orderRouter.ts` und `index.ts`. Auth, DB, Env, Mail, Status, RPP, Schema, Package, Lock und neue Main-BAC-/Packquellen bleiben geschützt. Keine Testbestellungen, manuellen Ordermails, Kunden-/Status-/Stammdatenänderungen. Hauptshop-Payment, DHL, Bestätigungsmails, getrenntes Commerce-Staging und Academy bleiben unverändert. Aktiver Production-Mail-/Handler-/Zustellnachweis ist getrennt zu führen.

## Quellen

- [Aktueller Main-Orderrouter](https://github.com/research369/369-research-backend/blob/76cb3c6f0ccbfa261f414c05177b8ab99cdaf4b7/server/orderRouter.ts)
- [Bestehender Readonly-DB-Kontext](https://github.com/research369/369-research-backend/blob/76cb3c6f0ccbfa261f414c05177b8ab99cdaf4b7/server/db.ts)
- [Aktuelle Production-Frontendbasis](https://github.com/research369/369-research-frontend/blob/0f9e46e65afc887f2d8751d7368454b689fb4bf4/client/src/App.tsx)
- [Resend-Idempotenzvertrag](https://resend.com/docs/dashboard/emails/idempotency-keys)
