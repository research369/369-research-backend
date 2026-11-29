# RPP: isolierte WaWi-/Checkout-Zusammenführung

Stand: 29.11.2026. **Nicht produktionsreif und nicht freigeschaltet.** Dies ist kein Deploy-Auftrag. Ausgangspunkt ist `3a8b3da4f526c9bb035875757265b2c67e41ce4b`; die beiden unveränderten Historien `3976b26a53de551999148307c9a66b63832a57e3` (WaWi-Read) und `ce64707810ea2d65512cfd820de1f24b73ce4815` (Checkout, einschließlich `dd0d1a5`) sind in einem Merge enthalten. Diese Dokumentation ergänzt `RPP_READ_API.md` und `rpp-checkout-integration-20261129.md`; deren fachliche und sicherheitstechnische Einschränkungen gelten unverändert.

Während dieser Arbeit rückte Remote-`main` unabhängig auf `658fd9fd5779081b721240d9317768a4dd3f50ed` vor. Dieser Commit ergänzt ausschließlich die Dokumentation zum bereits enthaltenen Read-Commit `3976b26` und berichtet von einem separaten Deployment des Read-Routers; diese Angabe wurde hier nicht gegen Railway geprüft. **Die vorliegende Checkout-/WaWi-Zusammenführung wurde durch diese Arbeit nicht deployt.** Dieser absichtlich von `3a8b3da` abgeleitete Nichtproduktionszweig enthält den neuen Dokumentationscommit nicht; vor einer etwaigen späteren Zusammenführung müssen aktuelle Remote-Historie und Dokumentationskonflikt gesondert geprüft werden.

## Deaktivierung und Kompatibilität

- Die tatsächlich exportierte `orderRouter`-Instanz erhält **keine** `RppOrderIntegration`. `RPP_CHECKOUT_ENABLED` bleibt ungesetzt bzw. ungleich exakt `true`. Ein neuer Checkout mit `rppCheckoutProof` scheitert ohne injizierten Provider auch bei gesetztem Flag mit `RPP_CHECKOUT_UNAVAILABLE`. Ein bereits gespeicherter Receipt mit demselben Key und Fingerprint kann vor der Provider-/Flagprüfung zurückgegeben werden; das ist ein Replay, keine neue Bestellung. Für synthetische Tests wird ein Testprovider ausschließlich beim Routerbau injiziert.
- Normale Checkout-Pfade ohne Proof laufen durch die bestehende Bestelllogik. Preis-, Rabatt-, Partner-, KWK-, Bestands- und Receipt-Regressionen sind geprüft, aber Tests können keine vollständige Gleichheit aller realen historischen Daten und externen Integrationen beweisen. Der neue Proof-Parameter ist bewusst keine erfolgreiche Aktivierung.
- Der temporäre Schutz identifiziert RPP-Bestellungen anhand der serverseitigen `rpp_discount`-Aufschlüsselung und blockiert bestimmte Finanz- und Stornoänderungen. Das Create-/Update-Eingabeschema lässt diesen Wert nicht als Client-Rabattquelle zu. Der Schutz ist **kein vollständiger Finanzlebenszyklus** und gilt nicht für alle anderen Schreibpfade. Unabhängige DB-Schreibrechte können JSON verändern; vorhandene historische Markierungen und die gesamte Edit-/UI-Kompatibilität sind vor jedem späteren Einsatz zu prüfen. Ein unveränderlicher transaktionsgebundener Snapshot und revisionsfähiger Finanzlebenszyklus fehlen.

## Konfiguration und Migrationen

