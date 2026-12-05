# Manuelles „bezahlt → offen“ und Wise-Prüfung

## Auftrag

Eine versehentlich manuell als bezahlt markierte Bestellung muss über den bestehenden WaWi-Statusschalter wieder auf offen gestellt werden können und anschließend in der direkten Wise-Bestellauswahl erscheinen. Konkreter Altfall: Francesca Failla, **369-11421**, **231 €**, bereits offen, aber mit verbliebenem Zahlungszeitstempel. Die Umsetzung und die konkrete Korrektur dürfen keine Zahlungs-, Bestell- oder Versandnachricht auslösen.

## Umsetzung

`order.updateStatus` verwendet weiterhin den kanonischen `transitionOrderStatusInTransaction`-Pfad. Die Rücknahme eines ausschließlich manuellen Zahlungsanspruchs entfernt den veralteten `paidAt`-Marker unter dem gemeinsamen Wise-Writer- und Bestellzeilenschloss. Eine bereits offene Bestellung mit demselben alten Marker kann über denselben Pfad korrigiert werden. Eine erneute Offen-Anforderung ohne Zahlungsanspruch soll keinen weiteren Korrektureintrag erzeugen.

Ohne `paidAt` und ohne Bank-/angewendete oder autorisierte Wise-Zahlungsevidenz bleiben normale Offen-Übergänge unverändert möglich, auch nach unbezahltem Packen oder mit bestehenden Label-/Fotodaten. Dabei entstehen keine Reopen-Audits, KWK-/Wise- oder Finanzaufgabenänderungen; der bestehende Admin-Zugriffslog und der bisherige Storno-Reopen-Guard bleiben erhalten. Der explizite Agenten-Korrekturendpoint und seine Vorschau bleiben über einen ausschließlich internen Schalter auf die Ausgangsstatus `offen`/`bezahlt` begrenzt, auch bei fehlendem `paidAt`.

Jede tatsächliche Rücknahme erhält eine eigene Auditkennung in `priority_order_actions`. Der Eintrag enthält insbesondere den alten Zahlungszeitstempel, den bisherigen Status, den ausführenden Benutzer, den Korrekturgrund, den tatsächlichen Korrekturzeitpunkt sowie gegebenenfalls korrigierte Wise- und KWK-Verknüpfungen. Bestand, Artikel, Preise, Rabatte und Versanddaten werden nicht gelöscht oder neu gebucht.

Tatsächlich angewendete Wise-Zahlungen, unveränderliche manuelle Zahlungsentscheidungen und andere echte Zahlungs- oder Abwicklungshinweise werden nicht als versehentlicher Klick gelöscht. Die Korrektur prüft diese Hinweise vor jeder Änderung und scheitert atomar mit einem konkreten Grund, wenn keine sichere Rücknahme eines rein manuellen Markers vorliegt.

Unaufgelöste Wise-Beobachtungen mit `already_paid` werden ausschließlich für den korrigierten Auftrag zur manuellen Prüfung zurückgestellt. Eindeutig referenzgebundene ältere Pending-Beobachtungen und erst nachträglich entdeckte ältere Transfers bleiben ebenfalls in Prüfung. Originalevidenz, Hashwerte, Aktivierungsbaseline und frühere Entscheidungen bleiben erhalten. Der eigentliche Zahlungseingang wird dabei nicht bestätigt. Wirklich neue eindeutige Zahlungen nach der Rücknahme behalten die vorhandene normale Automatik.

Manuell bereits freigegebene KWK-Gutschriften werden nur bei konsistenter, eindeutig zugeordneter und noch verfügbarer Buchungskette additiv gegengebucht und wieder auf ausstehend gestellt. Ursprüngliche Gutschriften und tatsächlich eingelöstes Guthaben bleiben im Verlauf erhalten. Mehrdeutige, verbrauchte oder anders korrigierte Buchungen werden nicht geraten. Ein späterer echter Zahlungsstatus gibt das ausstehende Guthaben netto genau einmal erneut frei. Die kanonische Stornierung berücksichtigt die additive Korrektur beim Netting.

## Gezielter vorhandener Agentenzugang

Zwei streng validierte Admin-Prozeduren ergänzen die bestehende Agenten-API, ohne generische Status- oder Nachrichtenrechte zu öffnen:

- `order.manualPaidReopenPreview`, Query, `orders.read`: `{ "orderId": "369-11421" }`. Datenbank-erzwungener schreibgeschützter Snapshot mit tatsächlichen Markern, Wise-Beobachtungen und Entscheidungen, Finanzaufgaben, KWK-/Partnerbuchungen und Auditdaten. Keine Wise-Abfrage, Schema-Installation oder Kommunikation.
- `order.reopenManualPaid`, Mutation, `orders.write`: `{ "orderId": "369-11421", "reason": "Vom Betreiber beauftragte stille Rücknahme des versehentlichen manuellen Bezahltmarkers; nichts versenden." }`. Die äußere Agenten-Anforderung benötigt wie bisher eine stabile UUID als `requestId`. Sämtliche Prüfungen werden unter Sperren erneut ausgeführt. Die Prozedur ruft nur den kanonischen Offen-Übergang auf, keine Transferzuordnung und keinen Nachrichtenversand.

Neue Rollen, zusätzliche Logins, eine neue Benutzeroberfläche oder eine Datenbankmigration sind nicht erforderlich. Die Wise-Tabellen bleiben optional und werden nicht durch die Vorschau oder die allgemeine Readiness installiert.

## Isolierte Prüfungen vor Integration

Der abschließende Korrekturlauf bestand 74 Wise-PostgreSQL-Tests, 56 Priority-Integritätstests, 19 Agenten-Registry-/HTTP-Vertragstests, den vollständigen TypeScript-Typecheck und `git diff --check`. Die fünf zusätzlichen Regressionen sichern unveränderte unbezahlte Offen-Übergänge, archivierte Fulfilmentdaten, den engen Endpoint-/Preview-Umfang und Bank-/Wise-Evidenz bei fehlendem `paidAt`. Die Testdatenbanken wurden in eigenen lokalen Clustern gestartet und anschließend entsorgt. Alle Kommunikationsfälle verwenden ausschließlich Mock-Provider. Produktionszugriffe und echte Nachrichten gehören nicht zu diesen Tests.

Geprüfte Fälle umfassen den vollständigen manuellen Bezahlt-offen-Rückweg, den bereits fehlerhaften Offen-Altfall, direkte Wise-Auswahl und Vorschau, sticky `already_paid`, Pending und spät entdeckte alte Transfers, wirklich neue Zahlungen, unveränderte angewendete Zahlungsevidenz, Wiederholungen und Rollbacks, die gemeinsame Writer-Sperre, mehrere tatsächliche Rücknahmen, KWK-Wiederfreigabe und spätere Stornierung sowie fehlende optionale Wise-Tabellen.

Veröffentlichung und konkrete Produktionskorrektur werden getrennt nach dem unabhängigen Code-Review geprüft. Der bloße lokale Testlauf ist kein Live- oder Zahlungsnachweis.
