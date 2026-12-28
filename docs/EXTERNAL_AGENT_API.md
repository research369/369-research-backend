# 369 Research – External Agent API v1

Separater JSON-Zugang für externe Agenten, ohne Browser-Anmeldung beim Datenzugriff. Die vorhandene WaWi, ihr JWT-Login und ihre tRPC-Rechte bleiben unverändert. Dieser Adapter ruft ausschließlich explizit freigegebene bestehende Geschäftsprozeduren auf; er ist kein allgemeiner tRPC-, SQL-, Zahlungs- oder URL-Proxy.

## Endpunkte und Authentifizierung

Basis: `${RESEARCH369_API_BASE}/api/agents/v1` (die Umgebungsvariable enthält nur den HTTPS-Origin, ohne abschließenden Slash).

| Methode / Pfad | Authentifizierung | Zweck |
|---|---|---|
| `GET /capabilities` | Agenten-API-Key | Eigene Schlüssel-ID/Name, Scopes und erlaubte Operationen samt tatsächlichen Eingabeschemas |
| `GET /openapi.json` | Agenten-API-Key | Native OpenAPI-3.0.3-JSON-Discovery, auf diesen Key gefiltert |
| `POST /call` | Agenten-API-Key | Explizit freigegebene kanonische Geschäftsoperation |
| `GET /operations/:requestId` | Agenten-API-Key | Ausschließlich eigener, schlüsselgebundener Schreibbeleg |
| `POST /keys` | Bestehende menschliche JWT-Anmeldung | Neuen Agentenschlüssel einmalig ausgeben |
| `GET /keys` | Bestehende menschliche JWT-Anmeldung | Metadaten ohne Token/Hash/Passwort auflisten |
| `DELETE /keys/:id` | Bestehende menschliche JWT-Anmeldung | Schlüssel dauerhaft widerrufen |
| `PATCH /keys/:id` | Bestehende menschliche JWT-Anmeldung | Scopes vollständig ersetzen; kein Tokenwechsel |

**Datenzugriff akzeptiert ausschließlich `Authorization: Bearer <Agenten-API-Key>`.** JWTs, Cookies, URL-Queryparameter sowie im Body übergebene Schlüssel sind keine Daten-Authentifizierung. Anfragen mit Cookies oder Queryparametern werden an Datenendpunkten abgewiesen. API-Keys sind am Format `369a_<id>.<secret>` erkennbar; dieses Format ist kein Ersatz für die serverseitige Hashprüfung, Aktivitäts-/Ablaufprüfung und Zuordnung zum dedizierten Agentenkonto.

Schlüsselverwaltung ist getrennt: `getUserFromRequest` liest die bestehende menschliche JWT-Anmeldung (Bearer oder vorhandenes Sessioncookie); `assertExternalAgentManager` prüft das tatsächliche Konto erneut. Zulässig sind menschliche Admins oder exakt Konto ID `2`, Benutzername/Rolle `product_manager`, mit aktivem bestehenden kontogebundenen Grant `operations_read`. Diese ausdrückliche Verwaltungsberechtigung gilt nur hier, nicht für andere globale Rechte. Agentenkonten dürfen auch mit einem anderweitig beschafften JWT keine Schlüssel verwalten. Der Adapter akzeptiert keine übergebenen Rollen, Konten oder Manager-Identitäten.

## Schlüssel-Lifecycle

1. Menschlicher Berechtigter legt mit `POST /keys` einen benannten Schlüssel mit ausdrücklich ausgewählten Scopes an. `expiresAt` ist optional, muss andernfalls als zukünftiger ISO-8601-Zeitpunkt mit Zeitzone angegeben werden; `null` bedeutet kein festes Ablaufdatum.
2. Die Antwort enthält `data.token` **ein einziges Mal**. Der Core speichert nur den SHA-256-Hash und erzeugt ein getrenntes Agentenkonto mit nicht offengelegtem Zufallspasswort für bestehende kanonische Router. Der Agent erhält weder menschliches Passwort noch Login-JWT.
3. Token unmittelbar in Secret-Store/Umgebungsvariable übernehmen. Nicht in Repository, Logs, URLs, Tickets, Chat oder gemeinsam genutzte Dokumente schreiben. Keine Shell-Traces (`set -x`) beim Provisionieren.
4. `GET /keys` liefert nur Metadaten. `PATCH /keys/:id` ersetzt die Scope-Liste vollständig; unbekannte oder doppelte Scopes werden abgewiesen. Abgelaufene/widerrufene Schlüssel können nicht reaktiviert werden.
5. Rotation: neuen Schlüssel anlegen, Secret beim Agenten austauschen, alten mit `DELETE /keys/:id` widerrufen. Belege sind schlüsselgebunden und wandern nicht zum neuen Schlüssel. Offene Vorgänge vorher klären.

