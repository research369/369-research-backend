# RPP-Checkout: isolierter Adapter und notwendige Live-Brücken

Stand 29.11.2026. **Nicht live und nicht im Router registriert.** Der Adapter ist lauffähiger Integrationscode, aber noch kein Kundenvorteil. Es wurden weder produktive Daten noch Systeme geändert. `RPP_CHECKOUT_ENABLED` ist nur bei exakt `true` an; der derzeit nicht verdrahtete Schalter aktiviert auch dann keinen Shoprabatt. Die Integration darf erst erfolgen, wenn die untenstehenden Bedingungen erfüllt sind.

## Tatsächlicher Checkout

- Frontend `client/src/pages/Checkout.tsx` erstellt einen Intent und ruft `orderApi.create` mit Warenkorb, Angaben, Codes und teilweise vorausberechneten Zahlen auf. Browserzahlen, Identitäten und Berechtigungen sind **nicht** die Autorität.
- Backend `server/orderRouter.ts`, `order.create`: Codes/Programme und Campaign-Policy werden geprüft; in Zeilen 511–541 bepreist `repricePublicCheckoutItems` die Positionen aus dem Katalog neu; Zeilen 577–675 berechnen gültige automatische Rabatte, Aktionscode, Versand und `calculateAuthoritativeShopCheckoutPricing`. Zeilen 727–854 betreffen getrennt KWK. Zeilen 880–981 bauen den strukturierten Rabattnachweis. Partnerprovisions-Snapshots werden in Zeilen 1180–1238 angelegt.
- Die eigentliche Transaktion beginnt bei Zeile 1267. Ein ggf. bestehender Checkout-Beleg wird nach Sperre in 1269–1273 zurückgegeben. Kunden- und KWK-Prüfungen folgen, Bestandsprüfung ab 1357, Bestandssperre ab 1523 und atomare Bestandsbuchung ab 1553, Order-Insert ab 1606. Der allgemeine Aktionscode wird in derselben Transaktion verbraucht. Die Positionspreise, Rabatt, Versand und Total werden persistiert und an die Rechnung weitergegeben.
- `client/src/lib/invoiceGenerator.ts` verwendet den gespeicherten Bruttorabatt und verlangt Übereinstimmung von Positionen plus Versand minus Rabatt mit dem gespeicherten Total; bei Bedarf wird die Rechnung aufgeteilt. Kein neues Mehrwertsteuer- oder Rechnungsschema wurde erfunden.

## Adaptervertrag

`server/rppCheckoutAdapter.ts` verwendet die vorhandenen `roundMoney`, `calculateProgramDiscount`, `calculateCommissionAmount` und `calculateAuthoritativeShopCheckoutPricing`. Reihenfolge: autoritativer Warenwert → anwendbarer automatischer Shoprabatt → gültiger allgemeiner Aktionscode → RPP → Versand. Versand ist nie RPP-Rabattbasis. Bestehende Begrenzung auf verbleibenden Warenwert bleibt erhalten. 10 % gelten nur für verifizierte, zugestimmte Attribution mit gesperrter Erstkaufberechtigung. Eigenbestellung: aktiv berechtigtes Partnerkonto mit aktuell verifizierter, passender Session, 15 %; bei Shopaktion >25 %: 7,5 %. Genau 25 % bleibt voll. Der 10-%-Neukundenrabatt wird nicht halbiert; eine RPP-Provision wird bei >25 % halbiert. Hierfür wird zunächst nach existierender Partnerregel die volle Provision in Cent gerundet und anschließend der halbe Betrag erneut in Cent gerundet; diese Festlegung und die konkrete Provisionsbasis müssen vor Live-Nutzung fachlich bestätigt werden.

Die Berechtigung wird ausschließlich über einen injizierten serverseitigen `RppCheckoutProvider` aufgelöst. Für beide Fälle muss der Provider eine aktive Zustimmung und aktiven RPP-Partner bestätigen; für Neukunden zusätzlich eine gültige Attribution, verifizierte Nicht-Selbstwerbung und gesperrte Erstkaufprüfung; für Eigenbestellungen eine aktive, passende eingeloggte Session. Das sind **Provider-Invarianten**, keine Beweiskraft, die bloße TypeScript-Flags von einem Client erzeugen könnten. Der Provider darf niemals Identität, Role, Prozentsätze oder solche Flags aus Browserdaten als Wahrheit übernehmen. Er muss gegen fälschungssichere serverseitige Daten prüfen und die Zuordnung von Zustimmung, Partner, Identität, Proof und Session kontrollieren. Die Testprovider sind nur synthetische Testdoubles.

