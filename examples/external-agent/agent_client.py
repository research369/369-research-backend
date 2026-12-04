#!/usr/bin/env python3
"""369 agent API: stdlib-only client; never automatically retries a write."""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
import uuid

DEFAULT_API = 'https://369-research-backend-production.up.railway.app/api/agents/v1'


def main():
    parser = argparse.ArgumentParser(description='369 Research Agenten-API')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('capabilities')
    sub.add_parser('openapi')
    call = sub.add_parser('call')
    call.add_argument('procedure')
    call.add_argument('--input', default='{}', help='JSON-Eingabe, alternativ --input-file')
    call.add_argument('--input-file')
    call.add_argument('--request-id', help='UUID für Schreiben; bei Wiederholung unverändert lassen')
    status = sub.add_parser('status')
    status.add_argument('request_id', type=uuid.UUID)
    args = parser.parse_args()
    token = os.environ.get('RESEARCH369_AGENT_KEY', '').strip()
    if not token:
        parser.error('RESEARCH369_AGENT_KEY fehlt. Den Schlüssel geschützt als Umgebungsvariable setzen.')
    base = os.environ.get('RESEARCH369_AGENT_API', DEFAULT_API).rstrip('/')
    body = None
    if args.command == 'call':
        raw = open(args.input_file, encoding='utf-8').read() if args.input_file else args.input
        payload = {'procedure': args.procedure, 'input': json.loads(raw)}
        if args.request_id:
            payload['requestId'] = str(uuid.UUID(args.request_id))
            print('requestId=' + payload['requestId'], file=sys.stderr)
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        path = '/call'
    elif args.command == 'status':
        path = '/operations/' + str(args.request_id)
    elif args.command == 'openapi':
        path = '/openapi.json'
    else:
        path = '/capabilities'
    request = urllib.request.Request(base + path, data=body, headers={
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
    }, method='POST' if body is not None else 'GET')
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            print(json.dumps(json.load(response), ensure_ascii=False, indent=2))
    except urllib.error.HTTPError as error:
        print('HTTP ' + str(error.code), file=sys.stderr)
        try:
            print(json.dumps(json.load(error), ensure_ascii=False, indent=2))
        except (ValueError, UnicodeDecodeError):
            print('Die API hat keine lesbare JSON-Antwort geliefert.', file=sys.stderr)
        return 1
    except (urllib.error.URLError, TimeoutError) as error:
        print('Verbindung unterbrochen; eine Schreibausführung kann bereits erfolgt sein.', file=sys.stderr)
        if args.command == 'call' and args.request_id:
            print('Nicht mit neuer UUID wiederholen. Status der ursprünglichen requestId prüfen.', file=sys.stderr)
        else:
            print('Keine automatische Wiederholung ausgeführt.', file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