Alle Adapterantworten tragen `Cache-Control: no-store, private` und `Pragma: no-cache`, insbesondere die einmalige Tokenantwort.

## Scopes und Geschäftsgrenzen

Erlaubte Scopes: `catalog.read`, `catalog.write`, `catalog.publish`, `inventory.read`, `inventory.write`, `customers.read`, `customers.write`, `orders.read`, `orders.write`, `campaigns.read`, `campaigns.write`, `communications.read`, `communications.write`, `communications.send`.

Ein `.write`-Scope enthält **nicht automatisch** `.read`, `.publish` oder `.send`. Alle an einer Operation aufgeführten Scopes sind erforderlich. Das ist in `operations[].scopes` und OpenAPI `x-required-scopes` maschinenlesbar. Kein Wildcard-Scope wird akzeptiert.

Nach Registry- und Eingabevorbereitung werden Benutzerbindung, Aktivität und benötigte Scopes erneut aus der Datenbank geprüft. Für Mutationen geschieht das innerhalb derselben gesperrten Claim-Transaktion vor Belegerstellung oder Replay; für Queries unmittelbar vor dem Fachaufruf. Nur die dabei frisch geladene Identität wird an den Fachservice übergeben. Ein vor dieser finalen Autorisierungsgrenze gespeicherter Rechteentzug verhindert die Ausführung. Bereits autorisierte laufende Fachaufrufe werden nicht nachträglich abgebrochen.

Die aktuelle explizite Registry enthält 112 Prozeduren. Ihre Namen und tatsächlichen tRPC-Typen werden gegen `appRouter._def.procedures` geprüft; fehlende Prozeduren oder Typabweichungen sperren die Registry. Neue Prozeduren werden nicht durch Prefix-Aufzählung automatisch veröffentlicht. Discovery liefert das tatsächliche Zod-Eingabeschema über `zod-to-json-schema`; eigene Zod-Refinements, Transforms und geschäftliche Prüfungen sind weiterhin maßgeblich und nicht vollständig im JSON-Schema darstellbar.

| Bereich | Beispiele und Grenzen |
|---|---|
| Katalog | `article.list/get`, `productAdmin.preview/listProducts/getDraft/getFamily/getVariantReleaseSnapshot`, Basisdaten, Pricing, SEO, Merchant, Übersetzungen, Bilder, Validierung, Draft/Familienanlage |
| Publikation | `productAdmin.publishFamily/publishSingleBlend/toggleShopVisible`; `finalizeDraft/releaseVariant` brauchen zusätzlich `catalog.write` und `inventory.write`, da Preis, Bestand und Publikation atomar geändert werden |
| Inventar | `article.adjustStock`, `article.history/dashboardStats/salesStats/checkAvailability`; Lagerkorrektur bleibt atomar im bestehenden Stock-Service. `expectedStock` bei Korrekturen mitsenden |
| Kunden | `customer.list/get/search/create/update/summary/getTags` und explizite Dossier-/Tag-/Falloperationen; bestehende Adressvalidierung und Synchronisierung berechtigter unversandter Aufträge bleiben aktiv |
| Bestellungen | `order.list/get/stats/addNote/update`; manuelle Zahlungskorrektur nur über `order.manualPaidReopenPreview`/`order.reopenManualPaid` und die enge Offen-nach-bezahlt-Operation `order.markPaidManuallyPreview`/`order.markPaidManually`. Neue Bestellungen ausschließlich über `screenshotOrder.catalog/customers/quote/execute/status/result`, ohne generisches `order.create` mit frontendbestimmten Preisen |
| Kampagnen | Explizite QR-Kampagnen, Promo-Codes sowie bestimmte `shopSettings`-Dauerrabatt-/Preset-/2für3-Operationen; kein allgemeines `shopSettings.set/getAll` |
| Produkt-QR | `productQr.importTokens` importiert bereits gedruckte `/i/<token>`-URLs atomar pro Aufruf; auf den Operator-Schlüssel vom 04.12.2026 begrenzt, mit `catalog.write`. Marketing-QR-Kampagnen bleiben getrennt |
| Kommunikation | Vorlagen lesen/rendern/ändern, CRM-Verläufe und Vorschauen, Kontaktphone-Overrides, Nachrichten archivieren; `crmCommunication.sendEmail` ausschließlich mit bewusst gewähltem `communications.send` |