Bei fehlendem Provider und eingeschaltetem Flag bricht die Adapterfunktion ab; bei ausgeschaltetem Flag oder anderen Shop-/WaWi-/Sonderwegen läuft der bestehende Callback unverändert und der Provider wird nicht gerufen. Für eine tatsächliche RPP-Anwendung sind Partner-/Creator-Vorteile und KWK derzeit ausgeschlossen; ohne RPP bleibt die vorhandene KWK-/Partnerlogik unverändert. Exklusive bzw. nicht kombinierbare Aktionen müssen respektiert werden. Die KWK-Kombination ist vorsorglich gesperrt und fachlich nicht vorweggenommen.

## Exakte Einbaustelle und Voraussetzungen

1. RPP ausschließlich in `order.create` für `storeKey=369research`, `orderSource=shop`, ohne Jarvy/Screenshot/Sonderweg einschleusen. Feature-Flag standardmäßig aus. Keine neuen Browser-Identitäts- oder Preisfelder. Referral-/Consent-Service und RPP-Partner-Session als echten Provider binden; nur ein opaker Proof darf gegebenenfalls aus dem Browser kommen und ist serverseitig erneut zu verifizieren.
2. Die serverautoritativ berechneten Warenwerte/Aktionen/Versand aus den obigen Stellen als `RppServerCheckoutFacts` übergeben, nicht `input.subtotal`, `input.discount`, `input.total` oder Browser-Breakdowns vor deren Überschreibung. Die bisherige Vorab-Berechnung der Beträge, Rabattaufschlüsselung und Provisions-Snapshots steht **vor** der DB-Transaktion. Deshalb reicht ein simpler Funktionsaufruf an Zeile 1267 nicht: diese Teile müssen für RPP in der Transaktion nach Proof-/Identitätslocks neu berechnet und konsistent zur späteren Order-/E-Mail-/Rechnungsantwort übernommen werden. Warenkorb/Kampagne sind transaktionsgebunden zu validieren bzw. gegen einen autoritativen Quote-Fingerprint fail-closed auf Änderungen zu prüfen.
3. Nach `lockCheckoutIntent`/`readCheckoutReceipt` (Zeilen 1269–1273) und vor irgendeinem Stock-/Orderwrite ruft der Transaktions-Host `runRppCheckoutInTransaction` mit demselben `tx` auf. Das Callback führt die **bestehende** Lagerprüfung, Sperren/Stock-Bewegungen, Order/Positionen und Receipt-Persistierung aus. Es muss bei RPP `snapshot.totalDiscount`, `snapshot.total`, den RPP-Rabatt und einen neuen serverseitigen strukturierten RPP-Breakdown-Eintrag konsequent übernehmen, ohne vorhandene Partner-/KWK-Spalten für das neue Programm zu missbrauchen. `persistAndClaim` speichert anschließend den vollständigen unveränderlichen RPP-Snapshot und claimt Proof/Erstkauf im selben `tx`; Fehler müssen die gesamte Transaktion inklusive Lager/Order zurückrollen. Der Callback darf keine externen Mails/HTTP-Aufrufe ausführen und muss eine tatsächlich neu angelegte Order melden; Receipt-Replays werden vorher abgefangen.
4. Erstkundenprüfung muss frühere **beliebige** qualifizierte Shopkäufe erfassen, nicht nur RPP-Claims. Dieselben verifizierten Identitäts-Keys müssen auch zu konkurrierenden Nicht-RPP-Käufen und allen beteiligten Checkoutwegen serialisiert sein; eine ausschließlich RPP-lokale Sperre reicht nicht. Alias-/Kontakt-Matches, Zusammenführung, Storno/Abbruch/Refund und wann eine Bestellung als qualifiziert gilt, müssen zwischen Referral und WaWi ausdrücklich festgelegt werden. Ohne diese gemeinsame Datenbankinvariante kein Live-Schalter. Existierende KWK-Sperren (E-Mail/Telefon) sind kein nachgewiesener RPP-Identitätsnachweis und schützen Nicht-KWK-Bestellungen nicht automatisch.
5. Tabellen/Constraints für eindeutigen Proof-Claim, Erstkauf, Order-Snapshot und Provisionsereignis und deren Storno-/Reversal-Regeln in einer eigenen Migration mit abgesicherten Tests implementieren. Die echte Provisionsanbindung muss den gespeicherten, ggf. halbierten RPP-Betrag heranziehen und nur unter den fachlich gültigen Zahlungs-/Versandbedingungen idempotent freigeben. Nicht die anderen Partnerprogramme oder deren Ledger ändern. Änderungen oder Stornos einer RPP-Order dürfen die Snapshots und Provisionen nicht still beschädigen. Kein PII/Proof in öffentliche Response, Logs, Mails oder Fehlern.
6. Erst danach einen autoritativen RPP-Quote-/Checkout-Vertrag und UI mit richtigem Gesamtbetrag bauen. Vorhandene Intent-/Receipt-Bindung, Preis-/Campaign-Änderung und Rechnungsgleichheit testen. Keine RPP-Ankündigung im Browser, solange der Server nicht Ende-zu-Ende gebunden ist.

