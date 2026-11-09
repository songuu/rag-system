#!/usr/bin/env python3
"""Add isolated RAG locations to the existing songuu.top gateway server.

The public root remains the gateway directory. RAG is served below
``/rag-system`` and its browser API calls use ``/rag-api/`` so neither the
legacy ``/api/`` nor ``/_next/`` namespace needs ambiguous request routing.
"""

import argparse
import datetime as dt
import re
import shutil
import sys
from pathlib import Path
from typing import Optional, Tuple


PUBLIC_API_POLICY = '''        # RAG public API method policy
        set $rag_public_request "$request_method:$uri";
        set $rag_public_allowed 0;
        if ($rag_public_request ~ "^(?:GET|HEAD):/rag-api/.*$") { set $rag_public_allowed 1; }
        if ($rag_public_request ~ "^POST:/rag-api/(?:ask|ask/citations/preview|model-selection|model-warmup|document-search|knowledge-graph/paths)$") { set $rag_public_allowed 1; }
        if ($rag_public_allowed = 0) { return 403; }
        if ($uri ~ "^/rag-api/(?:traces|reinitialize)(?:/|$)") { return 403; }
        # End RAG public API method policy
'''


def find_block(text: str, start: str) -> Tuple[int, int, str]:
    """Return the one balanced nginx block whose header begins at *start*."""
    matches = [match.start() for match in re.finditer(re.escape(start), text)]
    if len(matches) != 1:
        raise RuntimeError(f"expected exactly one {start!r} block, found {len(matches)}")

    begin = matches[0]
    brace = text.find("{", begin)
    if brace < 0:
        raise RuntimeError(f"missing opening brace for {start!r}")

    depth = 0
    quote = None
    escaped = False
    comment = False
    for index in range(brace, len(text)):
        char = text[index]
        if comment:
            if char == "\n":
                comment = False
            continue
        if escaped:
            escaped = False
            continue
        if char == "\\":
            escaped = True
            continue
        if quote:
            if char == quote:
                quote = None
            continue
        if char in ("'", '"'):
            quote = char
        elif char == "#":
            comment = True
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                end = index + 1
                return begin, end, text[begin:end]
    raise RuntimeError(f"unterminated block for {start!r}")


def count_location(text: str, modifier: str, route: str) -> int:
    """Count an exact nginx location header without matching route prefixes."""
    pattern = re.compile(
        r"^[ \t]*location[ \t]+{}[ \t]+{}[ \t]*\{{".format(
            re.escape(modifier), re.escape(route)
        ),
        re.MULTILINE,
    )
    return len(pattern.findall(text))


def read_env_value(env_file: Path, name: str, required: bool = True) -> Optional[str]:
    # The launcher sources this file in Bash. Accept only literal assignments,
    # so shell statements cannot override the role after this preflight check.
    source = env_file.read_bytes().decode('utf-8').replace('\r\n', '\n')
    if any((ord(char) < 32 and char not in '\t\n') or char in '\x7f\x85\u2028\u2029' for char in source):
        raise RuntimeError('RAG gateway environment contains unsupported control or line separator characters.')
    lines = source.split('\n')
    key_pattern = re.compile(r'^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=')
    keys = set()
    for raw_line in lines:
        match = key_pattern.match(raw_line.strip(' \t'))
        if match:
            key = match.group(1)
            if key in keys:
                raise RuntimeError(f"{key} has duplicate assignments")
            keys.add(key)
    literal = r"""(?:'[^']*'|"[^"$\x60\\]*"|[A-Za-z0-9_./:@%+?,=~!-]*)"""
    statement = re.compile(
        r'^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(' + literal
        + r')(?:[ \t]+#[^\r\n]*)?[ \t]*$'
    )
    values = {}
    for number, raw_line in enumerate(lines, 1):
        line = raw_line.strip(' \t')
        if not line or line.startswith('#'):
            continue
        match = statement.fullmatch(line)
        if not match:
            raise RuntimeError(
                f"RAG gateway requires declarative literal env assignments; unsupported statement at line {number}."
            )
        value = match.group(2)
        if value.startswith(("'", '"')):
            value = value[1:-1]
        values[match.group(1)] = value
    if values.get(name):
        return values[name]
    if required:
        raise RuntimeError(f"{name} is missing from {env_file}")
    return None


def require_public_viewer(role: Optional[str]) -> None:
    if role is None or role.lower() != 'viewer':
        raise RuntimeError('Public RAG access requires explicit RAG_SINGLE_TENANT_ROLE=viewer; no configuration was changed.')


