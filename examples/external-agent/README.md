# Clientvorlagen für externe Agenten

Diese Vorlagen enthalten keine Schlüssel. `agent_client.py` verwendet ausschließlich die Python-Standardbibliothek und ruft die Daten-API mit `RESEARCH369_AGENT_KEY` auf. `agent-git.sh` erwartet je Repository einen vom Eigentümer separat erstellten Schlüssel im benachbarten, Git-ignorierten Ordner `private/` sowie `github_known_hosts`.

Der vollständige Vertrag steht in [EXTERNAL_AGENT_API.md](../../docs/EXTERNAL_AGENT_API.md), der Repository-/Releaseweg in [EXTERNAL_AGENT_CODE_ACCESS.md](../../docs/EXTERNAL_AGENT_CODE_ACCESS.md).

Für Schreibaufrufe die `requestId` einmal erzeugen, unverändert speichern und im Fehlerfall zunächst den Vorgangsstatus prüfen. Weder der Client noch die Server-API lösen bei einer unklaren Antwort automatisch einen zweiten Schreibaufruf aus. Für mehrere Agenten getrennte Schlüssel verwenden.
