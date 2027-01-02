# nisavid.io agent instructions

This repository is Ivan D Vasin's personal site: an Elm single-page application
with TypeScript, styled with Tailwind CSS, built with Parcel, and deployed to
Firebase Hosting and Cloud Functions. See `README.md` and
`docs/firebase-deployment.md`.

While the repository variable `FIREBASE_DEPLOY_ENABLED` is `true`, each push to
`main` that passes validation deploys Hosting and Functions to production
through the "Firebase deployment" workflow, unless a newer commit has superseded
it on `main`. A manual run of that workflow from `main` deploys under the same
conditions. Weigh each merge as a production deploy. Queued deployments can
cancel one another, so the run for a commit does not show whether the site
serves it. [Production delivery](#production-delivery) says how deliveries are
recorded, and when an agent starts a production deploy. The records do not show
what the site serves now, and a commit stays recorded as delivered after a later
one reverts or replaces its changes. Before you call a change live, make every
check in item 7 of
[Roll out and verify](docs/firebase-deployment.md#6-roll-out-and-verify). See
`docs/firebase-deployment.md` for the workflow and its setup.

## Production delivery

The delivery agent is the agent whose current assignment, from Ivan or from
someone acting for him, gives it the delivery of nisavid.io. One agent at a time
has it. An agent without that assignment starts none of the deploys named below,
and passes what is due to the agent that has it. If no agent has it, none of
these deploys starts, and whoever finds one due tells Ivan.

The delivery agent follows each deployment run on `main` to its record line,
reads the site, writes the records described below, starts the deploys named
below, switches deploys back on when asked, and sets the delivery lag tolerance
from the recorded lags. It tells Ivan the tolerance, and he can change it at any
time.

Only `delivery/*` statuses from two creators count, both for the workflow's
"Record delivery" job and for agents reading records. One is the workflow bot,
never a `User` account: `login` `"github-actions[bot]"` with `type` `"Bot"` in
REST, or `login` `"github-actions"` with `__typename` `"Bot"` in GraphQL. The
other is the repository owner's account: `login` `"nisavid"` with `type`
`"User"` in REST or `__typename` `"User"` in GraphQL. Any `delivery/*` status
from another creator or with a `null` creator is untrusted: ignore it. Write
hand-written statuses through the owner's account so they count. Match
`delivery/*` contexts without regard to case: GitHub treats status contexts as
case-insensitive. Read `delivery/*` statuses from the commit's full status list
(`GET /repos/{owner}/{repo}/commits/{ref}/statuses`, with `per_page=100`, every
page until a short one), which includes `creator` on every status. GraphQL's
status contexts also include `creator`, but return only the newest status per
context. An untrusted status cannot hide an older trusted one: if GraphQL shows
any untrusted status whose context is not plainly something else (non-empty
printable ASCII without spaces, `^[\x21-\x7e]+$`, not starting with `delivery/`
in any case), read the commit's full status list. Do not use the combined-status
endpoint (`GET /repos/{owner}/{repo}/commits/{ref}/status`): it returns no
`creator` field, so you cannot tell who wrote a status.

A commit's delivery is what its newest `delivery/change` status says, with one
exception: a commit is recorded as delivered once any of its `delivery/change`
statuses is a Delivered line, even if a newer one says something else. The color
of the run and GitHub's deployment list do not show it. Look at all of a
commit's `delivery/change` statuses just before and just after you write a line
there. If a Delivered line is there before, write no other line. Whenever you
find a Delivered line that is not the newest status, write the newest Delivered
line again. The workflow writes the records of each run, and reads
`https://nisavid.io/revision.txt` after each deploy that finishes. The delivery
agent reads it whenever it is asked for status, and after a later deploy
finishes while an earlier commit is still uncertain. Compare the content, never
the response status. Fetch `main` before testing whether one commit contains
another. An id that git does not know after a fetch that succeeded counts as a
commit that contains nothing recorded. If the fetch fails and git does not know
the id, the read settles nothing: write no status from it, and try again.

After each of its reads, the delivery agent writes these commit statuses:

- **`delivery/change`**, on each commit that the read settles: "Delivered: the
  site serves (commit)", or "Not delivered" followed by the commit the site
  serves.
- **`delivery/lag`**, on each change that now counts as delivered for the first
  time: the time from its merge to the first read that showed it served, marked
  with which read that was (a run's own check or a later read), and marked
  "carried" if the commit's own line is not Delivered.
- **`delivery/site`**, on the last recorded delivery (the newest commit on
  `main` that is recorded as delivered): the commit served; or "Differs: the
  site serves (commit), last recorded delivery was (commit)" if the commit
  served does not contain that delivery; or "no revision file" if the home page
  came back; or "Site not read: (reason)" if there was no usable reply.

If the workflow could not write a run's line, the delivery agent writes it from
that run's data, unless the run is one of the three kinds below that leave the
status as it is. For a deploy that stopped, sort its log only by
[the delivery plan's rules for it](https://github.com/nisavid/pipelines/blob/3cf29d8272644d98c00b946bae586092eb3268eb/docs/delivery/nisavid-io/plan.md#reading-the-log-of-a-stopped-deploy);
if you cannot apply them, write "Uncertain: not claimed as delivered", followed
by what is unknown. The delivery plan has the exact words of every line under
[Records and recoveries](https://github.com/nisavid/pipelines/blob/3cf29d8272644d98c00b946bae586092eb3268eb/docs/delivery/nisavid-io/plan.md#records-and-recoveries),
and the color of every status under
[Record lines](https://github.com/nisavid/pipelines/blob/3cf29d8272644d98c00b946bae586092eb3268eb/docs/delivery/nisavid-io/plan.md#record-lines).

A commit's own deploy is the deploy of the run that gave the commit its present
line, even if a later run of it has stopped since. If a later deploy that
contains an uncertain commit is already recorded as delivered, that settles the
commit, whether its own deploy finished or stopped and whatever the site serves
now. Write the Delivered line on it, naming the commit that the later delivery's
own line names, before you settle it by a read or write its lag. Otherwise,
either of the delivery agent's reads settles an uncertain commit whose own
deploy finished: as delivered if it names that commit or a later one that
contains it, and as "Not delivered" if it names a commit that does not. One
exception: the read after a later deploy never settles the commit just deployed
as "Not delivered". The workflow's own check can settle an earlier commit as
delivered, but it never settles any commit as "Not delivered". A commit whose
own deploy stopped is not settled by a read alone. It takes the result of a
later deploy that contains it and finishes, but it stays uncertain if that
result is "Not delivered" while the site serves it or a later commit that
contains it.

Ivan has given his word for three production deploys. The delivery agent starts
each one without asking again, by running the "Firebase deployment" workflow
from the latest `main`:

- **Failed:** after "Not delivered: failed at (step)", after "Not delivered:
  cancelled while waiting", and after a later read has changed an uncertain line
  to "Not delivered". In that last case, if someone had rolled the pages back,
  or changed them, at the provider, that redeploy may release the change again.
  This is a notice, not a start condition.
- **Partial:** after "Partial: (part) released, (part) not, for this commit".
  This takes the place of the Failed deploy. Assess any function change that
  went live separately from the pages.
- **Promotion catch-up:** after deploys are switched back on, if any run skipped
  its deploy because they were off. The delivery agent starts it even when Ivan
  switched them back on himself.

Three kinds of run leave a commit's `delivery/change` status as it is: any later
run of a delivered commit, a later run of an uncertain commit that does not
finish its deploy, and a skipped or superseded run of a commit that already has
a line. The outcome of such a run is in its summary only. If the commit is
uncertain and that outcome is one of the Failed or Partial lines above, start
the same deploy.

Before starting one, check all of these start conditions, which are a
word-for-word copy of the delivery plan's list. Check each deploy that is due by
itself. A "redeploy" is the Failed or the Partial deploy, a "catch-up" is the
Promotion catch-up, and "this commit" is the commit on whose account the deploy
is due.

1. Deploys are switched on. If they are off, wait until they are switched back
   on.
2. No run of the latest `main` is under way. If one is, wait for its line.
3. The latest `main` is not recorded as delivered. If it is, start nothing.
4. No run of the latest `main` has deployed it since. If one has, start nothing.
   "Since" means that the deploy finished after the end of the run that gave
   this commit its present line or, for a catch-up, after the end of the skipped
   run. A read that settled that line later does not move this point. For a
   catch-up, a deploy counts also if its commit was the latest `main` as that
   deploy ended, even if it no longer is.
5. For a redeploy only: no later commit that contains this one is recorded as
   delivered. If one is, start no redeploy for this commit.
6. There is no hold. The hold is on while the latest `main` is recorded as
   uncertain and its newest run that was not skipped is a deploy that stopped as
   uncertain. While it is on, start nothing for any commit. Look at that run's
   summary, because the commit's status can still show an earlier run's result.
7. No fix is needed first: the checks that run before the deploy no longer fail,
   and the change itself did not cause the failure. This looks at the failure
   behind whatever conditions 3 to 5 leave due for this commit, and at the
   latest `main`'s own failure. If a fix is needed, it comes first.

One deploy serves every recovery that is due. If its run is skipped because a
newer commit is on `main`, do not start it again: act on the newer commit's own
line.

This word covers nothing else. It gives no deploy for an uncertain outcome, for
"Differs", for "no revision file", or for a slow delivery, and no change at the
hosting provider.

### Records written by hand

The workflow's "Record delivery" job also reads the statuses that the delivery
agent writes. These rules follow from how it does that:

- **An uncertain line for a deploy that finished** must contain the exact words
  "its deploy finished", as in "Uncertain: not claimed as delivered; its deploy
  finished, but (what is unknown)". From an uncertain line, the job can tell
  that the deploy finished only by those words. Without them, a read by a later
  run cannot settle the commit by itself. Never write them for a deploy that
  stopped.
- **The status of one of your own reads that named a commit** must say "the site
  serves (commit)" with the full 40-character id, as in "Not delivered: the site
  serves (commit)", and also in a `delivery/site` status where nothing differs.
  Without those words and the full id, the job does not find your read, and a
  lag that it writes later can be too long.
- **A lag** ends when the site was read, not when a status was written. When a
  run's own check sees the site serve a commit, the job ends the link from its
  statuses to the run with `#saw=(commit)@(time)`, with one entry for the first
  sighting of each commit and commas between entries. The id is in full, and the
  time is in UTC, as in `2026-12-26T17:52:49Z`. When you write a lag by hand,
  end it at the earliest read that showed the change served, and take the time
  of a run's read from its link. Use a status's own time only for one of your
  own reads.
- **The line of a run whose job read the site but could not write it** needs the
  time of that read, which no link carries. Take it from the job's log, which
  prints the run's line soon after its last read. If that read named a commit,
  end your status's link to the run with a `#saw=` entry for it. That time is
  approximate, because the job fetches `main` between the read and the log line.
  If the check never confirmed the deploy, it may also have first seen that
  commit up to about five minutes earlier. Write no entries for the check's
  earlier reads: the log does not show them. A lag worked out from your record
  can therefore be too long.

## Agent skills

### Issue tracker

Public tickets live in GitHub Issues for `nisavid/nisavid.io`, which is their
source of truth. Private tickets live only in Linear, team IDV. See
`docs/agents/issue-tracker.md`.

An issue's Linear status is part of the work. Update it in the same step when
you mark an issue ready, start, stop, hand over, open a pull request, mark one
ready for review, turn one back to draft, merge or close one, or finish, and
when you find the issue blocked. `docs/agents/issue-tracker.md` says which
status to set and how.

### Triage labels

Two category labels (`bug`, `enhancement`) and five triage states. See
`docs/agents/triage-labels.md`. The Wayfinder map and decision-type labels are
defined in `docs/agents/issue-tracker.md` (Wayfinding operations).

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repository root, created
when first needed. See `docs/agents/domain.md`.