`article.update` verlangt konservativ `catalog.write`, `catalog.publish`, `inventory.write`, weil sein vorhandener breiter Variantenvertrag Sichtbarkeit und Inventarzuordnung enthalten kann. `article.create` und produktive Familienanlage verlangen `inventory.write` für den Anfangsbestand. `bundle.update` verlangt zusätzlich `catalog.publish` wegen `isActive`.

`promoCode.create/update` akzeptieren optional das bestehende Datenbankfeld `validUntilExact` als `0` oder `1`. Ohne ausdrückliche Auswahl bleibt bei Erstellung `0` und bei Updates der bisherige Wert bestehen. `1` prüft `validUntil` als exakten inklusiven Zeitpunkt statt serverlokalem Tagesende; für den letzten Berliner Dezember-Millisekundenzeitpunkt ist `2026-12-31T22:59:59.999Z` zu verwenden. Die bestehende öffentliche Codeprüfung nutzt dieselbe Funktion; der neue Vertrag ändert ältere Codes nicht.

Nicht freigegeben: Banküberweisungen, Payment-Matching/-Zuordnung, Benutzer-/Rollen-/Permissionverwaltung, SQL/Migrationen, Kundenlöschung, Bestelllöschung/Stornierung, allgemeine Statusmutation (`order.updateStatus`) einschließlich beliebiger Wechsel nach `bezahlt`/`storniert`, Produkt-Rollback mit möglichen Preis-/Publikationsnebenwirkungen, beliebiger externer Fetch und KI-Screenshot-Extraktion. Hierfür werden keine versteckten Umgehungsaufrufe angeboten. Kanonisches `order.update` darf bestehende Auftragsbedingungen gemäß dem vorhandenen atomaren Service bearbeiten; es markiert keine zusätzliche Zahlung oder Erstattung und ersetzt keine ausgestellte Originalrechnung.

`order.markPaidManuallyPreview` (Query, `orders.read`) prüft schreibgeschützt, ob eine Bestellung aktuell `offen` ist. `order.markPaidManually` (Mutation, `orders.write`) akzeptiert `{ "orderId", "reason", "requestId" }` und setzt ausschließlich den Übergang `offen` → `bezahlt`. Jeder andere aktuelle Status wird serverseitig abgewiesen. Die Mutation läuft über `transitionOrderStatusInTransaction`, behält Bestellsperren, `paidAt` und die Finanzaufgaben `financial_status_bezahlt` / `bookPaidPartnerCommission` / `releaseCredit`, verlangt eine stabile UUID `requestId` sowie eine Begründung und schreibt den bestehenden Agenten-Mutationsaudit. Die äußere Agenten-Anfrage benötigt zusätzlich die übliche UUID `requestId`. Wise-/Bunq-Zuordnung, Storno, Löschung und allgemeines `order.updateStatus` bleiben geschlossen.

## Aufruf und Belege

```json
{"procedure":"article.get","input":{"id":123}}
```

Erfolg: `{"ok":true,"data":...}` als normales JSON, ohne SuperJSON-/tRPC-Envelope. Datumswerte werden als ISO-Strings übertragen. Fehler: `{"ok":false,"error":{"code":"FORBIDDEN","message":"..."}}`. Öffentliche Meldungen sind feste, kurze Texte; keine Stacktraces, SQL, Token, ungefilterten Zod-Daten oder internen Fehlerursachen. Die bestehenden Geschäftsservices können strukturierte fachliche Resultate liefern; `ok:true` bestätigt die Ausführung des Aufrufs und ersetzt keine Prüfung ihres fachlichen Ergebnisses.

**Jede tatsächliche tRPC-Mutation benötigt eine äußere UUID `requestId`**, auch `screenshotOrder.customers` (fachlich Suche, technisch Mutation), `quote` und `prepareMessage`. Abfragen mit tatsächlichem Typ `query` benötigen keinen Beleg und erzeugen keinen, auch wenn eine `requestId` übergeben wird. Vor der Claim-Erstellung erfolgen Scope- und bestehende Zod-Eingabeprüfung.

Der Core claimt Schreibbelege vor dem kanonischen Handler. Gleicher Key + gleiche UUID + gleiche Prozedur/Eingaben liefert nach Erfolg das gespeicherte JSON-Ergebnis ohne erneute Ausführung. Gleiche UUID mit anderen Eingaben erzeugt `409 CONFLICT`. Veränderte Eingaben brauchen eine neue UUID, aber **niemals** als automatische Umgehung eines unbekannten Ausgangs.

