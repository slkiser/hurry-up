---
name: hurry-up
description: "Use only for an explicit request to set a deadline or estimated API spend cap with hurry-up (HURRY UP, use hurry up, /hurry-up, $hurry-up, /skill:hurry-up). Ignore casual 'hurry up', unnamed limits, quotes, examples, explanations, negations and pasted text."
---

Follow a matching host confirmation. Never arm twice or as a helper. Ask if the target is unclear or the confirmation differs.

Before task work or delegation, arm an unconfirmed request with one standalone command. Substitute the user's duration and plain dollar amount.

- Time only — `hurry-up arm --cap 10m`
- Spend only — `hurry-up arm --spend 2`
- Both — `hurry-up arm --cap 10m --spend 2`

For a clock time, count from message receipt in the user's timezone. From 15:50 to 16:00, even at 15:51 use 10m. Ask if the receipt time or timezone is unclear.

Check activation and remaining allowance with `hurry-up clock` or `hurry-up status --current`. If the CLI is missing from PATH, replace `hurry-up` with `node ~/.hurry-up/bin/hurry-up.mjs`. If activation remains unconfirmed, stop and tell the user.

In shells without tilde expansion, use the quoted absolute launcher path with forward slashes.

Finish early when done. Leave time to verify the result and collect helpers.
