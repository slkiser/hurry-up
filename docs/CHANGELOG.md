# Changelog

## 0.1.0

Initial public preview of Hurry Up.

- Set a deadline or an estimated API cost limit in your prompt. Cost estimates depend on reported usage and model prices.
- Ask for a persistent-mode run to keep the agent working toward a time target. By default, the final 10% is reserved for wrap-up.
- The first empty stop prompts the agent to continue. A second consecutive empty stop lets it finish. The stuck-loop guard warns when the same error keeps recurring.
- Install the native Claude Code or Codex plugin, or use the installer for OpenCode, Pi, Grok Build and Antigravity CLI.
- Inside T3 Code, Hurry Up reads the original user message and shares limits across continuations and supported helpers.
- Cursor and GitHub Copilot CLI have documentation-only preview contracts.