Der Lese-Router ist ohne zwei unterschiedliche 32-Byte-Hex-Secrets `RPP_WAWI_READ_SECRET` und `RPP_WAWI_ASSERTION_SECRET` nicht konfiguriert und verlangt zusätzlich `RPP_WAWI_369RESEARCH_EUR_GROSS_CONFIRMED=true`. Letzteres darf nur nach echter fachlicher und betrieblicher Prüfung der Währungs-/Bruttobedeutung gesetzt werden; die Datenbank hat kein pro Auftrag beweisendes Währungsfeld. HTTPS, geschützter Server-zu-Server-Zugriff, persönliche Mailbestätigung auf RPP-Seite und replikaübergreifendes Gateway-Rate-Limit sind Voraussetzungen. Eine `threshold_reached`-Antwort ist keine Aufnahmeentscheidung: `admission_decision` bleibt `manual_review`.

Diese Zusammenführung fügt **keine neue RPP-Migration** hinzu. Der Lese-Router schreibt nicht; sein bestehendes Schema muss die im Lesevertrag aufgeführten Kunden- und Bestellfelder bereitstellen. Der Checkout baut auf den bestehenden Order-/Bestands-/Receipt-/Task-Tabellen auf. Insbesondere ist das Basis-Setup `drizzle/migrations/priority_0032_order_integrity.sql` relevant; die Anwendung führt beim Start `ensurePriorityOrderIntegritySchema` und weitere bereits vorhandene additive Schema-Initialisierungen aus. Ein hypothetischer künftiger Start gegen eine Datenbank wäre daher nicht als vollständig schreibfrei anzusehen. Hier wurde nur in Wegwerf-Datenbanken initialisiert; **keine** bestehende Datenbank wurde migriert.

`rpp_test_claims` ist ausschließlich eine dynamische Testtabelle. Für echte RPP-Nutzung fehlen entworfene, überprüfte und rückrollbare Migrationen/Constraints für unveränderlichen Bestellsnapshot, einmalige transaktionsgebundene Proof-/Erstkauf-Claims und Provisions-/Reversal-Ereignisse. Diese Migrationen sind hier weder implementiert noch ausgeführt. Niemals `db:push`, Test-DDL oder Test-Fixtures gegen produktive Datenbanken ausführen.

## Ausgeführte synthetische Tests

In bereinigter Prozessumgebung, Node 22.23.4 und TypeScript 5.9.3; beide Datenbanksuiten liefen jeweils mit PostgreSQL 16.15 und PostgreSQL 18 im eigenen Cluster:

1. `tsc --noEmit`: bestanden.
2. `scripts/test-priority-integrity.sh`: jeweils **54 bestanden, 0 fehlgeschlagen**. Echter `order.create`-Router mit neuer lokaler PostgreSQL-Instanz, generiertem Schema und synthetischem Provider. Geprüft werden insbesondere Default-off/ungebundener Router, unveränderte Legacy-Fälle, atomarer Claim-/Order-/Bestands-/Receipt-Rollback, Replay und konkurrierende Claims, Ausschlüsse und begrenzter Finanzschutz. Der kombinierte Test liest nach Rollback bzw. Commit denselben lokalen Datenbestand mit dem WaWi-Aggregat; bezahlter/versandter Status wird nur für diesen Test künstlich per SQL gesetzt, nicht durch ein echtes Zahlungs- oder Versandereignis. Der externe `fetch` ist gesperrt und externe API-Keys fehlen. Erwartete Resend-Fehler bedeuten keinen Versand.
3. `scripts/test-rpp-read.sh`: jeweils **9 bestanden, 0 fehlgeschlagen**. Eigener PostgreSQL-Cluster ausschließlich an privatem Unix-Socket; echte Router-/HTTP-/SQL-Tests zu Cent-Summe und Schwelle, Store-/Statusfilter, Identitätsmehrdeutigkeiten, Auth, Ablauf, Limit und `READ ONLY`. Ohne explizites Test-Setup wird diese neue Suite im allgemeinen Test-Glob übersprungen; fehlerhaftes explizites Setup wird abgelehnt. Das spezielle Skript muss für die tatsächlichen neun DB-Tests aufgerufen werden.
4. Weitere synthetische Adapter-, Preis-, Checkout-, Discount-, Partner- und Rechnungsregressionen: **96 bestanden, 0 fehlgeschlagen, 0 übersprungen**. Der Rechnungsvergleich verwendete den separaten sauberen Frontend-Stand `5b891652bbf1de3d286ddd398e2faccd78eade5d`; diese Frontend-Datei ist nicht Bestandteil dieses Backend-Branches. Ohne `RPP_FRONTEND_ROOT` wird dieser einzelne Vergleich übersprungen. Die gesamte Repository-Testmenge wurde nicht ausgeführt.

