# Monid room-stage coverage (generated)

> Generated from `backrooms/catalogue/bull-atlas.v1.json` (version 1) by `agents/backroom-runtime/scripts/generate-monid-coverage.mjs`. Do not edit by hand; regenerate instead.

## Summary

| Population | Count | Meaning |
| --- | ---: | --- |
| Authored Backroom blueprints | 100 | Definitions, not installed rooms |
| Ordered workflow stages | 325 | All stage requirements must be mapped |
| Non-text evidence stages | 118 | 98 record, 18 image and 2 video requirements; not proof of automation or human-only work |
| Directed peer exchanges | 101 | Source-to-target return obligations, not an undirected pair count |

## Sample room-stage coverage row

Room `FIELDNOTE-26` — "Bring two clashing accounts of why your town's last bus route disappeared." — has 3 ordered stages. Availability is `unavailable` under the default Monid profile: a new room receives the default interface with no active provider credentials or budget, and truthfully reports unavailable capabilities until a qualified route is enabled for it.

| Room | Stage | Contributor | Evidence | Contribution | Required effects | Availability |
| --- | --- | --- | --- | --- | --- | --- |
| FIELDNOTE-26 | step-01 | agent | record | required | read, artifact | unavailable |
| FIELDNOTE-26 | step-02 | agent | record | required | read, artifact | unavailable |
| FIELDNOTE-26 | step-03 | human | text | human-supplied | read | unavailable |

## Notes

- Stage requirements bind to the room definition hash, the workflow/stage revision and the reviewer; a stage with a human contributor is a `human-supplied` contribution, not an automation claim.
- An exchange target is a return obligation to a peer room under the existing child-scope and review contract; credentials, entire private context and unrestricted grants never travel with the contribution.
- A catalog entry, role name or room template alone never makes a route executable: only a qualified route plus an enabled room binding can.