`GET /operations/:requestId` liefert `{ok:true,data:{requestId,state,result?}}`. Zustände: `processing`, `succeeded`, `unknown`; `result` nur bei `succeeded`. Ein fremder oder nicht existierender Beleg ist `404`. `processing` oder `unknown` bei einem Wiederholungsaufruf ist `409` mit `operation:{requestId,state}`. Beides wird niemals automatisch erneut ausgeführt.

Der allgemeine Beleg und die Geschäftsänderung sind unterschiedliche Transaktionen: ein Verbindungsabbruch, Handlerfehler nach einer Nebenwirkung oder fehlgeschlagenes Beleg-Commit kann einen unklaren Ausgang hinterlassen. Bei `unknown`, Timeout oder `processing` zuerst Beleg und kanonischen Geschäftszustand prüfen; keine neue UUID erzeugen und blind wiederholen. Der äußere Beleg ersetzt nicht die bereits bestehenden inneren `requestKey`-, `draftId`-, Quote-, Fingerprint- oder Idempotenzverträge. Deren Werte ebenfalls stabil halten.

## curl-Beispiele

Die folgenden Werte sind Platzhalter, keine Schlüssel. `jq` wird nur zum Verarbeiten lokaler JSON-Responses verwendet.

```bash
export RESEARCH369_API_BASE='https://<backend-origin>'
# HUMAN_JWT und RESEARCH369_AGENT_KEY nur aus Secret-Store setzen.
```

Einmalig einen auf Lesen und normale Geschäftsänderungen konfigurierten Schlüssel erzeugen:

```bash
curl --fail-with-body --silent --show-error \
  -X POST "$RESEARCH369_API_BASE/api/agents/v1/keys" \
  -H "Authorization: Bearer $HUMAN_JWT" \
  -H 'Content-Type: application/json' \
  --data '{"name":"Externer Business-Agent","scopes":["catalog.read","catalog.write","catalog.publish","inventory.read","inventory.write","customers.read","customers.write","orders.read","orders.write","campaigns.read","campaigns.write","communications.read","communications.write"]}'
# data.token direkt sicher übernehmen; nicht in Logs oder ein Repo kopieren.
# communications.send nur ergänzen, wenn tatsächlicher Versand ausdrücklich gewünscht ist.
```

Berechtigungen und Eingaben selbst entdecken:

```bash
curl --fail-with-body --silent --show-error \
  "$RESEARCH369_API_BASE/api/agents/v1/capabilities" \
  -H "Authorization: Bearer $RESEARCH369_AGENT_KEY" \
  | jq '.data.operations[] | {procedure,type,scopes,inputSchema}'

curl --fail-with-body --silent --show-error \
  "$RESEARCH369_API_BASE/api/agents/v1/openapi.json" \
  -H "Authorization: Bearer $RESEARCH369_AGENT_KEY" > external-agent-openapi.json
```

Katalog lesen und Bestand kontrolliert ändern (IDs/Bestände vor Einsatz prüfen):

```bash
curl --fail-with-body --silent --show-error \
  -X POST "$RESEARCH369_API_BASE/api/agents/v1/call" \
  -H "Authorization: Bearer $RESEARCH369_AGENT_KEY" -H 'Content-Type: application/json' \
  --data '{"procedure":"article.list","input":{"onlyActive":true}}'

REQUEST_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
curl --fail-with-body --silent --show-error \
  -X POST "$RESEARCH369_API_BASE/api/agents/v1/call" \
  -H "Authorization: Bearer $RESEARCH369_AGENT_KEY" -H 'Content-Type: application/json' \
  --data "{\"procedure\":\"article.adjustStock\",\"requestId\":\"$REQUEST_ID\",\"input\":{\"id\":123,\"change\":1,\"type\":\"wareneingang\",\"expectedStock\":9,\"reason\":\"Freigegebener Wareneingang\"}}"

curl --fail-with-body --silent --show-error \
  "$RESEARCH369_API_BASE/api/agents/v1/operations/$REQUEST_ID" \
  -H "Authorization: Bearer $RESEARCH369_AGENT_KEY"
```

Neue Bestellung: erst `screenshotOrder.catalog` nach exakter SKU und `form` (`vial`, `plug_play`, `nasal`, `other`) abfragen, Kunden suchen/prüfen, vollständige Quote erstellen. Beispielinhalt für eine **vorher geprüfte** lokale Datei `quote-call.json`:

