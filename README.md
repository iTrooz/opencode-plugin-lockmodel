# opencode-plugin-lockmodel

An OpenCode plugin that keeps a session and its subagents on the same model. It rejects requests that use a different model instead of silently switching models.

This is a best-effort guard, not a security boundary or a guaranteed spending limit.
