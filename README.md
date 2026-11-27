# aide

Aide is a control plane for coding agents. It supports OpenCode, Claude Code, and Antigravity in one UI.

## Antigravity

1. [Install Antigravity CLI](https://antigravity.google/docs/install?tab=cli) and check that `agy acp --help` works.
2. Run `agy` interactively once to sign in, or use `agy acp --login`.
3. In Aide Settings, add an **Antigravity** instance. Set the executable to its full path if `agy` is not on the Aide server's `PATH`.
4. Open a project and select the instance and a model in the composer.

Aide launches `agy acp` in the project's working directory and uses the models and thinking levels available to your account. It streams replies and tool calls, shows permission requests, and can cancel a turn. Aide can resume completed sessions after a restart when Antigravity supports it. Steering and native input forms are not available in Aide yet.

For troubleshooting, check `~/.gemini/antigravity-cli/log/` for Antigravity's `acp-front-*.log` and `acp-worker-*.log` files. Aide logs turn recovery failures to the server console with the turn ID and recovery reason.
