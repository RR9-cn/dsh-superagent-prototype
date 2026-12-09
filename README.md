# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive agent packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/) (DSH). It listens to DingTalk, decides which requests it may take on, and runs each authorized ticket in a local Codex Desktop thread. When a Codex turn ends, it checks that turn's own record before it closes the ticket. Work that needs a person appears in the DSH panel and as notes on the desktop.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## How it works

1. **Intake.** A DingTalk listener, run through the DWS CLI, records group messages, direct messages and mentions. A group mention or a direct message is an explicit request. Ordinary group messages are kept as context.
2. **Decision.** The main DSH Session judges each admitted request: start a ticket, attach it to an existing one, stop one, ignore it, or leave it for a person with the missing detail. Before it starts a ticket, it compares the request with the open and recently completed tickets from the same conversation.
3. **Ticket.** An accepted request becomes a ticket with a fixed mandate: the Policy version, scope, strength and matched rules.
4. **Execution.** The ticket binds to one Codex Desktop thread in a verified workspace under `codexProjectPaths`, reached through the Codex Desktop client built into DSH. Later messages in the same DingTalk thread go to the same Codex thread.
5. **Acceptance.** When the turn ends, DSH reads that turn's native Codex record. It closes the ticket when the evidence passes, marks it failed, or leaves it for a person to review.
6. **People.** Tickets that need a person appear on the panel overview and as Mate desktop notes, where a pending review can be accepted. Optional Gmail messages report a ticket's creation, review and result in one email conversation, and a reply to them continues the ticket.

State is kept in SQLite under the plugin's state directory and survives restarts. An optional Obsidian vault holds verified orchestration lessons. Automatic DingTalk replies are off in the standard profile.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows. For DingTalk and Codex, the agent follows **Direct Codex Desktop execution** in [006 Deployment](docs/006-deployment.md).

## Documentation

Read the numbered documents in order; each builds only on the ones before it. Parts of them still describe the Feishu source and DSH worker Sessions, which the standard profile no longer runs. [003 Execution](docs/003-execution.md) and [006 Deployment](docs/006-deployment.md) describe the current Codex executor.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.

On macOS 14 or later, run `scripts/build-mate` with Swift 6.2 to build the Mate companion at `.artifacts/Mate.app`. Open it while the updated DSH desktop profile is running. Clicking the menu bar item or the floating companion opens a panel with what needs you, the work in hand and the matters it is watching, including requests it would have accepted while proactive work is only recorded. Matters not updated for three days are folded apart, and any matter can be dismissed with **不用跟了**. Open Tickets needing a person also appear as separate floating notes. Drag a note by its header to move it; Mate remembers each Ticket's position. Open the Ticket from its note, accept it when review is pending, or confirm it by hand with a reason after automatic acceptance failed. When a Ticket waits for your answer, answer its question in the Ticket's details with **回答**, or end it with **不用做了**. For a custom DSH state directory, set `MATE_ENDPOINT_FILE` to that directory's `mate-endpoint.json` when launching Mate.

## License

[MIT](LICENSE)
