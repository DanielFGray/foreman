# Accounts: what a seat spends, and the allowance gate

A seat (a ladder rung or a reviewer) spends an account. Foreman derives that
account from the login its harness holds. Nobody types it. The quota gate and
quota view key on the derived account. A usage wall stops that account for a
metered seat, or the unmetered workspace pool for a promotional seat.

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
asks it. It asks from its own package folder, whatever folder the caller is
in, because opencode keeps the MCP servers of each folder it is called from.

## The account

An account is a vendor and a kind of login (`Account` in `src/account.ts`).
Each vendor lists only the kinds it has, so an impossible pair does not decode:

Vendor and login kinds: `Account` in `src/account.ts`.

`other` holds a provider id that opencode connects and foreman has no name for.
It refuses an id that is a named vendor, so one account has one spelling.

The account's name is `<vendor> <login>`, such as `anthropic subscription` or
`opencode go`. That name is the key of the quota reading and published quota
view. Metered usage walls use the same account name.

## The route: who holds the login

`routeOf` maps a seat's harness and model to the program that holds its login:

| Harness and model               | Login holder                                 |
| ------------------------------- | -------------------------------------------- |
| `claude`                        | the claude login                             |
| `codex`                         | the codex login                              |
| `cursor`                        | the cursor login                             |
| `antigravity`, `claude-*`/`gpt-*` | the antigravity login (`google claude-gpt`) |
| `antigravity`, any other model  | the antigravity login (`google gemini`)      |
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
| antigravity | `agy login --status` (exit code only) |
| opencode | `opencode auth list --format json`  |

- **Only the fields the derivation needs are decoded.** `claude auth status`
  also prints the email, the organisation and home paths. Codex prints a masked
  key in key mode; the decoder matches the prefix of the line and keeps
  nothing from it.
- **No output reaches a log or a reason.** Every failure reason is a fixed
  string. A token is never printed, logged or stored.
- **Each command has 30 seconds**, as a quota probe has. The tick waits for the
  logins before it reads the seats, so one command that never answers would
  stop the fleet. A timeout reads as unread and transient, unless the program
  answered before: then the tick reads the login it last gave (`keepAnswered`).
  The account's name keys its break and its walls, so a slow command must not
  rename an account on break to its holder and read it as room.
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
may read it: a timeout, an answer in a new shape, or a program that cannot be
started, which a CLI's own updater causes while it swaps its binary. As with a quota probe,
only a transient failure is worth a log line.

An unread login is not a spent account. The gate reads it as room, so a login
foreman cannot read never stops the fleet. A transient failure of a program
that answered before is not unread: it keeps the last login (Reading a login).

## Account to probe

The account, not the harness, chooses how its allowance is read
(`usageSourceOf` in `src/quota.ts`). An account with no probe reads as
unreadable for good, and an unread login as unreadable with the login's reason.

So an opencode `claude-agent/opus` seat reads the claude probe, and the
Anthropic subscription's break holds it like any claude seat.

## The allowance gate

`Quota` (`src/quota.ts`) reads how much of each account's allowance is already
spent. Several seats on one login share one allowance, so climbing inside a
spent account buys nothing. A rung with nothing left is not chosen: the author search takes a peer in
the same level that can pay, else steps up to the next level, and the reviewer
search takes another reviewer that can pay. Nothing is recorded and no attempt
is counted — an allowance is evidence about a wallet, never about a model — so
the ordinary rung is chosen again once the account resets.

- **Unreadable is not spent.** An account foreman could not read, or a login it
  could not read, is carried to the quota view with `unreadable` set and empty
  `allowances`, so the operator sees why the account is absent. The gate does
  not treat silence as a spent allowance. It does keep a previously read break
  active until that break's end, so a failed read cannot turn a known break into
  room. When there is no active remembered break or wall hold, unreadable means
  unknown room.
  A read that only the operator can fix — no usage source, a missing key, an
  expired token — is `permanent`, and is never logged; only a transient failure
  is worth a line (the same rule as for an unread login).
- **An account ahead of its clock is on break.** A window is over pace when
  `usedPercent > max(elapsedPercent + marginPercent, freeSharePercent)`, with
  the elapsed share counted from the window's start: the first
  `freeSharePercent` of an allowance is free, and after that pace applies from
  the start, with `marginPercent` points of slack. The defaults are 10 and 0.
  Both are the `pacing` setting in the config file: `pacing.default` covers
  every account, and `pacing.accounts` overrides either number for one account,
  keyed by its name (`anthropic subscription`). The margin moves only the start
  of a break: a break still ends when the clock catches the spend. Every window the provider reports counts
  (`five_hour` and `seven_day`), and the reading is the whole account, so the
  operator's own sessions count too. An account with an over-pace window is on
  break until the latest end over those windows, and a window's end is derived:
  `windowStart + usedPercent/100 × windowLength`, the instant its elapsed share
  reaches its used share. A pace break has no configured duration. When every author seat
  that could take the next task is on an account on break, `authorFor` returns
  `Waiting` and the tick starts no new author work, and it never climbs a level
  to get round a break. Review, check and land steps go on: finishing work in
  flight is cheap and unblocks what waits on it. `reviewerFor` still only
  passes over a reviewer on break while another can read, because a review
  finishes work already paid for. A break is the account's own pace, not
  evidence about a model, so the task records nothing. A window whose length
  neither its endpoint nor its provider's stated plan page gives has no pace.
  An unreadable account has no pace break unless its last readable break is
  still active; that break remains in force until its own end. A usage wall on
  it is a different hold, below. The break is read once
  per tick with the allowances (`breakOf`, `pacedSeats` in
  `src/quota.ts`; `Provider.onBreak`; the pace comes from `Settings.paceOf`) and passed like `walled`. It is
  published on each account (`onBreak`), the quota column shows "on break
  until <time>" with the windows behind it, and `foreman queue` prints the
  line when the break holds the next author back.
- **Every probe and every login read has 30 seconds.** The tick waits for every
  account's reading and every login, so one command that never answers stops the
  fleet. `boundedBy` interrupts a probe at its limit, which kills its process,
  and the account reads as unreadable (transient). A provider whose read failed
  is not asked again for two minutes, so a rate-limited endpoint is not hit on
  every tick; a login command past its limit reads as an unread login, the same
  way.
- **Claude reports its usage through agent status lines.** Each Claude launch
  adds a status-line wrapper through that launch's settings. The wrapper records
  `rate_limits.five_hour` and `rate_limits.seven_day` for the account, then
  passes the same input to the operator's configured status-line command. A
  session's record changes only when its figures change, so an idle session
  cannot replace a newer reading. Serve uses the newest changed record and
  drops windows after `resets_at`. If no agent reported figures within five
  minutes, serve uses the Anthropic usage endpoint as a fallback. It keeps a
  successful, non-spent fallback reading for five minutes and applies the
  two-minute refusal hold.
- **Serve owns Claude's endpoint fallback.** One-shot commands read serve's
  published account while its lock is held and never probe Anthropic. Claude is
  unreadable to a one-shot command when serve is absent or its published reading
  is missing or stale. Other providers keep their direct one-shot probes when
  serve is not running.
- **One reading per tick.** A tick observes twice — before it acts and again
  before it fills — and both observations use the same account reading. Serve
  republishes the latest status-line data or cached endpoint fallback.
- **google (antigravity) splits one login into two paced accounts.**
  `agy usage --json` reports two separate quota groups ("Gemini Models" and
  "Claude and GPT models"), each with a 5-hour (300 min) and weekly (10080 min)
  `remaining_fraction` and an optional `reset_time` (omitted while unused at
  100% remaining). Foreman routes Gemini models to `google gemini` and
  third-party Claude/GPT models to `google claude-gpt`, sharing one cached
  `agy usage --json` call across both accounts within a tick so spending one
  group never blocks the other.
