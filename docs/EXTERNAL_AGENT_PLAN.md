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

- [ ] Externe Agenten können die dokumentierten Shop-/WaWi-Daten lesen und über bestehende Fachfunktionen schreiben.
- [x] Jeder Schlüssel ist getrennt verwaltet, widerrufbar und auf die eingestellten Funktionen begrenzt.
- [x] Wiederholte oder unterbrochene Schreibaufrufe erzeugen keine automatische zweite Ausführung.
- [x] Unabhängige schreibgeschützte Prüfung verfolgt Authentifizierung, Rechte und Fachaufrufe; Regressionen laufen nur in einer isolierten Datenbank.
- [x] Codezugriff auf beide tatsächlichen Repositories und vorhandenen externen Releaseweg ist eingerichtet und geprüft.
- [ ] Versionierte Anleitung und privates Übergabepaket erlauben anderen Agenten die Weiterarbeit ohne Browserlogin.

## Abgeschlossener Implementierungsnachweis am 04.12.2026

Die explizite Registry enthält 101 bestehende Fachprozeduren in 14 Funktionsgruppen. 26 Core-/isolierte PostgreSQL-Tests und 19 DB-freie HTTP-Tests bestehen, einschließlich Rechteentzug während Vorbereitung und Übergabe der frischen Datenbankidentität. Der konkrete Blocker des ersten unabhängigen Reviews ist behoben: erforderliche Scopes werden innerhalb der Claim-Transaktion vor Insert/Replay und bei Queries direkt vor Dispatch frisch geprüft. Der fokussierte unabhängige Nachreview bestätigt die Korrektur.

Bestehende isolierte Bestell-/Lagerregressionen: 55 plus 65 Tests bestanden; RPP-Guthabenregressionen: 7 Tests bestanden. Vollständiger TypeScript-Check und Diff-Prüfung bestehen. Keine Testbestellung, Lageränderung, Kundenanlage oder Nachricht wurde für diese Prüfungen produktiv ausgelöst.

Separate GitHub-SSH-Schreibschlüssel sind eingerichtet: Backend Deploy-Key-ID `172061625`, Frontend-ID `172061626`. Lesen und Schreiben wurden mit temporären Testbranches geprüft; diese wurden wieder entfernt. Keine Hauptbranchänderung entstand durch die Zugangsproben. Persönliche GitHub-/Railway-/Netlify-Mastertoken werden nicht weitergegeben.

Die oben offenen Ergebniskriterien benötigen den anschließenden exakten GitHub-/Railway-Liverelease, einmalige API-Provisionierung und produktiven Lesetest. Diese Nachweise samt endgültigem Stand werden in `setup-status.json` und `RELEASE.md` des privaten Zugangspakets festgehalten; der Plan ist keine vorweggenommene Livebestätigung.
