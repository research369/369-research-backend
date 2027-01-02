# RPP im Shop-Checkout

## Öffentlicher Vertrag

Die bestehende tRPC-Mutation `order.create` unter `/api/trpc` erhält additiv das optionale Feld `rppReferralCode` (String oder null). `discountCode` bleibt der davon unabhängige allgemeine Aktionscode. Der vollständige vorhandene Bestellvertrag `createOrderSchema` gilt weiterhin. Keine Partner-ID, Provision, Rabattberechtigung oder Kunden-ID aus dem Browser übernehmen.

```json
{
  "rppReferralCode": "RPP-AAAA-BBBB-CCCC-DDDD",
  "discountCode": "AKTIONSCODE"
}
```

Dies ist nur der neue Ausschnitt des vollständigen Bestellpayloads. Die beiden Beispielcodes sind keine produktiven Testcodes. Ein RPP-Code im bisherigen Feld `discountCode` bleibt kompatibel. Zwei widersprüchliche RPP-Codes werden abgewiesen. Die öffentliche Empfehlungsroute des Portals liefert weiter `?discountCode=RPP-…`: Der neue Shop übernimmt diesen als `rppReferralCode`, erhält ihn unabhängig vom Aktionscode im Warenkorb und übergibt beide Werte beim Checkout.

## Preisvorschau

`order.rppCheckoutPreview` ist eine öffentliche POST-tRPC-Mutation. Sie akzeptiert denselben Shop-Bestellpayload wie `order.create`, ohne Bestellungs-ID und Idempotenzschlüssel; diese beiden Felder werden nicht für die Vorschau verwendet. Unterstützt wird `orderSource:shop` und `storeKey:369research`. Sie nutzt die echte Checkoutberechnung innerhalb einer datenbankseitig READ-ONLY-Transaktion. Sie schreibt weder Bestellungen, Kunden, Zuordnungen noch Guthaben und gibt keine Kunden-/Partneridentitäten aus.

Antwortfelder: `v:1`, `currency:EUR`, `subtotalCents`, `discountCents`, `shippingCents`, `totalCents`, `rppWelcomeApplied`, `discountBreakdown:[{source,label,amountCents,percentage?,code?}]`, `items:[{reference,name,quantity,unitPriceCents}]`. Die Antwort ist nicht cachebar. Kontakt-/Adressdaten gehören in den POST-Body, nicht in eine GET-URL. Die eigentliche Bestellung prüft und berechnet alles erneut; eine Vorschau ist keine Preis- oder Bestandsreservation.

## Serverseitiger Ablauf

