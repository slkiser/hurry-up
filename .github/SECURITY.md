# Security

## Local data

Hurry Up hooks run locally. Hurry Up does not upload prompts, code or
transcripts. Cost estimates can require a download of public model prices.
Your coding agent and model provider handle data under their own policies.

Hurry Up keeps local state under `HURRYUP_HOME`. The state directory is private
to the current user (mode `0700` on macOS and Linux, an owner-only access
control list on Windows). Active requests and requests awaiting clarification
can contain the original prompt. Treat the state directory as sensitive.

## Reporting a vulnerability

Use [GitHub Private Vulnerability Reporting](https://github.com/slkiser/hurry-up/security/advisories/new).
Include affected versions, the impact and a minimal sanitized reproduction.
Keep security reports out of public issues and omit secrets and private transcripts.
