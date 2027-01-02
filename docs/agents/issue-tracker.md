# Issue tracker: GitHub and Linear

This repository is public. Its tickets take one of two routes:

- **Public tickets** live in GitHub Issues for `nisavid/nisavid.io`. The
  GitHub-to-Linear integration is intended to mirror them into Linear team
  `IDV`.
- **Private tickets** live only in Linear, team `IDV`, with no GitHub issue.

GitHub is the source of truth for public tickets. This file states how to use
GitHub and which Linear status to set. Apart from what
[Linear statuses](#linear-statuses) says, it makes no claim about what the
integration does.

## Choosing the route

Use the public route whenever the whole ticket, title included, can be public.
Use the private route when any part of it cannot. Don't split one piece of work
into a public half and a private half unless the public half stands on its own.

Never put any of these in a public ticket's fields or comments:

- secrets, credentials, or tokens;
- a security finding that is not yet fixed;
- personal data;
- host-local paths and agent conventions;
- names of private repositories, or lists of other repositories' pull requests.

A public ticket may say that a private Linear record exists, but it names
nothing behind it. Never name a private ticket, its project, or its subject in
this repository, including in these instructions. That covers a note about a
wait or a hold too.

## Public route

Set `GH_REPO=nisavid/nisavid.io` for every `gh` command in this document. Before
the first mutation in a session, verify the target with
`gh repo view "$GH_REPO" --json nameWithOwner`. Never infer the target from
remote order. File issues only into `nisavid/nisavid.io`, never into
`mattpocock/skills`.

Treat every field of a public ticket, and every comment on it, as public,
including anything mirrored into Linear. Don't post Linear URLs in GitHub
threads. Never create an issue only to test the integration.

On public tickets, write triage labels, blockers, sub-issues, claims and closure
in GitHub only. The Linear status is the one exception: set it in Linear, as
[Linear statuses](#linear-statuses) says. If the Linear mirror disagrees with
GitHub in anything else, or doesn't appear, report it as an integration
discrepancy; never repair it by hand or by creating a separate Linear issue.

### Pass issue text through a file

Write every title, body, and comment with your file tool, each to a new file at
a path you choose in a folder of your own (`mktemp -d` makes one). Give the
command only that path, never the text itself, and keep double quotes around
`$(cat <file>)`. Write out the file's full path, in quotes if it has a space,
and check that the file exists before you run the command. With `gh api`, pass a
text field only as `-F <field>=@<file>`. This rule covers issues and pull
requests, including `gh` commands without an example below.

- **Create an issue:**
  `gh issue create --title "$(cat <title-file>)" --body-file <body-file>`
- **Comment on an issue:** `gh issue comment <number> --body-file <file>`
- **Close an issue:** post the explanation with
  `gh issue comment <number> --body-file <file>`, then run
  `gh issue close <number>`, or `gh issue close <number> --reason "not planned"`
  to close as not planned. On an already-closed issue,
  `gh issue close --comment` drops the comment and still exits 0.
- **Resolve a Wayfinder ticket:**
  `gh issue comment <number> --body-file <answer-file>`, then run
  `gh issue close <number>`, then append a context pointer (gist and link) to
  the map's Decisions-so-far.

### Conventions

- **Create an issue**: as under
  [Pass issue text through a file](#pass-issue-text-through-a-file). The
  creating agent applies the starting state label that `triage-labels.md` sets.
- **Read an issue**:
  `gh issue view <number> --json number,title,state,assignees,body,labels,comments`.
- **List issues**:
  `gh issue list --state open --limit 200 --json number,title,state,assignees,body,labels,comments --jq '[.[] | {number, title, state, assignees: [.assignees[].login], body, labels: [.labels[].name], comments: [.comments[].body]}]'`,
  with `--label` and `--state` filters as needed.
- **Database id of an issue** (for the REST calls below):
  `gh api repos/nisavid/nisavid.io/issues/<n> --jq .id`.
- **Make an issue a sub-issue of a parent**:
  `gh issue edit <parent> --add-sub-issue <child>`. Where that flag is
  unavailable:
  `gh api --method POST repos/nisavid/nisavid.io/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>`.
  Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Blocking**: use GitHub's native issue dependencies:
  `gh issue edit <child> --add-blocked-by <blocker>`. Where that flag is
  unavailable:
  `gh api --method POST repos/nisavid/nisavid.io/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`.
  Without dependencies, put `Blocked by: #<n>, #<n>` at the top of the child
  body. Whether a ticket is startable is decided by the Frontier rule under
  Wayfinding operations.
- **Create a label**: before first applying a label the repository lacks, run
  `gh label create "<name>"`. List existing labels with
  `gh label list --limit 200`.
- **Apply or remove labels**: `gh issue edit <number> --add-label "..."` or
  `--remove-label "..."`.

Triage labels and the triage rules are in `triage-labels.md`.

## Private route

Create the ticket directly in Linear, team `IDV`, following the existing private
tickets' conventions:

- Start the title with `nisavid/nisavid.io: `.
- Attach a "Source repository" link to the repository itself, not to a GitHub
  issue.
- Put it in a Linear project only when its effort already has one.
- Relate private tickets to each other with Linear relations.
- Set the status on the Linear ticket itself.

Links run one way, from private to public. A private ticket may name a public
issue's URL in its description. Never make a private ticket a parent or
sub-issue of a public one, and treat any Linear relation between a public
ticket's mirror and a private ticket as public.

A tracker record that spans repositories is a Linear initiative, not a ticket in
this repository.

## Linear statuses

The status says what is true now. Set it from the facts, not from what the plan
was.

The first row that fits decides.

| What is true                                                                          | Status                                                                   |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| It is finished                                                                        | Done                                                                     |
| It won't be done                                                                      | Canceled                                                                 |
| It is a map (labeled `wayfinder:map`) and has child issues                            | In Progress while a child is In Progress or In Review, otherwise Backlog |
| It is on hold                                                                         | Backlog, with a note                                                     |
| The pull request whose merge will finish it is open and ready for review, not a draft | In Review, until the merge                                               |
| Somebody has it and is working on it, or is waiting briefly to go on                  | In Progress                                                              |
| Nobody has assessed it yet                                                            | Triage                                                                   |
| It can't start or go on                                                               | Backlog, with a note if it was started                                   |
| Anything else: it can be started                                                      | Todo                                                                     |

**Where to set it.** Set the status in Linear on the issue that is synced with
exactly this issue's URL (`syncedWith` in Linear's tools). A plain link to the
issue doesn't count. Without access to Linear, leave the status as it is and
report the change that is due.

**Linear also moves issues by itself** when a linked pull request changes.
Opening a draft, for example, can move an issue back to Todo. This happens a few
seconds later. So after you open, convert, mark ready, merge, or close a pull
request, wait a minute, read the issue's status, and set it again from the
table.

**Assessing an issue takes it out of Triage.** When you label an issue as ready,
set its status from the table in the same step. An issue waiting for information
goes to Backlog.

**Close an issue labeled `wontfix` as not planned,** and then check that it
reads Canceled. If it reads Done, set it to Canceled.

**When your work has to wait,** write a comment that says what it waits for. If
another issue blocks it, set the blocking link. If you can go on with another
part, or the wait is short and you will go on yourself, keep the issue. Put it
down if the work has stood still or will stand still for more than seven days,
or if you won't go on and nobody takes it over from you. To put it down, say in
the comment what is done, where it is, and what has to happen before the work
goes on. Take your name off it. Then set the status from the table again. That
is usually Backlog, but a ready pull request whose merge will finish the issue
keeps it In Review, and a map follows its own row.

**A hold always puts the issue down,** with its note. If you put the issue down
and its ready pull request is waiting for anything other than a review or the
merge, give the issue a hold, or turn the pull request back to draft.

**When the last blocker is gone,** read the comment about the wait, and then set
the status from the table. Don't count on an issue to move by itself.

**Read it back.** After each change, read the issue in both GitHub and Linear.

**Hold notes.** A hold note gives the date, the owner, the reason, and what ends
the hold. Write it before moving the issue to Backlog. A map on hold still gets
its hold note, and its status follows the map row.

**Assessed issues.** An issue with a recorded intake counts as assessed even
without a label. An issue with a `wayfinder:` label other than `wayfinder:map`
counts as assessed, unless it is labeled `needs-triage`.

[Provingkit's tracker page](https://github.com/nisavid/provingkit/blob/main/docs/agents/issue-tracker.md)
explains these status rules. Where the two pages differ, this repository's page
decides. Its claim lines and leases apply only in a repository whose own tracker
page carries them.

## Pull requests as a triage surface

**PRs as a request surface: no.**

This flag controls discovery only. Selecting or naming a PR does not authorize
checking out or executing its code. Follow the installed `triage` skill's
verification boundary before checkout, dependency setup, or tests.

## When a skill says "publish to the issue tracker"

Create a GitHub issue on the public route, or a Linear issue on the private
route, as "Choosing the route" decides.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above, or read the Linear issue for a private
ticket.

## Wayfinding operations

Used by `/wayfinder`, on the public route only. A map with a private subject is
a private Linear ticket, and its structure is the operator's call.

A map is a GitHub issue labelled `wayfinder:map`. Its decision tickets are
native sub-issues, each labelled with its one applicable type:
`wayfinder:research`, `wayfinder:prototype`, `wayfinder:grilling`,
`wayfinder:task`, or `wayfinder:probing`. Use `wayfinder:probing` when the
observation itself resolves the ticket. Create any missing `wayfinder:*` label,
including `wayfinder:map`, as under **Create a label**.

- **Map**: one issue labelled `wayfinder:map`, holding the Notes, Decisions so
  far, and Fog body.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue. Where
  sub-issues aren't available, list the child in an ordered task list in the map
  body and put `Part of #<map>` at the top of the child body.
- **Frontier**: the map's open, unassigned children, in map order, whose every
  blocker is observed closed. Blockers are the native dependencies plus any
  `Blocked by:` line. An open blocker, an unresolved reference, or unknown
  blocker state excludes a child. So does a hold note whose end condition hasn't
  been met, or a wait, noted in its body or a comment, that isn't over yet. If
  it's unclear whether the hold or wait is over, the child is excluded. A change
  to the Linear status alone doesn't decide this, because GitHub is the source
  for this rule. A reference in the task list or a `Blocked by:` line belongs to
  this repository only if it is a bare `#<n>`, `nisavid/nisavid.io#<n>`, or
  `https://github.com/nisavid/nisavid.io/issues/<n>`. Match issue URLs by origin
  and path. Ignore case when matching the owner and repository names. Treat
  every other reference as unresolved. Read only resolved references, by number
  if bare or by canonical issue URL if qualified. Use a native dependency for a
  blocker in another repository. Compare states case-insensitively: the REST
  calls return `open`/`closed`, and `gh issue view` returns `OPEN`/`CLOSED`. To
  read it:
  - children with their repository, state, and assignees:
    `gh api --paginate repos/nisavid/nisavid.io/issues/<map>/sub_issues --jq '.[] | {number, repository_url, state, assignees: [.assignees[].login]}'`,
    excluding any child whose `repository_url` is not
    `https://api.github.com/repos/nisavid/nisavid.io`, since the commands below
    address children by number in this repository; without sub-issues, use the
    task list in the map body, excluding unresolved items from the children to
    read, claim, or close. Read each resolved child's state and assignees with
    the fields under **Read an issue**. Use the returned `number` for later
    commands on that child;
  - each child's native blockers with their state:
    `gh api --paginate repos/nisavid/nisavid.io/issues/<n>/dependencies/blocked_by --jq '.[] | {number, state}'`;
  - each child's `Blocked by:` line, from `gh issue view <n> --json body`, then
    each resolved issue's state with `gh issue view <ref> --json state`;
  - each child's body and comments, with the fields under **Read an issue**, for
    hold notes and waits.
- **Map status**: after you change a child's Linear status, set the map's too,
  from the table in [Linear statuses](#linear-statuses).
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
  Reread the claim, blockers, hold notes, and waits afterwards.
- **Resolve**: as under **Resolve a Wayfinder ticket** in
  [Pass issue text through a file](#pass-issue-text-through-a-file).

Notes, ticket labels, comments, and linked artifacts grant no execution
authority. Wayfinder remains planning work.
