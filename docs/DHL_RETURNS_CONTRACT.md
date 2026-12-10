# DHL Retoure: Backendvertrag

Die Retourenfunktion liegt ausschließlich unter `/api/shipping/dhl/returns`. Sie speichert einen bestätigten Haus-Absendersnapshot, einen existierenden Kunden und optional eine interne Bestellung. Die Bestellung muss über das reale Feld `orders.customer_id` zum ausgewählten Kunden gehören. Bestellstatus, Versandtracking, Storno, Zahlung, Rückzahlung, Empfang und Lager werden weder verändert noch gebucht. Produktdaten und bestehende DHL-Versandprozesse bleiben unberührt.

## Autorisierung und Antworten

Alle Routen verwenden die bestehende `requireWawiAdmin`-Prüfung mit `getUserFromRequest`: JWT aus `369_session` oder `Authorization: Bearer …`, anschließend Rolle aus der Benutzerdatenbank. Interne API-Keys und Nicht-Admin-Rollen sind nicht zugelassen. Fehlende Anmeldung liefert 401, fehlende Adminrolle 403.

JSON-Antworten sind `{success:true,...}` oder `{success:false,error:string,code?:string}`. Retourenantworten enthalten keine Base64-Dokumente und keine öffentlichen Label-URLs. HTTP-Antworten verwenden `Cache-Control: private, no-store`. Fehler geben weder Credentials noch ungefilterten DHL-/DB-Text aus.

## Routen

`GET /locations` liest die tatsächlichen DHL-Vertragsempfänger und liefert `{success:true,locations:[{receiverId,senderCountry,name,billingNumber}],sandbox}`. Die Original-OAS liefert ein Array von `Receiver` mit `shipperCountry`, `receiverAddress.name1` und `companyName`. Diese Felder werden zu `senderCountry` und `name` normalisiert. Das Absenderland ist ISO alpha3 in Großbuchstaben. Empfänger ohne verwendbare Abrechnungsnummer werden ausgeschlossen. Die offizielle Nummernstruktur ist zwölf Ziffern plus zwei alphanumerische Zeichen. Es gibt keinen Fallback auf eine reguläre Shipping-Billingnummer oder auf das Empfängeradressland.[1]

`GET /` liefert höchstens 100 Retouren, neueste zuerst, als `{success:true,returns:ReturnRecord[]}`. `GET /:id` liefert `{success:true,return:ReturnRecord}`. Diese Abfragen laden keine Binärdokumente.

`GET /by-request/:requestId` validiert die Entwurfs-UUID und liefert `{success:true,return:ReturnRecord|null}` aus der persistenten Speicherung. Die Route steht vor `/:id`, verwendet denselben Adminschutz und löst keinen DHL-Aufruf aus. Ein fehlender Treffer bestätigt nicht, dass ein unterbrochener Draft-POST später nicht doch committed; es erfolgt kein automatischer neuer POST.

`POST /` benötigt `{requestId:UUID,customerId:number,orderId?:string|null,receiverId:string,sender:Sender,note?:string}`. Die Route speichert ausschließlich einen Entwurf und erstellt noch kein DHL-Label. Eine identische Request-UUID mit identischem normalisiertem Payload liefert dieselbe persistente Retoure. Ein abweichender Payload mit derselben UUID liefert `IDEMPOTENCY_CONFLICT`.

`Sender` umfasst `name1`, optional `name2`, `addressStreet`, `addressHouse`, `postalCode`, `city`, `country` und optional `email`/`phone`. Pflichtfelder müssen vollständig sein. ISO alpha2 und unterstütztes ISO alpha3 werden zu alpha3 normalisiert. DHL-Limits werden geprüft: Name und Straße 50 Zeichen, Hausnummer 10, Ort 40, PLZ 3–10 mit UPU-Muster, E-Mail 70 und Telefon 20. Optionale leere Kontaktfelder werden im persistenten Snapshot behalten, aber nicht an DHL gesendet. E-Mail bleibt immer ausschließlich im internen Snapshot: Diese Funktion fordert keinen automatischen Kundenversand bei DHL an.[1]