- Katalogpreise und Rabattgültigkeit kommen unverändert aus der WaWi.
- Reihenfolge: bestehender automatischer Preisrabatt, allgemeiner Aktionscode, danach 10 % RPP-Willkommensrabatt auf den verbleibenden Warenwert. Das folgt dem bestehenden WaWi-Weg für einen allgemeinen Aktionscode und einen zusätzlichen Empfehlungsrabatt. Versand wird nicht durch den RPP-Willkommensrabatt reduziert. Bestehende Promo-Produktfilter, Mindestwerte, Gültigkeit und Verbrauchslimits bleiben wirksam.
- Beispiel ohne weitere Preisrabatte: 300 EUR Warenwert, 15 % gültiger Aktionscode = 45 EUR; danach RPP 10 % von 255 EUR = 25,50 EUR; Warenwert nach Preisrabatten 229,50 EUR, zuzüglich des serverseitig bestimmten Versands. Es werden nicht einfach 25 Prozentpunkte auf 300 EUR gerechnet.
- Die vorhandene WaWi-Kundenerkennung löst den Käufer anhand seiner tatsächlichen Kontaktidentifikatoren auf oder legt den Neukunden an. Keine manuelle Kundenzuordnung durch den Betreiber und kein Match anhand des Namens/der Anschrift. Der normale Bestellvorgang bindet den eindeutig ermittelten WaWi-Kunden atomar an den RPP-Partner.
- Eine bereits bestehende RPP-Zuordnung bleibt maßgeblich. Eine erneute oder andere Empfehlung erzeugt weder einen zweiten Willkommensrabatt noch einen Partnerwechsel. Folgebestellungen brauchen keinen RPP-Code; die bestehenden Bestellereignisse übernehmen automatisch die gespeicherte Zuordnung.
- Ein bereits bestellender Kunde ohne RPP-Zuordnung bekommt nicht durch einen neuen Code nachträglich den Neukundenrabatt. Der gültige Empfehlungscode wird trotzdem bei seiner neuen Bestellung dauerhaft gebunden. Die neue Zuordnung beginnt mit dieser Bestellung; ältere Bestellungen bleiben im Quellvertrag und Ereignisfeed ohne diese nachträgliche Zuordnung (kanonische interne Bestell-ID als Grenze). Eine bestehende Zuordnung wird auch durch einen anderen gültigen Code nicht überschrieben. Uneindeutige Kontaktidentitäten werden nicht stillschweigend zusammengeführt; es gilt der vorhandene kundenbezogene Klärungs-/Bestätigungsweg.
- Exklusive, vom Server konfigurierte Kampagnen bleiben exklusiv. Legacy-KWK, Creator-/Partnercodes und fremdes Guthaben werden nicht in einen RPP-Code umgedeutet. Diese andere Programme bleiben unverändert und werden nicht pauschal mit RPP kombiniert.
- Der Shop darf Preisvorschauen zur Darstellung nutzen; Bestellbeträge und Rabattzeilen werden serverseitig neu aufgebaut. Manipulierte RPP-Rabattzeilen aus dem Browser werden verworfen. `rppReferralCode` ist Teil des bestehenden Idempotenz-Fingerprints.
- Provisionsfähige Nettobasis, Zahlung, Versand und Korrekturen bleiben WaWi-Serverdaten. Keine Rechnungsauswertung oder eigene Provisionsberechnung im Shop. Die bestehenden RPP-Feed- und Guthabenjournale werden weitergenutzt.

## Grenzen und Trennung

Der Empfehlungslink zum Shop ist öffentlich teilbar. Der persönliche Einladungslink zur Partnerregistrierung ist ein vertraulicher Einmalschlüssel. Beide dürfen nicht verwechselt werden. Der neue Checkoutvertrag ersetzt keinen Ownerlogin und stellt keine Einladung aus. Ein automatischer Einladungszusatz in Versandbestätigungen war vor dieser Checkout-Erweiterung nicht angeschlossen. Der vorhandene Owner-Kundenlinkabruf bleibt ausschließlich sitzungs-/CSRF-geschützt; keine Owner- oder Servicegeheimnisse in den neuen Shopbrowser übernehmen.

## Prüfung

`server/rppCheckout.test.ts` prüft Eingabekompatibilität, getrennte Codes, Beträge, Idempotenz und Schutzregeln. `server/rppCheckout.postgres.test.ts` läuft in der isolierten Operations-Rehearsal-Datenbank mit dem tatsächlichen `order.create`-Handler: öffentliche schreibfreie Preisvorschau, kombinierter Erstkauf, automatisch angelegter und zugeordneter Kunde, Replay ohne Doppelbestellung, Folgekauf mit anderem Code, Folgekauf ohne Code, unveränderte Zuordnung, Quellereignisse, Bestand, abgelaufene Codes, bisheriger Ein-Code-Vertrag und exklusive Kampagnen. Externe Requests und Produktionsverbindungen werden im Test blockiert. Die vorhandenen RPP-, KWK-, Creator-/Partner-, Finanz- und Checkoutprüfungen bleiben verpflichtend.

Die schreibfreie Berechtigungsprüfung liefert `eligible` (Neukundenrabatt und Zuordnung) oder den rückwärtskompatiblen Status `unavailable` mit zusätzlichem `referralStatus: existing` (neue Zuordnung ohne Neukundenrabatt) bzw. `referralStatus: assigned` (bestehende Zuordnung ohne erneuten Rabatt). Der Shop unterscheidet diese Zustände. `unavailable` ohne `referralStatus` bezeichnet einen nicht verfügbaren Code; der Shop fordert dessen Korrektur oder Entfernung, statt die Empfehlung stillschweigend zu verwerfen.
