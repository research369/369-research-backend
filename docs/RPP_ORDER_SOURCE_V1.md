# RPP – Erweiterung des vorhandenen WaWi-Lesewegs

`POST /api/rpp-read/order-source` erweitert den vorhandenen RPP-Router um eine gezielte serverseitige Bestellabfrage. Das bestehende `/aggregate`, die KWK-Konstanten und die Partner-/Creator-Buchungswege bleiben erhalten. Keine neue Tabelle, Migration, Rechnungsabfrage oder Finanzbuchung.

Die Quelle verwendet `partnerCreditService.calculateCommissionBase`: Produktwert nach den WaWi-Preisrabatten, ohne Versand; eingesetztes Guthaben bleibt Zahlungsmittel. RPP übernimmt die vom WaWi-Server gelieferten `basisCents` unverändert und wendet darauf seinen eigenen Vergütungszweig an. Eine Portal-Rekonstruktion aus Rechnungen oder heutigen Artikelsteuern findet nicht statt.

## Serververtrag

Bestehender Bearer `RPP_WAWI_READ_SECRET` und **separate** HS256-Signatur mit `RPP_WAWI_ASSERTION_SECRET`. Der feste Store `369research` verwendet die bestehende EUR-Abrechnung; diese Route hat keine zusätzliche Betreiberbestätigung. Der historische Aufnahme-Aggregatvertrag bleibt unverändert. Neue Assertion, höchstens 60 Sekunden gültig:

```json
{"iss":"369-rpp","aud":"369-wawi-rpp-order-source-v1","sub":"rpp-order-sync-v1","store_key":"369research","order_id":"2026-EXAMPLE","iat":1796176800,"exp":1796176860}
```

Body ausschließlich `{"assertion":"…"}`. Kein Browser-Origin und keine Query-Parameter. Assertion und Bearer gehören nicht in URLs, Browser oder Logs. Die Aufnahme-Assertion mit bestätigter E-Mail hat eine andere Audience und darf diesen privilegierten Bestellweg nicht aufrufen. Methode, Scope, Schlüsseltrennung und Rate-Limits werden vom vorhandenen RPP-Router geprüft.

Erfolgsantwort: `v:1,status:ok,source:WAWI_SERVER,currency:EUR,revision:<SHA256>,order:{orderId,storeId,customerId,occurredAt,paidAt,shippedAt,cancelledAt,updatedAt,status,basisCents,basisSource:WAWI_COMMISSION_BASE_V1,shippingCents,creditTenderCents,attribution:{programKey,partnerSourceId,codeIdSnapshot}}`.

Die Revision ist für denselben fachlichen Snapshot stabil. Quelle und Status kommen aus einer `REPEATABLE READ READ ONLY`-Transaktion. Keine Kundennamen, E-Mails, Anschriften, bisherigen Provisionssätze oder Rechnungsdokumente werden übertragen. Quelle ohne passende Store-Bestellung: `v:1,status:not_found`. Widersprüchliche Beträge oder Ausfälle: `503 wawi_unavailable`, ohne Provider- oder SQL-Fehlerdetails.

`attribution` beschreibt den vorhandenen WaWi-Programmbezug. Es ist **keine automatische RPP-Zulassung oder Upline**. Insbesondere werden vorhandene Creator-/Partner-/KWK-Daten dadurch nicht auf RPP umgestellt. Der RPP-Adapter muss die bestehende Zuordnung zu den eigenen unveränderlichen RPP-Partner-IDs verwenden; es werden keine Empfänger anhand eines gerade eingegebenen Codes geraten. Dieser Leseweg löst keine Provision, Freigabe, Guthabeneinlösung oder Auszahlung aus und behauptet weder einen vollständigen Eventfeed noch eine Refundhistorie.

## Verifikation

`PG_BIN=/path/to/pg18/bin RPP_TEST_PORTAL_ROOT=/path/to/rpp/apps/owner-quickstart bash scripts/test-rpp-order-source.sh` startet und entfernt einen eigenen Unix-Socket-Cluster. 23/23 Tests auf PostgreSQL 18.6: vorhandener Aufnahmevertrag, bisherige KWK-/Partnerberechnung, neuer authentifizierter Bestellweg, stabile Revision, widersprüchliche Beträge, READ ONLY sowie tatsächlicher HTTP-Aufruf vom RPP-Leser gegen den WaWi-Testserver. Ausschließlich synthetische Daten, kein Produktionszugriff.
