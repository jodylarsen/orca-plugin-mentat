/**
 * Size limits of a session's record (docs/session-driver.md, section 6). The store refuses a record
 * past them and sets its file aside, so whatever builds records keeps inside the same numbers.
 */

/** Any one text in a record. */
export const MAX_TEXT = 20_000
export const MAX_RECEIPTS = 500
/** All log ends of the receipts together, so that the file stays below the store's limit. */
export const MAX_LOG_CHARS = 1_000_000
export const MAX_CRITERIA = 100
/** `file-exists` criteria of one work item, and the length of a path. */
export const MAX_FILES = 20
export const MAX_FILE_PATH = 200
/** Work items a session is remembered for after it went to another branch. */
export const MAX_PAST_WORK = 10
/** Stops of a session without a work item that its record keeps: one day of them. */
export const MAX_NO_WORK_STOPS = 200
/** Merges without all their checks that one work item keeps. */
export const MAX_UNCHECKED_MERGES = 10
/** Names of failed CI checks kept of a pull request. */
export const MAX_FAILING_NAMES = 10