def authenticated_api_guard(block: str) -> bool:
    """Only a direct active login guard can protect a privileged injected token."""
    body = block[block.index('{') + 1:block.rindex('}')]
    code = []
    quote = None
    escaped = False
    comment = False
    for char in body:
        if comment:
            comment = char != '\n'
            code.append('\n' if char == '\n' else ' ')
        elif escaped:
            escaped = False
            code.append(' ')
        elif char == '\\':
            escaped = True
            code.append(' ')
        elif quote:
            if char == quote:
                quote = None
            code.append(' ')
        elif char in ('"', "'"):
            quote = char
            code.append(' ')
        elif char == '#':
            comment = True
            code.append(' ')
        else:
            code.append(char)
    active = ''.join(code)
    if '$dm_authed' not in active:
        return False
    guards = list(re.finditer(r'(?m)^[ \t]*if\s*\(\$dm_authed\s*=\s*0\)\s*\{\s*return\s+401;\s*\}', active))
    if len(guards) != 1 or active.count('$dm_authed') != 1:
        raise RuntimeError('Ambiguous or unrecognized RAG session guard; refusing token refresh.')
    prefix = active[:guards[0].start()]
    if prefix.count('{') != prefix.count('}'):
        raise RuntimeError('RAG session guard must be a direct location guard.')
    return True


def harden_public_api(text: str) -> str:
    begin, end, block = find_block(text, '    location ^~ /rag-api/ {')
    if '# RAG public API method policy' in block:
        if block.count(PUBLIC_API_POLICY) != 1:
            raise RuntimeError('Unrecognized RAG public API method policy.')
        return text
    opening = block.index('{') + 1
    updated = block[:opening] + '\n' + PUBLIC_API_POLICY + block[opening:].lstrip('\n')
    return text[:begin] + updated + text[end:]


def expected_locations(text: str):
    return {
        "root": count_location(text, "=", "/rag-system"),
        "direct_api": count_location(text, "^~", "/rag-system/api/"),
        "page": count_location(text, "^~", "/rag-system/"),
        "liveness": count_location(text, "=", "/rag-api/health/live"),
        "api": count_location(text, "^~", "/rag-api/"),
    }


def check_api_access(text: str, role: Optional[str]) -> str:
    locations = expected_locations(text)
    if all(count == 0 for count in locations.values()):
        return 'absent'
    if any(count != 1 for count in locations.values()):
        raise RuntimeError('RAG nginx locations are incomplete or ambiguous.')
    _, _, block = find_block(text, '    location ^~ /rag-api/ {')
    if authenticated_api_guard(block):
        return 'protected'
    require_public_viewer(role)
    return 'public'


def write_with_backup(config: Path, original: str, text: str) -> Path:
    timestamp = dt.datetime.now().strftime("%Y%m%d%H%M%S")
    backup = config.with_name(f"{config.name}.bak.rag-system.{timestamp}")
    suffix = 1
    while backup.exists():
        backup = config.with_name(
            f"{config.name}.bak.rag-system.{timestamp}.{suffix}"
        )
        suffix += 1
    shutil.copy2(config, backup)
    config.write_text(text, encoding="utf-8")
    return backup


def refresh_api_token(config: Path, original: str, token: str, role: Optional[str]) -> Path:
    locations = expected_locations(original)
    if any(count != 1 for count in locations.values()):
        found = ", ".join(
            "{}={}".format(name, count) for name, count in locations.items()
        )
        raise RuntimeError(
            "cannot refresh RAG nginx token with incomplete or ambiguous locations ({})".format(
                found
            )
        )

    begin, end, api_block = find_block(original, "    location ^~ /rag-api/ {")
    authenticated = authenticated_api_guard(api_block)
    if not authenticated:
        require_public_viewer(role)
    header = re.compile(
        r'^(?P<indent>[ \t]*)proxy_set_header[ \t]+Authorization[ \t]+'
        r'"Bearer [^"]*";[ \t]*$',
        re.MULTILINE,
    )
    if len(header.findall(api_block)) != 1:
        raise RuntimeError(
            "expected exactly one RAG Authorization header in /rag-api/ location"
        )
    replacement = r'\g<indent>proxy_set_header Authorization "Bearer {}";'.format(token)
    updated_block = header.sub(replacement, api_block)
    updated = original[:begin] + updated_block + original[end:]
    if not authenticated:
        updated = harden_public_api(updated)
    return write_with_backup(config, original, updated)



