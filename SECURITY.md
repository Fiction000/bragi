# Security Policy

## Supported Versions

Bragi is currently in pre-1.0 development. Security fixes are applied to `main` and the most recent release.

| Version | Supported |
| --- | --- |
| `main` and the latest release (see [GitHub Releases](https://github.com/Fiction000/bragi/releases/latest)) | Yes |
| Older releases | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Report vulnerabilities privately using **GitHub Private Vulnerability Reporting (Security Advisories)**:

1. Open [the New Security Advisory form](https://github.com/Fiction000/bragi/security/advisories/new) on `Fiction000/bragi`.
2. Include as much of the following as you can:
   - Affected component (`@wle/store`, `@wle/core`, `@wle/mcp`, `@wle/editor`, or `apps/desktop`) and version or commit SHA.
   - A clear description of the issue and its security impact.
   - Minimal reproduction steps or a proof-of-concept using synthetic data (never include real API keys, tokens, or private manuscripts).
   - Any suggested mitigation or patch, if known.

If the form is unavailable, open a public issue titled "Security contact request" **without any details**, and a maintainer will reply with a private channel.

## Response Policy

- **Acknowledgment**: We aim to acknowledge private reports within **3 business days**.
- **Triage and assessment**: We aim to confirm reproducibility, assess severity, and share an initial response plan within **7 days**.
- **Remediation and disclosure**: Once a fix is verified, we will coordinate a release and publish a GitHub Security Advisory crediting the reporter (unless you prefer to remain anonymous). Please allow a reasonable coordinated disclosure window before sharing details publicly.

## Security Model and Scope

Bragi is a local-first tool designed around plain files on the user's machine. When evaluating reports, we focus especially on:

- **Secret containment**: API keys, tokens, and credentials must never leak into logs, stderr, MCP client config files, `bragi doctor` output, activation logs, or HTTP responses.
- **Path containment**: File reads, writes, backups, asset serving, and copy adapters must stay strictly inside configured workspace/vault roots and reject path traversal or unsafe symlink escapes.
- **Ledger authority boundary**: The MCP server (`@wle/mcp`) and read-only CLI commands must never adopt, retire, or overwrite decision ledger files directly; only explicit user actions in the editor do so.
- **Network and authentication boundaries**: The local editor and MCP HTTP endpoints bind to loopback (`127.0.0.1`) by default. When `--public-host` is enabled behind Cloudflare Access, JWT signature, issuer, audience, expiry, email allowlist, and write `Origin` checks must be enforced strictly.
- **Command execution safety**: Invocations of `git`, `gh`, or configured agent CLIs must avoid shell injection and strip untrusted environment variables.

### Out of Scope

- Threats requiring a malicious local process already running with the same OS user privileges (for example, directly modifying local vault files on disk or calling an unprotected `127.0.0.1` editor endpoint).
- Vulnerabilities in third-party MCP clients, AI providers, or upstream dependencies unless Bragi misuses them in an exploitable way.