## Fachliche offene Punkte

- `shopActionPercentage` und `shopActionPolicyId` kommen bewusst verpflichtend aus der serverseitigen Integration. Nicht klar spezifiziert ist, ob die 25-%-Schwelle nur die tatsächlich angewendete globale Aktion, den Einzel-Aktionscode oder mehrere kombinierte Aktionen einschließlich Fixbeträgen meint. Ohne eindeutig versionierte Policy darf hier nicht pauschal 0, eine Browserquote oder eine geraten aggregierte Quote eingesetzt werden.
- Wie eine qualifizierte Erstbestellung, Aktivierung/Entzug der Zustimmung, bereits bestehende Kundenidentitäten und gleichzeitige nicht-RPP-Käufe genau zu behandeln sind, benötigt eine gemeinsame Spezifikation. Auch RPP-Provisionssatz und die oben genannte Cent-Rundung müssen bestätigt werden.
- RPP plus KWK, Guthaben und exklusive/nicht stapelbare Aktionen ist nicht ausdrücklich geregelt. Der Adapter sperrt KWK/Partner- bzw. Creator-Vorteile bei RPP konservativ; er nimmt keinerlei Änderungen an bestehenden Fällen ohne RPP vor.
- Ohne echte Proof-/Consent-/RPP-Session- und WaWi-Brücke sowie revisionsfeste Finanzereignisse darf die Funktion nicht aktiviert werden. Dies ist kein produktionsreifer Checkout-Patch.

## Tests

Im Backend-Worktree (Node-Abhängigkeiten vorausgesetzt):

```bash
env DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null \
  ./node_modules/.bin/tsx --test server/rppCheckoutAdapter.test.ts \
  server/shopCheckoutPricing.test.ts server/publicCheckoutPricing.test.ts \
  server/kwkCheckoutPricing.test.ts server/partnerProgramService.test.ts \
  server/partnerSelfOrderCheckout.test.ts server/blackFridayCheckoutIntegration.test.ts \
  server/discountBreakdownRules.test.ts

env DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null \
  RPP_FRONTEND_ROOT=/tmp/rpp-checkout-frontend-next-20261129 \
  ./node_modules/.bin/tsx --test server/rppCheckoutInvoice.integration.test.ts

bash scripts/test-priority-integrity.sh
./node_modules/.bin/tsc --noEmit
```

`test-priority-integrity.sh` initialisiert eine eigene temporäre lokale PostgreSQL-Instanz (fest reservierter Port 56439), startet niemals mit bereits belegtem Port und leert nur deren synthetische Tabellen. Die Adapter-Rollback-/Racing-Tests verwenden explizit einen In-Memory-Transaktionsfake; sie ersetzen **nicht** spätere PostgreSQL-Ende-zu-Ende-Tests des noch nicht angebundenen RPP-Providers. Der bestehende Integritätstest prüft den tatsächlichen unveränderten Router mit synthetischen Daten, nicht einen bereits aktivierten RPP-Router.
