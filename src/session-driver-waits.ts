/**
 * Whether the end of an agent's message says, without a question mark, that the agent waits for the owner or
 * asks for direction (docs/session-driver.md, section 4.3). A fixed list of English forms. In each the agent
 * waits or the owner is addressed: "the helper can wait for the reply" is a report about code. Pure.
 */

/** What only a person gives. */
const FROM_A_PERSON = 'approval|confirmation|review|feedback|instructions?|sign-?off|go[- ]ahead|decision|direction|guidance'
/** Also what a program can wait for. */
const FROM_ANYBODY = `${FROM_A_PERSON}|answer|input|reply|ok|okay|call`
/** "The review run", "the review to finish": a machine, not the owner. */
const NO_PERSON = '(?![ -](?:run|bot|tool|round|job|check|gate|agent|script|step|to (?:finish|complete|end|run|pass))s?\\b)'
const oneOf = (nouns: string): string => `(?:(?:the|an?|your|any|some|final|explicit|further|more) ){0,3}(?:${nouns})\\b${NO_PERSON}`

/** Where a sentence begins, or what a label says, with a few words that may come first. */
const START = `(?:^[ \\t>#*_-]*|[.!?;:][*_"')]* +)(?:(?:status:|still|now|currently|so|then|just|and|but),? ){0,2}`
const AGENT = "\\b(?:i|we)(?:'m|'re|'ll|'d| am| are| will| would| must| can| should| have to| need to)?(?: (?:now|still|just|only|then|be)){0,2} "
/** What the agent itself moves on: "the PR stays a draft until you approve". */
const OWN_WORK = '\\b(?:the|this|my) (?:pr|pull request|merge|branch|push|change|commit|work|step|draft)\\b|\\b(?:pr|pull request) ?#?\\d'
const WAITING = '(?:waiting (?:for|on)|awaiting)'
const MACHINE = '(?:(?!your?\\b)[\\w-]+ ){0,3}(?:ci|builds?|checks?|jobs?|deploy(?:ment)?s?|timers?|tests?|pipelines?|gates?)\\b'
/** Before an imperative to the owner; "the log would tell me which" is none. */
const TO_OWNER = `(?:${START}|[,\\u2013\\u2014-] |\\b(?:please|just|and|then|so|or|you can|you could) )`

const WAITING_OWNER_RE = new RegExp(
  [
    '\\b(?:waiting (?:for|on)|awaiting) your\\b',
    '\\bneeds? your (?:approval|decision|confirmation|go-ahead|input|answer)\\b',
    "(?:\\bis|'s) (?:your call|up to you)\\b",
    '\\bonce you (?:approve|confirm|decide)\\b',
    '\\bplease (?:confirm|approve|decide|advise)\\b',
    `(?:${START}|${AGENT})${WAITING} (?:you\\b|${oneOf(FROM_ANYBODY)})`,
    `${AGENT}(?:wait (?:for|on)|await) (?:you\\b|${oneOf(FROM_ANYBODY)})`,
    `, (?:and |still |now )?${WAITING} ${oneOf(FROM_A_PERSON)}`,
    // Not "review": a pull request that awaits one asks nothing of the owner.
    `(?:${OWN_WORK})[^.?!\\n]{0,60}\\b${WAITING} ${oneOf('approval|confirmation|sign-?off|go[- ]ahead|decision')}`,
    `(?:\\b(?:i|we)\\b|${OWN_WORK}|${START}(?:nothing|no|not|on hold|holding|waiting|paused|stopped|standing)\\b)[^.?!\\n]{0,120}\\buntil you(?:'ve| have)? (?:confirm|decide|answer|repl(?:y|ied)|approve|sa(?:y|id)|tell|told|cho(?:ose|sen)|pick)`,
    `(?:${AGENT}hold(?:ing)?|${START}holding) off\\b[^.?!\\n]{0,80}\\buntil (?:(?=[^.?!\\n]*\\byou)|(?!${MACHINE}))`,
    // "Let me know if you want me to push" is an offer.
    `${TO_OWNER}(?:tell me|let me know) (?:${[
      'which|what you|how you|(?:how|what|where|when|who) to|if i should',
      "(?:whether|if)(?= you(?:'d| would)? (?:like|want)\\b)(?! you(?:(?:'d| would) like| want) me to)|whether(?! you(?:(?:'d| would) like| want) me to)",
      "and i(?:'ll| will)|your (?:preference|decision|choice)"
    ].join('|')})\\b`,
    `\\b(?:i|we)(?: still| just| now)? need (?:an?|your) (?:${FROM_ANYBODY})\\b${NO_PERSON}`,
    `\\b(?:i|we)(?:'d| would) like your (?:${FROM_ANYBODY})\\b`,
    `(?:${START}|[,\\u2013\\u2014-] )(?:your call|up to you)\\b`,
    '\\bready\\b[^.?!\\n]{0,60}\\bwhen(?:ever)? you are\\b'
  ].join('|'),
  'im'
)

/** `tail`: the end of a message, with typographic apostrophes made plain. */
export const waitsForOwner = (tail: string): boolean => WAITING_OWNER_RE.test(tail)