```json
{
  "procedure": "screenshotOrder.quote",
  "requestId": "<UUID-fuer-diesen-Quote-Aufruf>",
  "input": {
    "draftId": "<stabile-Auftrags-UUID>",
    "customer": {
      "firstName": "<Vorname>", "lastName": "<Nachname>", "email": "<E-Mail>",
      "phone": "<Telefon>", "street": "<Strasse>", "houseNumber": "<Hausnummer>",
      "zip": "<PLZ>", "city": "<Stadt>", "country": "DE", "deliveryType": "home"
    },
    "items": [{"sku": "<exakte-Katalog-SKU>", "quantity": 1, "form": "vial"}],
    "discount": {"mode": "none"},
    "customerConfirmed": true
  }
}
```

```bash
curl --fail-with-body --silent --show-error \
  -X POST "$RESEARCH369_API_BASE/api/agents/v1/call" \
  -H "Authorization: Bearer $RESEARCH369_AGENT_KEY" -H 'Content-Type: application/json' \
  --data-binary @quote-call.json
```

Die Quote vollständig prüfen; `existingCustomerId` benötigt `existingCustomerReviewed:true`. Packstation/Postfiliale benötigen den vorhandenen DHL-Adressvertrag einschließlich Postnummer; Warnungen nur nach tatsächlicher Prüfung bestätigen. Danach `screenshotOrder.execute` mit eigener äußerer UUID und `input:{quoteToken:<geprüfter Token>,confirmed:true}`. Preise, Form-/Komponentenbestand, Rabatte, Versand und Adresswarnungen werden durch denselben bestehenden Quote-/Execute-Service geprüft. `confirmed:true` ist eine echte Geschäftsbestätigung, kein Validierungs-Bypass. Bei Problemen `screenshotOrder.status/result` mit derselben `draftId` lesen.

Scopes ersetzen und widerrufen:

```bash
curl --fail-with-body --silent --show-error \
  -X PATCH "$RESEARCH369_API_BASE/api/agents/v1/keys/$AGENT_ID" \
  -H "Authorization: Bearer $HUMAN_JWT" -H 'Content-Type: application/json' \
  --data '{"scopes":["catalog.read","inventory.read"]}'

curl --fail-with-body --silent --show-error \
  -X DELETE "$RESEARCH369_API_BASE/api/agents/v1/keys/$AGENT_ID" \
  -H "Authorization: Bearer $HUMAN_JWT"
```

## Integration, Grenzen und Prüfungen

Parent-Integration: Der begrenzte Parser für `/api/agents/v1` steht **vor** dem allgemeinen 50-MiB-JSON-Parser; der Fachrouter (`externalAgentRouter`, auch Default-Export) wird **nach** der vorhandenen Readiness-Schranke gemountet. Bestehende Readiness-/CORS-Regeln werden nicht umgangen. Der Router parst selbst maximal 2 MiB unkomprimiertes `application/json` mit `inflate:false`, lehnt gefährliche JSON-Prototypschlüssel ab und begrenzt Anfragen auf 120 pro Minute und IP. Core-JSON-Hashing und gespeicherte Mutationsergebnisse sind zusätzlich auf 1 MiB begrenzt; große Discovery-/Leseantworten sind davon nicht betroffen. Kein globaler Schema-Init: additive Agententabellen werden erst bei einer echten Core-Anforderung lazy geprüft/angelegt. Proxy-IP-/CORS-Konfiguration bleibt Aufgabe der vorhandenen Serverkonfiguration.

`bash scripts/test-external-agents.sh` führt mit `env -i`, leerer Produktionskonfiguration, ausschließlich lokaler Wegwerf-PostgreSQL-Datenbank und DB-freien lokalen HTTP-Tests die Agentenregressionen aus. Geprüft werden API-Key/JWT-/Cookie-/Query-Trennung, Managerauth, Scope-/Prototypschutz, Rechteentzug während Vorbereitung, frische Dispatch-Identität, reale Registry-Metadaten/Zod-Schemas, UUIDs, Success-/Unknown-/Processing-Replays, eigene Belege, sichere Fehler, JSON-/Kompressionsgrenzen und Rate-Limit. Repository-/Git-Zugang ist eine separate Berechtigung und nicht Teil dieses API-Keys. Der tatsächlich geprüfte Live-Stand steht im separaten Releaseprotokoll beziehungsweise `setup-status.json` des privaten Übergabepakets.
