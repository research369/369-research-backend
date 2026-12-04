# Externe Agenten – Shop und WaWi

Freigabe von Pakko am 04.12.2026: Daten-API mit Lesen und Schreiben sowie separater Code-/Deploymentzugang. Externes Hosting und Versionierung bleiben bei GitHub → Railway/Netlify. Bestehende Shop-, Checkout-, Lager-, Versand- und Zahlungsabläufe werden nicht ersetzt.

## Datenzugang

Additiver REST-Adapter unter `/api/agents/v1`. Jeder Schlüssel gehört zu einem eigenen gespeicherten technischen Benutzer und erhält explizite Funktionsgruppen. Die API ruft die bestehenden tRPC-Prozeduren auf, statt Preis-, Lager- oder Bestelllogik nachzubauen. Schlüssel werden nur einmal ausgegeben, ausschließlich als Hash gespeichert und bei jeder Anfrage auf Widerruf, Ablauf, Benutzerbindung und Funktionsrecht geprüft. Normale Browser-/tRPC-Anmeldung akzeptiert diese Schlüssel nicht.

Schreibaufrufe benötigen eine UUID als requestId. Ein dauerhafter Beleg bindet Agent, Prozedur und Eingabe. Erfolgreiche Wiederholungen liefern das gespeicherte Ergebnis; laufende oder ungeklärte Ausführungen werden nicht erneut ausgelöst. Das ist ein Schutz vor doppelter Ausführung, keine Behauptung einer zusätzlichen gemeinsamen Transaktion über alle bestehenden Fachfunktionen. Für Bestellungen gelten zusätzlich die bestehenden Vorschau-, Idempotenz- und Lagerprüfungen.

Die Verwaltung bleibt getrennt von Agentenaufrufen. Administratoren sowie der von Pakko für diesen Auftrag freigegebene bestehende Operations-Zugang können Schlüssel erstellen, auflisten, Rechte ändern und widerrufen. Agentenschlüssel selbst können weder weitere Schlüssel noch Benutzerrechte anlegen. Bestehende Rollenprüfungen außerhalb dieses Adapters bleiben unverändert.

## Codezugang und Veröffentlichung

Je ein separater SSH-Schreibschlüssel für `research369/369-research-backend` und `research369/369-research-frontend`. Keine Weitergabe des persönlichen GitHub-, Railway- oder Netlify-Mastertokens. Der Agent kann klonen, bauen, Änderungen committen und pushen. Pushes auf `main` lösen den vorhandenen externen Releaseweg aus. Die unveränderten, ungeschützten Hauptbranches bedeuten, dass der Schlüsselinhaber unmittelbar veröffentlichen kann.

Schlüssel und Kundendaten werden nie im Repository abgelegt. Das private Übergabepaket enthält getrennt die benötigten Zugangsdaten; die versionierte Anleitung enthält nur Endpunkte, Pfade und Beispiele mit Umgebungsvariablen.

## Struktur

- `server/externalAgentSchema.ts`: additive, lokal begrenzte Persistenzinitialisierung, ohne neue globale Readiness-Abhängigkeit.
- `server/externalAgentService.ts`: Schlüsselverwaltung, tatsächlicher technischer Benutzer, Hashprüfung, dauerhafte Auftragsbelege.
- `server/externalAgentRegistry.ts`: explizite Zuordnung vorhandener Prozeduren zu Rechtegruppen.
- `server/externalAgentRouter.ts`: JSON-/HTTP-Vertrag, Authentifizierung, Rechteprüfung und Aufruf vorhandener Dienste.
- `server/index.ts`: begrenzter JSON-Parser vor dem bestehenden großen Parser; Fachrouter nach vorhandener Readiness-Schranke.
- `docs/EXTERNAL_AGENT_API.md`: vollständiger API-Vertrag mit ausführbaren Beispielen.
- `docs/EXTERNAL_AGENT_CODE_ACCESS.md`: Repository-, Build-, Release- und Widerrufsverfahren.

## Ergebniskriterien

