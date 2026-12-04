# Externe Agenten: Code und Deployment

## Tatsächliche Systeme

Backend: `research369/369-research-backend`, Standardbranch `main`, TypeScript/Node/Express/tRPC/PostgreSQL. Produktions-API: https://369-research-backend-production.up.railway.app. Railway veröffentlicht den bestehenden GitHub-Hauptbranch automatisch.

Frontend: `research369/369-research-frontend`, Standardbranch `main`, React/Vite/TypeScript, pnpm. Produktion: https://www.369research.eu. Netlify baut laut `netlify.toml` mit `NODE_ENV=production pnpm run build` und veröffentlicht `dist/public`.

Der neue Agentenzugang nutzt je Repository einen eigenen SSH-Deploy-Key mit `read_only=false`. Der Inhaber kann dieses Repository lesen und schreiben, aber erhält keinen persönlichen GitHub-Accounttoken und keinen Railway-/Netlify-Mastertoken. Ein Git-Schlüssel ist kein GitHub-REST-API-Token; zusätzliche GitHub-API-Funktionen wie die PR-Erstellung benötigen gegebenenfalls einen separat eingerichteten GitHub-App-/Tokenzugang.

Bei der Einrichtung wurde eine weitere tatsächliche Grenze bestätigt: GitHub weist Änderungen an `.github/workflows/**` mit diesem Zugang wegen fehlender `workflow`-Berechtigung der einrichtenden OAuth-App ab. Normale Quellcode-/Scriptänderungen und deren Git-Push-Deployment bleiben möglich. Für eine Änderung der Workflowdateien ist ein separat dafür berechtigter GitHub-Zugang erforderlich. Die neuen Agententests laufen deshalb über den unveränderten bestehenden Workflow im vorhandenen `extra:permissions`-Job; `scripts/test-ci-extra-fixture.sh permissions` startet zusätzlich die eigene vollständig isolierte Agentensuite.

**Wichtig:** Beide Hauptbranches sind bei Einrichtung am 04.12.2026 ungeschützt. Ein Push auf `main` kann unmittelbar eine produktive Veröffentlichung auslösen. Der Zugriff ist nicht automatisch auf Featurebranches begrenzt. Dieser Auftrag ändert die vorhandenen Branchregeln nicht.

## Privates Zugangspaket

Das private Paket enthält `agent-git.sh`, zwei private SSH-Schlüssel, die veröffentlichte GitHub-Hostidentität und getrennt den Daten-API-Schlüssel. Dieses Paket gehört ausschließlich auf den Rechner des ausdrücklich autorisierten Agenten. Nicht in Git speichern, nicht in öffentliche Downloads oder Logs kopieren. Für weitere unabhängige Agenten eigene neue Schlüsselpaare einrichten; das Starterpaket nicht zwischen mehreren Agenten teilen.

GitHub-SSH läuft über `ssh.github.com:443`, mit gepinnter Ed25519-Hostidentität. Es wird keine globale Git-/SSH-Konfiguration verändert. Der offizielle Fingerprint ist `SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU`.

```bash
chmod 700 agent-git.sh
./agent-git.sh backend clone ./backend
./agent-git.sh frontend clone ./frontend
```

Weitere Git-Befehle laufen mit dem passenden Repositoryschlüssel:

```bash
./agent-git.sh backend -C ./backend fetch origin main
./agent-git.sh frontend -C ./frontend fetch origin main
```

## Bauen und Änderungen veröffentlichen

Backend: `npm ci --no-audit --no-fund`, anschließend `npx tsc --noEmit`. Der bestehende Produktionsstart ist `npm start`; ein zusätzlicher Build ist laut `package.json` nicht notwendig. Änderungen an Geschäftslogik nur gegen lokale, isolierte Fixtures prüfen. `scripts/test-external-agents.sh` prüft den neuen API-Zugang ohne Produktivdatenbank. `scripts/test-screenshot-order.sh` prüft unter anderem den bestehenden Bestell-/Lagerweg.

Frontend: `pnpm install --frozen-lockfile`, `pnpm run check`, `NODE_ENV=production pnpm run build`. Optional fehlende Datenbankvariablen bei statischen SEO-/Feedgeneratoren nicht durch Produktivzugriff ersetzen; die vorhandenen Scripts behandeln diesen Fall.

Vor dem Commit `git fetch origin main` ausführen und fremde Änderungen erhalten. Nur beabsichtigte Dateien stagen, keine `.env`, Schlüssel, Datenbankexporte, Kundendaten oder `node_modules`. Kein Force-Push. Nach einem Push nicht allein aus dem Git-Erfolg auf einen erfolgreichen Release schließen.

```bash
./agent-git.sh backend -C ./backend push origin HEAD:main
./agent-git.sh frontend -C ./frontend push origin HEAD:main
```

Railway: exakten Commit-Deploymentstatus und `/health/ready` prüfen. Netlify: veröffentlichte Route sowie aktualisierte gebaute Assetmodule prüfen. Ein funktionierender Preview-/Buildlauf allein beweist keinen Produktivrelease.

## Widerruf und weitere Agenten

GitHub → jeweiliges Repository → Settings → Deploy keys: den benannten Agentenschlüssel entfernen. Daten-API-Schlüssel separat über die dokumentierte Schlüsselverwaltung widerrufen. Das Entfernen eines SSH-Schlüssels widerruft nicht automatisch den Daten-API-Schlüssel und umgekehrt. GitHub-Deploy-Keys haben keine eingebaute Ablaufzeit; bei Bedarf geplant austauschen. Die zur Einrichtung verwendete GitHub-Authentifizierung kann mit dem Fortbestand eines Deploy-Keys verknüpft sein; bei deren Widerruf den Zugriff erneut prüfen.

Ein neuer Agent erhält eigene SSH-Schlüssel je Repository und einen eigenen Daten-API-Schlüssel mit den gewünschten Funktionsrechten. Niemals für neue Agenten das persönliche Benutzerpasswort oder den Schlüssel eines anderen Agenten weiterreichen.

## Offizielle Referenzen

GitHub Deploy-Key-Vertrag: https://docs.github.com/en/rest/deploy-keys/deploy-keys

GitHub SSH über Port 443: https://docs.github.com/en/authentication/troubleshooting-ssh/using-ssh-over-the-https-port

GitHub Hostidentitäten: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints
