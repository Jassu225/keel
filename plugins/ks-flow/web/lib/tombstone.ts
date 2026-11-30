// lib/tombstone.ts — the board's twin of src/lib/person-rows.ts's readers (docs/ks-flow-links-spec.md
// sections 33 and 37): a person's delete of a reminder (a note, a reminder, a pause row's unpause)
// keeps the row, with the field `deletedAt` at the time of the delete, so a merge carries the delete to
// every copy. A row is visible iff it has a set time (`fieldAt.setAt`) and no delete at or after it;
// readers see `view(row)` (the visible row with its valid fields) and skip the rest (`isDeleted` is
// `!visible`, `liveRows` the views of the visible rows). The rules live with the other field rules in
// lib/personRows.ts.
export { isDeleted, liveRows, validFields, view, visible } from './personRows';
