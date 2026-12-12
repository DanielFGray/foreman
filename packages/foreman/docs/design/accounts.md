# Accounts: what a seat spends

A seat (a ladder rung or a reviewer) spends an account. Foreman derives that
account from the login its harness holds. Nobody types it. The quota gate, the
usage walls and the quota view all key on the derived account.

Code: `src/account.ts` (the model and the pure derivation), `src/logins.ts`
(the `Logins` service that runs the status commands), and `usageSourceOf` in
`src/quota.ts` (account to probe).

## Why it is derived

A provider typed into the registry meant two things at once: the model's
catalog identity and the account that pays. The two differ. The codex harness
names its catalog provider `openai`, but the registry spelled it `openai-codex`,
so a translation table had to join them. An opencode `claude-agent/*` model
runs the operator's own `claude` program and spends the Anthropic subscription,
which its catalog prefix does not say. A typed provider also cannot tell a
subscription from an API key, and it goes stale when the operator signs in to
another login.

The harness is the one thing that knows which login it will use. So foreman
asks it.

## The account

An account is a vendor and a kind of login (`Account` in `src/account.ts`).
Each vendor lists only the kinds it has, so an impossible pair does not decode:

| Vendor           | Login kinds                 |
| ---------------- | --------------------------- |
| `anthropic`      | `subscription`, `key`       |
| `openai`         | `subscription`, `key`       |
| `opencode`       | `go`, `zen`                 |
| `github-copilot` | `subscription`              |
| `openrouter`     | `key`                       |
| `zai`            | `coding-plan`, `key`        |
| `cursor`         | `subscription`              |
| `other`          | `key`, `oauth`, by provider |

`other` holds a provider id that opencode connects and foreman has no name for.
It refuses an id that is a named vendor, so one account has one spelling.

The account's name is `<vendor> <login>`, such as `anthropic subscription` or
`opencode go`. That name is the key of the quota reading, of `walledBy` and of
the published quota view.

## The route: who holds the login

`routeOf` maps a seat's harness and model to the program that holds its login:

| Harness and model               | Login holder                                 |
| ------------------------------- | -------------------------------------------- |
| `claude`                        | the claude login                             |
| `codex`                         | the codex login                              |
| `cursor`                        | the cursor login                             |
| `opencode`, `claude-agent/...`  | the claude login                             |
| `opencode`, any other `p/...`   | opencode's connection for provider id `p`    |
| `opencode`, no `provider/` part | none: no connection is named                 |
| `pi`                            | none: pi has no login status command to read |
| any other harness               | none                                         |

A seat with no holder is unread, permanently, and never gated.

## Reading a login

`Logins` runs each holder's status command, never a credential file. The status
command is the program's own answer about which login it will use.

| Program  | Command                             |
| -------- | ----------------------------------- |
| claude   | `claude auth status --json`         |
| codex    | `codex login status`                |
| cursor   | `cursor-agent status --format json` |
| opencode | `opencode auth list --format json`  |

- **Only the fields the derivation needs are decoded.** `claude auth status`
  also prints the email, the organisation and home paths. Codex prints a masked
  key in key mode; the decoder matches the prefix of the line and keeps
  nothing from it.
- **No output reaches a log or a reason.** Every failure reason is a fixed
  string. A token is never printed, logged or stored.
- **Each command has 30 seconds**, as a quota probe has. The tick waits for the
  logins before it reads the seats, so one command that never answers would
  stop the fleet. A timeout reads as unread and transient.
- **One reading per tick.** The reading is held until the tick that reads the
  quota expires it, so every seat and both observations of a tick share one
  answer, and a one-shot command reads once.
- **Only the programs the seats need are asked.** A store with no cursor seat
  never runs `cursor-agent`.

### opencode connections

opencode holds one connection per provider id, each with the method it was
connected by. The method alone does not name the login kind: opencode connects
its go plan by key and its zen balance by oauth. So the provider id decides
first, and the method decides only for a vendor that offers both kinds
(`anthropic`, `openai`). A provider id foreman does not name becomes an `other`
account, if its method is `key` or `oauth`.

## Unread logins

A login that cannot be read is `Unread`, with its holder's name
(`codex login`, `opencode openrouter login`, `pi openai-codex login`) and a
reason. Two seats behind one unread login share one identity, so a wall and
the tick's spread still group them.

`permanent` is true when only the operator can fix the read: signed out, no
status command, no connection for the provider. It is false when the next tick
may read it: a timeout, or an answer in a new shape. As with a quota probe,
only a transient failure is worth a log line.

An unread login is not a spent account. The gate reads it as room, so a login
foreman cannot read never stops the fleet.

## Account to probe

The account chooses how its allowance is read (`usageSourceOf`):

| Account                                                                 | Usage source                  |
| ----------------------------------------------------------------------- | ----------------------------- |
| `anthropic subscription`                                                | the claude probe              |
| `openai subscription`                                                   | the codex probe               |
| `opencode go`                                                           | the go probe                  |
| `cursor subscription`                                                   | the cursor probe              |
| any key, `opencode zen`, `github-copilot`, `openrouter`, `zai`, `other` | none: unreadable, permanent   |
| an unread login                                                         | none, with the login's reason |

So an opencode `claude-agent/opus` seat reads the claude probe, and the
Anthropic subscription's break holds it like any claude seat.

## What each output shows

`foreman ladder --json` (each rung, each model and each reviewer),
`foreman reviewers --json` and `foreman models --json` carry an `account`
object: `name`, `vendor`, `login`, and `unreadable`, the reason the login was
not read (else null). `foreman models` prints the account name on each line,
and the reason after `unread:` for an unread login. `foreman quota --json` lists
`accounts`, each with `account`, `vendor` and `login`.

## The registry

The `ladder` and `reviewers` tables have no provider column: migration
`0017_no_seat_provider` in `packages/tasks` drops it. `models.provider` stays,
and means the model's catalog provider only. It is what `foreman models add
--provider` stores and what the model board groups by. Foreman never reads it
as an account.

## Not covered

- The account a run spent is not recorded on the run. A run's account is
  derived again from today's login when it is read.
- A key's dollar spend is not read. A key account is unreadable and never
  gated.