- [x] Externe Agenten können die dokumentierten Shop-/WaWi-Daten lesen und über bestehende Fachfunktionen schreiben.
- [x] Jeder Schlüssel ist getrennt verwaltet, widerrufbar und auf die eingestellten Funktionen begrenzt.
- [x] Wiederholte oder unterbrochene Schreibaufrufe erzeugen keine automatische zweite Ausführung.
- [x] Unabhängige schreibgeschützte Prüfung verfolgt Authentifizierung, Rechte und Fachaufrufe; Regressionen laufen nur in einer isolierten Datenbank.
- [x] Codezugriff auf beide tatsächlichen Repositories und vorhandenen externen Releaseweg ist eingerichtet und geprüft.
- [ ] Versionierte Anleitung und privates Übergabepaket erlauben anderen Agenten die Weiterarbeit ohne Browserlogin.

## Abgeschlossener Implementierungsnachweis am 04.12.2026

Die explizite Registry enthält 101 bestehende Fachprozeduren in 14 Funktionsgruppen. 26 Core-/isolierte PostgreSQL-Tests und 19 DB-freie HTTP-Tests bestehen, einschließlich Rechteentzug während Vorbereitung und Übergabe der frischen Datenbankidentität. Der konkrete Blocker des ersten unabhängigen Reviews ist behoben: erforderliche Scopes werden innerhalb der Claim-Transaktion vor Insert/Replay und bei Queries direkt vor Dispatch frisch geprüft. Der fokussierte unabhängige Nachreview bestätigt die Korrektur.

Bestehende isolierte Bestell-/Lagerregressionen: 55 plus 65 Tests bestanden; RPP-Guthabenregressionen: 7 Tests bestanden. Vollständiger TypeScript-Check und Diff-Prüfung bestehen. Keine Testbestellung, Lageränderung, Kundenanlage oder Nachricht wurde für diese Prüfungen produktiv ausgelöst.

Separate GitHub-SSH-Schreibschlüssel sind eingerichtet: Backend Deploy-Key-ID `172061625`, Frontend-ID `172061626`. Lesen und Schreiben wurden mit temporären Testbranches geprüft; diese wurden wieder entfernt. Keine Hauptbranchänderung entstand durch die Zugangsproben. Persönliche GitHub-/Railway-/Netlify-Mastertoken werden nicht weitergegeben.

## Bestätigter Live-Stand

Der API-Implementierungscommit `2e4f57ac31c31c708db879a83da2e21920f8ae77` hatte zunächst einen fehlgeschlagenen Railway-Release. Der danach von fremder Arbeit veröffentlichte erfolgreiche Commit `3fafa9cb3ed70a47e2830cee39ac079a30aa7da0` enthält die API unverändert. Sein exakter Railway-Commitstatus ist erfolgreich, `/health/ready` liefert 200, und die neue Route antwortet für anonyme Zugriffe mit 401.

Der Starter-Agent wurde am 04.12.2026 einmalig erstellt und privat gespeichert: technische Benutzer-ID `4`, Schlüssel-ID `c3de5af0-8240-48d7-8377-67b8b0625cc8`. Live geprüft wurden alle 101 Discovery-Einträge mit tatsächlichen Eingabeschemas, 14 Scopes, native OpenAPI 3.0.3, 198 Katalogartikel und eine eindeutige Fuzzy-Katalogantwort auf `reta10` als Vial. Agentenschlüssel werden von normalem tRPC sowie der menschlichen Schlüsselverwaltung abgewiesen; eine nicht freigegebene Statusmutation liefert 404.

Es wurden keine Testbestellung, Kundenanlage, Lagerkorrektur oder Nachricht produktiv erzeugt. Die API wird anschließend für Pakkos ausdrücklich beauftragte Dezember-Aktionskonfiguration genutzt; echte freigegebene Geschäftsänderungen sind von synthetischen Funktionstests zu unterscheiden. Endgültige Nachweise, Belege und Übergabestand stehen in `setup-status.json` und `RELEASE.md` des privaten Zugangspakets.
