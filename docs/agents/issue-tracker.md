# Issue tracker: GitHub

Issues and specs for `xueheyezi/whalelife-plugin-whale-song` live as GitHub issues. Run `gh` from the repository root.

## Conventions

- Create: `gh issue create --title "..." --body "..."`
- Read: `gh issue view <number> --json number,title,body,labels,comments`
- List: `gh issue list --state open --json number,title,body,labels,comments`
- Comment: `gh issue comment <number> --body "..."`
- Label: `gh issue edit <number> --add-label "..."` or `--remove-label "..."`
- Close: comment with the reason, then run `gh issue close <number>`
- Sub-issues: use `gh issue create --parent <parent>` or `gh issue edit <parent> --add-sub-issue <child>`; on older `gh`, put `Part of #<parent>` at the top of the child body.
- Blocking: use native issue dependencies when available; otherwise put `Blocked by: #<n>` at the top of the child body.
- A ticket is unblocked when every blocker is closed.

## Pull requests as a triage surface

**PRs as a request surface: no.**

## Skill operations

- Publish to the issue tracker: create a GitHub issue.
- Fetch a ticket: read the GitHub issue.

## Wayfinding

- Map: one issue labelled `wayfinder:map`.
- Child: a sub-issue with a `wayfinder:<type>` label and `Part of #<map>` when needed.
- Frontier: the first open, unassigned, unblocked child in map order.
- Claim: `gh issue edit <n> --add-assignee @me`.
- Resolve: comment with the answer, close the issue, then add a pointer under the map's `## Decisions so far`.