Beispiel in einem frischen isolierten Worktree mit lokal installierten Node-Abhängigkeiten und PostgreSQL 16 (`pg_config --bindir` muss auf die passenden Binaries zeigen):

```bash
# Niemals gegen reale Daten oder mit produktiven Secrets ausführen.
env -i HOME="$HOME" PATH="$PATH" DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null ./node_modules/.bin/tsc --noEmit
env -i HOME="$HOME" PATH="$PATH" DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null bash scripts/test-priority-integrity.sh
env -i HOME="$HOME" PATH="$PATH" DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null bash scripts/test-rpp-read.sh
env -i HOME="$HOME" PATH="$PATH" DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null RPP_FRONTEND_ROOT=/path/to/isolated/frontend ./node_modules/.bin/tsx --test server/rppCheckoutAdapter.test.ts server/rppCheckoutInvoice.integration.test.ts server/shopCheckoutPricing.test.ts server/publicCheckoutPricing.test.ts server/kwkCheckoutPricing.test.ts server/partnerProgramService.test.ts server/partnerSelfOrderCheckout.test.ts server/blackFridayCheckoutIntegration.test.ts server/discountBreakdownRules.test.ts server/orderDiscountMessagePresentation.test.ts
```

Der Priority-Harness erstellt einen neuen Cluster mit privatem Unix-Socket und **ohne TCP-Listener**; die Testdatei akzeptiert nur das vom Harness vorgegebene Socket-Pfadformat und keine frei vorgegebene DB-URL. Der Read-Harness erzeugt einen separaten privaten Unix-Socket. Beide entfernen ihre Testdaten beim Verlassen. Nicht die Testdateien direkt gegen einen vorhandenen Server starten. Zum Reproduzieren der Frontend-Rechnungsprüfung ist ein separat lokal bereitgestellter Frontend-Checkout des genannten Stands erforderlich.

## Verbleibende Freigabeblocker

1. Sichere serverseitige Proof-/Consent-/Partner-Session-Bindung einschließlich Widerruf, Ablauf, Scope, Nicht-Selbstempfehlung und Identitätsprüfung; keine Clientbehauptung und kein Testprovider als Vertrauensquelle.
2. Erstkauf-Serialisierung über **alle** qualifizierenden Bestellwege und Identitäts-Aliasse, einschließlich Rennen gegen normale Nicht-RPP-Bestellungen und relevanter Historie. Der Test beweist dieses Rennen nicht.
3. Autoritativer, unter denselben Transaktionslocks validierter Warenkorb-/Preis-/Versand-/Aktions-Quote einschließlich versionierter Policy für die 25-%-Schwelle; UI- und Intent-Vertrag müssen übereinstimmen. Der Test-Quote-Guard ist keine Produktionsimplementierung.
4. Persistenz, Zahlungs-/Versandereignisse, Provisionen, Storno, Teilrefunds, Reversals und jede alternative Finanzschreibroute transaktional/idempotent entwerfen und prüfen; Schutz nicht bloß aus manipulierbarem JSON ableiten.
5. WaWi-Datenhistorie, EUR-/Bruttobedeutung, Dubletten, Erstattungen, Berechnungsbasis und manuellen Owner-Prozess fachlich entscheiden; RPP-Account-Mailbestätigung, Secrets, TLS, Gateway-Limits und Zugriffskontrollen sicher einrichten.
6. Unabhängiges Security-/Code-Review und erneute vollständig synthetische Integration inklusive Fehlerszenarien; erst nach ausdrücklicher gesonderter Freigabe Deployment oder Flag-/Provideränderungen erwägen.