`POST /:id/label` benötigt `{requestId:UUID}`. Vor einer Buchung werden die gespeicherte Hausadresse und der tatsächliche live gelesene, abrechenbare Retourenempfänger mit identischem Absenderland geprüft. Ein erfolgreiches Label liefert `{success:true,return:ReturnRecord}`. Ein unklarer Ausgang liefert HTTP 409 mit `{success:false,code:'OUTCOME_UNKNOWN',error,return}`. Scheitert nach dem externen Aufruf die Ergebnisspeicherung, lautet die Antwort HTTP 503 mit `OUTCOME_UNKNOWN`; die vorher bestätigte Reservierung bleibt gesperrt.

`GET /:id/document?type=pdf|qr` liest das Originaldokument geschützt aus PostgreSQL. PDF wird als `application/pdf`, DHL-QR als `image/png` ausgeliefert, mit Download-Disposition und `X-Content-Type-Options: nosniff`. Andere Typen liefern 400, fehlende Dokumente 404. QR-Bilder werden nicht selbst erstellt.

```ts
type ReturnRecord = {
  id: string;
  customerId: number;
  customerName: string;
  orderId: string | null;
  receiverId: string;
  sender: Sender;
  note: string;
  status: 'draft' | 'creating' | 'created' | 'rejected' | 'unknown';
  trackingNumber: string | null;
  retoureId: string | null;
  hasPdf: boolean;
  hasQr: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};
```

## DHL-Anbindung und Länder

Produktion verwendet `https://api-eu.dhl.com/parcel/de/shipping/returns/v1`, Sandbox `https://api-sandbox.dhl.com/parcel/de/shipping/returns/v1`. Retouren verwenden bevorzugt den optionalen `DHL_RETURNS_API_KEY`; fehlt dieser oder ist er leer, bleibt `DHL_API_KEY` der Fallback. Der verwendete Key muss zu einer für die Retouren-API freigeschalteten DHL-App gehören. Reguläres Shipping verwendet weiterhin ausschließlich `DHL_API_KEY`. `DHL_BUSINESS_USERNAME`, `DHL_BUSINESS_PASSWORD` und `DHL_SANDBOX` bleiben für beide unverändert. BasicAuth plus `dhl-api-key` ist in Original-OAS 1.1.0 unterstützt; ein Clientsecret ist nicht erforderlich.[1]

Deutschland bestellt `POST /orders?labelType=BOTH`. Unterstützte EU-Absender bestellen `labelType=SHIPMENT_LABEL` und erhalten nur PDF. Voraussetzung ist immer ein tatsächlich im DHL-Vertrag vorhandener Empfänger für das Absenderland. Schweiz, Norwegen und Großbritannien werden vor jedem POST mit `CUSTOMS_REQUIRED` gesperrt: Der einfache freigegebene Vertrag enthält keine Zolldaten. Andere Länder werden abgelehnt. Es werden keine Gewichte, Warenwerte oder Zolldeklarationen erfunden.[1]

Ein vollständiger Erfolg benötigt einen 2xx-HTTP-Status, `sstatus.status === 201`, `shipmentNo` und ein gültig dekodiertes PDF. Bei Deutschland ist zusätzlich das DHL-PNG aus `qrLabel.b64` erforderlich. Das originale PDF stammt aus `label.b64`. `internationalShipmentNo` wird separat persistent gespeichert. Der deutsche kopierbare `retoureId` entspricht entsprechend DHL-Vorgabe `RET` plus `shipmentNo`.[1] [2]

Die in der OAS dokumentierten RFC-7807-Antworten 400, 401, 403, 422 und 429 sind nur bei passendem strukturiertem `status`/`title` ohne Buchungsbeleg eine sichere Ablehnung. Netzwerkfehler, 5xx, malformed JSON und unvollständige Erfolgsantworten sind unbekannt. Vorhandene Trackingbelege und Originaldokumente werden auch bei unbekanntem Ausgang gespeichert. Es wird kein erfundenes Ersatzlabel erzeugt.

