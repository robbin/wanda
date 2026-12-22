# Security Policy

## Threat Model

Wanda assumes a single trusted OS user on a personal macOS or Linux host. It enforces prompt-injection and footgun boundaries (path allowlists, sensitive-path blocks, approval gates, and outbound/archive secret redaction), while underlying local agent CLIs run with your OS user permissions. See [docs/permissions.md](./docs/permissions.md) for the full boundary description.

## Supported Versions

Security fixes are provided on the latest minor release (`main`).

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities.

Please use GitHub's private vulnerability reporting on this repository:
**Security → Advisories → Report a vulnerability** (`https://github.com/robbin/wanda/security/advisories/new`).

Include the affected Wanda version, OS/Node version, reproduction steps, and redacted diagnostic excerpts. Never include live bot tokens, API keys, or private `~/.wanda` data in reports.