def enable_public_access(config: Path, original: str) -> Path:
    """Remove only the known shared login rules from the three RAG proxies."""
    locations = expected_locations(original)
    if any(count != 1 for count in locations.values()):
        found = ", ".join("{}={}".format(name, count) for name, count in locations.items())
        raise RuntimeError(
            "cannot enable public RAG access with incomplete or ambiguous locations ({})".format(found)
        )

    text = original
    for header, response in (
        ("    location = /rag-system {", "302 https://songuu.top/login"),
        ("    location ^~ /rag-system/ {", "302 https://songuu.top/login"),
        ("    location ^~ /rag-api/ {", "401"),
    ):
        begin, end, block = find_block(text, header)
        guard = re.compile(
            r"^[ \t]*if[ \t]*\(\$dm_authed[ \t]*=[ \t]*0\)[ \t]*\{[ \t]*"
            r"return[ \t]+" + re.escape(response) + r";[ \t]*\}[ \t]*\n",
            re.MULTILINE,
        )
        if len(guard.findall(block)) > 1:
            raise RuntimeError("duplicate shared login rules in {}".format(header))
        updated = guard.sub("", block)
        if "$dm_authed" in updated:
            raise RuntimeError("unrecognized shared login rule in {}".format(header))
        text = text[:begin] + updated + text[end:]
    return write_with_backup(config, original, harden_public_api(text))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="/etc/nginx/conf.d/default.conf")
    parser.add_argument("--env-file", default="/opt/rag-system/shared/.env.prod")
    parser.add_argument("--upstream", default="127.0.0.1:5182")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument(
        "--refresh-token",
        action="store_true",
        help="replace only the RAG /rag-api/ Authorization header from --env-file",
    )
    modes.add_argument(
        "--public-access",
        action="store_true",
        help="remove only known RAG shared login rules from existing locations",
    )
    modes.add_argument(
        '--check-access', action='store_true',
        help='validate the candidate environment against the gateway without writing or reloading',
    )
    args = parser.parse_args()

    config = Path(args.config)
    env_file = Path(args.env_file)
    token = read_env_value(env_file, "RAG_SINGLE_TENANT_TOKEN")
    if token is None or not re.fullmatch(r"[A-Za-z0-9._~+/-]{24,256}", token):
        raise RuntimeError("RAG_SINGLE_TENANT_TOKEN has an unsafe nginx header format")

    original = config.read_text(encoding="utf-8")
    role = read_env_value(env_file, 'RAG_SINGLE_TENANT_ROLE', required=False)
    if args.check_access:
        print('access-policy=' + check_api_access(original, role))
        return 0
    if args.refresh_token:
        backup = refresh_api_token(config, original, token, role)
        print(f"refreshed={config}")
        print(f"backup={backup}")
        return 0

    if args.public_access:
        require_public_viewer(role)
        backup = enable_public_access(config, original)
        print(f"public-access={config}")
        print(f"backup={backup}")
        return 0

    existing_locations = expected_locations(original)
    if any(existing_locations.values()):
        found = ", ".join(
            "{}={}".format(name, count)
            for name, count in existing_locations.items()
            if count
        )
        raise RuntimeError(
            "songuu RAG nginx locations already exist or are incomplete ({})".format(found)
        )

    root_begin, _, _ = find_block(original, "    location = / {")
    require_public_viewer(role)
    rag_locations = f'''    location = /rag-system {{
        proxy_pass http://{args.upstream};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
    }}

    # Browser API requests must use /rag-api/, where the trusted server-side
    # bearer header is injected by the gateway for public visitors. Do not expose
    # the compiled Next API namespace through the page proxy.
    location ^~ /rag-system/api/ {{
        return 404;
    }}

    location ^~ /rag-system/ {{
        proxy_pass http://{args.upstream};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
    }}

    location = /rag-api/health/live {{
        proxy_pass http://{args.upstream}/rag-system/api/health/live;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }}

    location ^~ /rag-api/ {{
        client_max_body_size 50m;
        proxy_pass http://{args.upstream}/rag-system/api/;
        proxy_http_version 1.1;
        proxy_set_header Authorization "Bearer {token}";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
        proxy_buffering off;
        proxy_cache off;
    }}

'''
    text = harden_public_api(original[:root_begin] + rag_locations + original[root_begin:])

    backup = write_with_backup(config, original, text)
    print(f"patched={config}")
    print(f"backup={backup}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001 - deployment scripts need an explicit cause.
        print(f"nginx patch aborted: {error}", file=sys.stderr)
        raise SystemExit(1)