- **openai is asked through `codex app-server`.** There is no endpoint to call:
  chatgpt.com refuses a plain request for a plan's remaining allowance, and the
  app server is the signed-in client that will answer. It reads EOF on stdin as
  a shutdown and answers asynchronously, so closing the pipe after writing loses
  the reply — stdin stays open behind the requests and the scope's teardown
  kills it once the reply has arrived.
- **opencode go is one GET, opencode zen is nothing.** The go subscription
  answers `/zen/go/v1/usage`, and the endpoint accepts any key of the account —
  the allowance is the account's, not the key's — which is how a zen key reads
  as go and the two get conflated. The endpoint states each window's percent and
  next reset but not its length; opencode's Go page states the lengths the probe
  puts back (`goUsageFrom`): the rolling limit is five hours, the weekly limit is
  a week from Monday 00:00 UTC, and the monthly allowance is a billing-cycle
  month, counted from the reset back to the same day one month earlier, so a
  31-day cycle is paced as 31 days rather than a fixed 30. A window the endpoint
  adds without a stated length stays unpaced. The zen account's quota is a
  pay-as-you-go balance and per-model free tiers, and no path on the public host
  answers for either (`/zen/v1/usage` is not served), so `opencode zen` is
  carried to the quota view as `unreadable` and gated only by a usage wall on
  it (below). The same holds for every key account, `github-copilot`,
  `openrouter` and `zai`: foreman reads no allowance for them.
- **A usage wall on an account with no readable quota holds the account.**
  An agent that stops on a usage wall on such an account (`usageSourceOf` gives
  no source) starts no further work there for `wallHoldHours` (config, 24 by
  default) from the wall. No usage endpoint says when such an account has room,
  so the window is a default, not a reading. `wallHoldsOf` derives each hold from
  the runs the wall ended, so a restart keeps it. Each account has one reading
  row, and its holds are a field of that row (`Provider.holds`), so no reader
  sees the account twice. An account whose seats are all unmetered still gets a
  row for its hold (`accountsWithHolds`). A hold has the scope of its wall: a
  metered wall holds the account's metered seats, a wall on the free workspace
  pool holds its unmetered seats, and each scope is a separate hold that names
  the seats it stops. The account's pace break (`onBreak`) is separate: a hold
  never sets it.
  A held seat counts as spent (`walledSeats`), so the author search steps round
  it as it does round an exhausted allowance. It is not a pace break
  (`pacedSeats`), which holds a task instead of letting it climb. The hold is
  published on the account; `foreman quota`, `foreman queue`'s break line and
  model advice read the same holds. Intake by hand reads only the account's
  quota, so a hold does not stop it. Settling the wall
  stores its text on the run (`handOffWall`), since a screen-read wall has no
  text otherwise.
- **A rung the allowance does not describe is marked `unmetered`.** A model on
  promotional access draws on a pool the account's percentage does not measure.
  A usage wall on an unmetered seat stops every unmetered seat in that account's
  workspace pool, while a metered rung such as OpenCode Go stays available. The
  dispatcher can take that next rung in the same tick. A metered seat's wall
  still stops its account. `rungsOn` leaves unmetered rungs out of account
  allowance walls, and `accountsOf` stops asking about an account whose every
  seat is such a one, which saves a request each tick. The flag is stated
  rather than derived, because only the operator knows what a provider is
  sponsoring. A wrong flag is the safe error: a metered rung left unmarked meets
  its wall itself. A config field the schema does not name is dropped in
  silence, so a test decodes the config and reads the rung back.
- **Fallback starts only while quota is spare.** `quotaSpare` in `src/quota.ts`
  is true when at least one account the ladder draws on is neither spent nor
  on break. When it is false, fallback starts no task from the task list; the
  work queue still runs through each seat's own allowance gate.
- **The quota command and view use the same account reading.** A one-shot
  command reads serve's published account, as the view does. Without serve, it
  probes providers other than Anthropic directly; Claude quota is unreadable
  until serve publishes a status-line or fallback reading. The dispatcher folds
  its own live reading onto the work its fill would have started.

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