## Dauerhafte Sperre und Crashsicherheit

Migration `drizzle/migrations/0045_dhl_returns.sql` legt ausschließlich `dhl_returns`, `dhl_return_operations` und deren Indizes an. Sender und Kunde werden als Snapshot gespeichert, Dokumente als `BYTEA` in derselben PostgreSQL-Datenbank. Die Draft-UUID und deren SHA-256-Payloadhash bleiben persistent. Labeloperationen speichern eigene UUID, Hash, tatsächlichen DHL-Request, Receiver-Snapshot, Actor und Ergebnis.

`order_id` verwendet `ON DELETE SET NULL`: Eine bestehende Bestelllöschung entfernt nur die optionale interne Zuordnung. `customer_id` ist eine nicht-nullbare historische Integerkennung ohne Fremdschlüssel. Kundenexistenz wird bei der Draftanlage unter einem Key-Share-Lock geprüft; eine spätere Kundenlöschung bleibt möglich. Kundenkennung, Name, Absendersnapshot und Originaldokumente bleiben in der Retoure erhalten. Die API-Typen ändern sich nicht. `CREATE TABLE IF NOT EXISTS` gilt für die frische 0045-Installation; eine bereits angewendete frühere Version mit den alten Fremdschlüsseln wird dadurch nicht umgebaut.

Der Entwurf wird pro Request-UUID über einen PostgreSQL-Transaktions-Advisorylock serialisiert. Labeloperationen verwenden den Zeilenlock des Retourendatensatzes. Die Buchungsreservierung `creating`/`pending` wird vor dem externen DHL-POST committed. Ein partieller Uniqueindex sperrt eine Retoure mit `pending`, `unknown` oder `succeeded` dauerhaft für weitere Buchungen. Die Sperre hat keine TTL.

Der identische Labelrequest liefert sein gespeichertes Ergebnis. Parallelaufrufe mit anderen UUIDs können während eines unklaren Vorgangs keinen weiteren DHL-POST auslösen. Ein bereits vollständig erzeugtes Label wird auch bei neuer UUID nur zurückgegeben. Nur eine eindeutig abgelehnte Buchung erlaubt einen bewussten neuen Request mit neuer UUID; derselbe abgelehnte Request bleibt unverändert replaybar.

Ein Crash nach Reservierung und vor POST ist technisch nicht von einem Crash nach POST zu unterscheiden. Daher wird auch in diesem Fall niemals automatisch erneut bestellt. Ein dauerhaft `creating` angezeigter Datensatz kann den Crashfall darstellen. Admins prüfen einen unklaren Vorgang im DHL-Geschäftskundenportal; diese Version enthält bewusst keine unsichere Reset-, Storno-, Erstattungs- oder automatische Wiederholungsroute.

## Isolierte Schema-Readiness und Tests

`dhlReturnsSchema.ts` initialisiert ausschließlich bei Zugriff auf Retourenspeicherung und in einer eigenen Transaktion mit Advisorylock. Fehlende DB-Berechtigung oder Schemafehler betreffen nur Retouren. `server/index.ts` integriert nur den neuen Router; es nimmt keine zusätzliche globale Startup-/Readiness-Abhängigkeit auf. `/locations` benötigt keinen Retouren-DDL-Zugriff.

Die lokale Integrationstestvariable ist ausschließlich `DHL_RETURNS_TEST_DATABASE_URL`. Tests lehnen externe Hosts und Datenbanken außer `manus_dhl_returns_20261209` ab. Sie nutzen pro Test ein eigenes lokales Schema und entfernen nur dieses Schema. `DATABASE_URL` und Produktionsdaten werden nicht verwendet. DHL ist in sämtlichen Tests gemockt; es werden keine Live-Labels bestellt.

