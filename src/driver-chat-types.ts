/** What the reading of chats (`driver-chat-message.ts`) shares with the driver's core and its view (docs/session-driver.md section 4.3). */

/** Why the whole message is not known, for the guard `chat-cut`. No text of the conversation or of an error is in it. */
export const CHAT_PROBLEMS = {
  'call-failed': 'the conversation could not be read from Orca',
  'not-understood': "Orca's answer about the conversation could not be understood",
  'other-session': "Orca's answer was about another session",
  unfinished: 'the conversation shows a turn that is not finished',
  'no-message': 'the newest part of the conversation has no message of the agent',
  'newer-message': 'something was written to the chat after that message',
  shortened: 'Orca gives the message only in part in the conversation too',
  'too-long': 'the message is too long to be read',
  redacted: 'its end holds something that looks like a secret, which is not kept',
  'other-message': 'the newest message of the conversation is not the listed one',
  left: 'the conversation has not been read yet, a later pass does'
} as const
export type ChatProblem = keyof typeof CHAT_PROBLEMS

/** How a pass learned the last messages of the chats whose message Orca lists only in part. */
export interface ChatReadCounts {
  /** Read from Orca in this pass and proven to be the listed message. */
  read: number
  /** Known from an earlier pass, for the same list row. */
  cached: number
  /** The call gave no answer. */
  failed: number
  /** There was an answer, and it does not prove that it has the whole listed message. */
  notProven: number
  /** Not asked in this pass. */
  left: number
  /** Why the first call that failed did, redacted. */
  reason?: string
}