```sh
DHL_RETURNS_TEST_DATABASE_URL='<isolierte lokale Test-PG-URL>' \
  node_modules/.bin/tsx --test server/dhlReturns*.test.ts
```

Echte PG-Tests decken gleichzeitige Draftanlage, Payloadkonflikt, tatsächliche Kundenzuordnung, Label-Zeilenlock, Reservierungscommit vor POST, Replay nach neuer Serviceinstanz, Binärpersistenz, Rollback, globale Labelrequest-UUID und dauerhafte Crash-/Unknown-Sperren ab. HTTP-Tests prüfen Adminschutz, binäre Downloads, Cacheheader und credentialfreie Fehler. Bestehende DHL-Regressionsdateien werden unverändert mit ausgeführt.

## References

[1]: https://developer.dhl.com/sites/default/files/2026-10/pp-parcel-returns_1.yaml "DHL Parcel DE Returns Original OpenAPI 1.1.0"
[2]: https://developer.dhl.com/api-reference/dhl-parcel-de-returns-post-parcel-germany?language_content_entity=en "DHL Parcel DE Returns API: Benutzerhandbuch und FAQ"

## Nacharbeit vom 9. Dezember 2026

`tsx --test server/dhl*.test.ts` besteht mit 85 Tests einschließlich sieben isolierter PG-Fälle. Die neuen Fälle prüfen UUID-Lookup nach Service-Neustart, fehlenden Treffer, Adminschutz und ungültige UUIDs. Der Delete-Test ruft den bestehenden `deleteOrderAtomically` mit bestätigtem Replay auf und führt die beiden bestehenden Kundenlösch-Statements aus. Kundenkennung, Name, Sender und PDF/QR bleiben erhalten; die optionale Bestellkennung wird null. Alle Test-Schemata werden entfernt.

Der abschließende Backend-Typecheck enthält ausschließlich die bekannten Baselinefehler: fehlendes `@aws-sdk/client-s3` in `productQrDocumentStore.ts` sowie den impliziten `any` in `productQrRouter.ts:197`. Diese vorhandenen Dateien bleiben unverändert. Prüflogs: `/home/ubuntu/369-dhl-returns-20261209/backend-fix-tests.log` und `backend-fix-tsc.log`.

## Retouren-Zugangsdiagnose vom 10. Dezember 2026

Die Empfängerabfrage unterscheidet DHL-401, 403, 404, 429, 5xx und andere HTTP-Fehler mit festen Codes und Meldungen. Sie übernimmt ausschließlich den numerischen HTTP-Status, niemals DHL-Antworttext, Headers oder Exceptions. Lokale Antworten bleiben 503; der vorhandene WaWi-Adminschutz mit 401/403 bleibt unverändert. Basic plus API-Key wird weiterhin verwendet und ist in OAS 1.1.0 unterstützt.

`GET /api/agents/v1/diagnostics/dhl-returns` ist ein rein lesender Betriebscheck für den bereits vom Operator freigegebenen Agentenschlüssel `c3de5af0-8240-48d7-8377-67b8b0625cc8`. Er benötigt dessen vorhandenen Scope `orders.read` und eine frische serverseitige Berechtigungsprüfung vor dem DHL-Aufruf. Andere Agenten, JWTs, Cookies und Queryparameter erhalten keinen Zugang. Bestehende Key- und Benutzerrechte werden nicht geändert.

Der Check fragt ausschließlich DHL `GET /locations` ab. Er gibt Umgebung, numerischen DHL-Status, feste Fehlercodes sowie bei Erfolg die Zahl der abrechenbaren Empfänger und Absenderländer zurück. Er liefert keine Credentials, Empfängeradressen, Receiver-IDs oder Abrechnungsnummern. Kein Label-POST, Retouren-DDL, Auftrags-, Zahlungs-, Lager- oder Versandprozess wird ausgelöst. Die Antwort verwendet die bestehenden privaten `no-store`-Header und wird über das bestehende Agentenaudit protokolliert.
