export type BugSummary = { symptom: string; context?: string; rootCause?: string };
export type FixMechanism = { family: string; mechanism: string };

const asyncWork = /\b(?:requests?|fetch(?:es)?|load(?:er|s)?|reloads?|refresh(?:es)?|jobs?|tasks?|promises?|invocations?|deliver(?:y|ies))\b/i;
const asyncDuplicate = /\b(?:duplicate[ds]?|overlapping|overlap|redundant|coalesc\w*|deduplicat\w*|more than one|(?:every|each) (?:\w+ ){0,3}(?:read|call|caller|request)|multiple (?:loader |background )?(?:calls|loads|fetches|reloads|refreshes|requests))\b/i;
const asyncInvalidation = /\b(?:invalidat\w*|clear(?:ed|ing)?|reset|expir\w*|supersed\w*|cancel\w*|generation|epoch)\b/i;
const asyncLate = /\b(?:in[- ]flight|pending|earlier|older|old|afterwards|(?:original|previous) (?:request|load)|stale|obsolete|late|complet\w*|settl\w*)\b/i;
const asyncApplied = /\b(?:repopulat\w*|overwrit\w*|publish\w*|writ(?:e|es|ing|ten)|stor(?:e|es|ing|ed)|commit\w*|appl(?:y|ies|ied|ying)|updat(?:e|es|ing|ed)|visible again)\b/i;

const domainTaxonomy: Array<{ family: string; mechanism: string; pattern: RegExp }> = [
  { family: "auth-session", mechanism: "authorization-bypass", pattern: /\b(?:authori[sz]ation bypass|(?:missing|no|without|skips?|omits?|lacks?) (?:an? |its )?(?:rbac|role|scope|tenant|permission|write)(?: check| validation)?|(?:rbac|role|scope|tenant|permission) check|access control|cross[- ]tenant|unauthori[sz]ed access)\b/i },
  { family: "auth-session", mechanism: "csrf-cookie", pattern: /\b(?:csrf|cross[- ]site request forgery|same ?site|samesite|secure cookie|cookie policy|cookie rejection|cookie rejected)\b/i },
  { family: "auth-session", mechanism: "expired-session", pattern: /\b(?:expired|stale|invalid|refresh(?:ed|ing|al)?)\b.{0,80}\b(?:session|token|credential|jwt)\b|\b(?:session|token|credential|jwt)\b.{0,80}\b(?:expired|stale|refresh(?:ed|ing|al)?)\b/i },
  { family: "db-transaction", mechanism: "deadlock-serialization", pattern: /\b(?:deadlock|seriali[sz]ation failur\w*|seriali[sz]ation error|transaction conflict|retry transaction|transaction retry)\b/i },
  { family: "db-transaction", mechanism: "connection-pool-leak", pattern: /\b(?:connection|client|pool)\b.{0,60}\b(?:leak|unreleased|not (?:returned|released|closed)|exhaust(?:ed|ion))\b|\b(?:pool exhaustion|connection leak|leaked connection)\b/i },
  { family: "db-transaction", mechanism: "query-n-plus-one", pattern: /\b(?:n\s*\+\s*1|n-plus-one|too many queries|query per (?:row|item|record)|missing batching|unbatched queries)\b/i },
  { family: "db-transaction", mechanism: "transaction-atomicity", pattern: /\b(?:atomic rollback|partial (?:write|order|update)|(?:outside|escaped) (?:a |its |the )?(?:single )?(?:database )?transaction|leaves? .{0,40}committed)\b/i },
  { family: "resource-lifecycle", mechanism: "use-after-close", pattern: /\b(?:use after close|(?:after|while) (?:the |its )?(?:stream|socket|client|handle|connection).{0,35}(?:was |has (?:already )?)?closed|write to closed|read from closed|closed (?:stream|socket|client|handle)|(?:stream|socket|handle|connection) (?:reports? )?closed while .{0,30}writ(?:e|es|ing))\b/i },
  { family: "resource-lifecycle", mechanism: "handle-listener-leak", pattern: /\b(?:event listeners?|listeners?|timers?|(?:file |open )?descriptors?|handles?)\b.{0,80}\b(?:leak|not (?:removed|cleared|closed)|unreleased|unclosed|accumulat\w*|pile up)\b|\b(?:leak\w*|accumulat\w*|pile up)\b.{0,80}\b(?:event listeners?|listeners?|timers?|(?:file |open )?descriptors?|handles?)\b/i },
  { family: "serialization-parsing", mechanism: "timezone-date-drift", pattern: /\b(?:timezone|time zone|utc|dst|daylight saving|local time|date parsing|date drift|off[- ]by[- ]one date)\b/i },
  { family: "serialization-parsing", mechanism: "encoding-escaping", pattern: /\b(?:utf[- ]?8|encoding|character set|csv|json|url)\b.{0,80}\b(?:escap\w*|truncat\w*|corrupt\w*|encoding|decod\w*)\b|\b(?:escap\w*|truncat\w*|corrupt\w*)\b.{0,80}\b(?:utf[- ]?8|encoding|csv|json|url)\b/i },
  { family: "build-config", mechanism: "module-resolution", pattern: /\b(?:esm|cjs|commonjs|module resolution|import\/export|import or export|module not found|cannot find module)\b/i },
  { family: "build-config", mechanism: "env-path-config", pattern: /\b(?:environment variable|env var|missing env|working directory|cwd|path normalization|relative path|configuration path)\b/i },
];

const cancelledWorkPattern = /\b(?:pre[- ]?abort\w*|already[- ]?abort\w*|abort signal|aborted signal|cancel(?:led|ed|ation)?|cancell?ation)\b.{0,100}\b(?:callback|task|work|enqueue|execution|run|reject|start|invok\w*)\b|\b(?:callback|task|work)\b.{0,100}\b(?:pre[- ]?abort\w*|already[- ]?abort\w*|cancel(?:led|ed|ation)?|cancell?ation)\b/i;

function classifyAsync(text: string): FixMechanism | undefined {
  if (cancelledWorkPattern.test(text) && !asyncApplied.test(text)) {
    return { family: "async-concurrency", mechanism: "cancelled-work" };
  }
  if (!asyncWork.test(text)) return undefined;
  const repeatedWork = asyncDuplicate.test(text);
  const obsoleteCompletion = (asyncInvalidation.test(text) && asyncLate.test(text) && asyncApplied.test(text)) ||
    /\b(?:stale|obsolete|late|superseded)\b.{0,80}\b(?:complet\w*|result|response|promise|request)\b/i.test(text);
  if (repeatedWork && obsoleteCompletion) return undefined;
  if (repeatedWork) return { family: "async-concurrency", mechanism: "repeated-work" };
  if (obsoleteCompletion) return { family: "async-concurrency", mechanism: "obsolete-completion" };
  return undefined;
}

export function classifyTextMechanism(text: string): FixMechanism | undefined {
  const domainMatch = domainTaxonomy.find(entry => entry.pattern.test(text));
  if (domainMatch) return { family: domainMatch.family, mechanism: domainMatch.mechanism };
  return classifyAsync(text);
}

export function classifyFixMechanism(query: BugSummary): FixMechanism | undefined {
  return classifyTextMechanism(query.symptom) ?? classifyTextMechanism([query.symptom, query.context, query.rootCause].filter(Boolean).join("\n"));
}

export function compatibleFixMechanism(query: BugSummary) {
  const mechanism = classifyFixMechanism(query);
  return (fix: BugSummary) => {
    if (mechanism === undefined) return true;
    const candidate = classifyFixMechanism(fix);
    return candidate === undefined || (candidate.family === mechanism.family && candidate.mechanism === mechanism.mechanism);
  };
}

type ResolutionSummary = BugSummary & { resolution: string };
type ResolutionPattern = {
  family: string;
  mechanism: string;
  ignoreCancelSafeguard?: boolean;
  matches: (fix: ResolutionSummary) => boolean;
};

const resolutionPatterns: ResolutionPattern[] = [
  {
    family: "async-concurrency", mechanism: "repeated-work",
    matches: fix => classifyFixMechanism({ symptom: fix.symptom, rootCause: fix.rootCause })?.mechanism === "repeated-work" &&
      /\bbackground\b/i.test(`${fix.symptom} ${fix.rootCause ?? ""}`) &&
      /\b(?:in[- ]flight|pending|unsettled)\b/i.test(fix.resolution) &&
      /\b(?:per[- ]\w+|keyed by)\b/i.test(fix.resolution) &&
      /\b(?:map|registry)\b/i.test(fix.resolution) &&
      /\b(?:finally|settles?|completion)\b/i.test(fix.resolution),
  },
  {
    family: "async-concurrency", mechanism: "cancelled-work",
    ignoreCancelSafeguard: true,
    matches: fix => classifyFixMechanism(fix)?.mechanism === "cancelled-work" &&
      /\b(?:abortsignal|abort signal|signal\.aborted)\b/i.test(fix.resolution) &&
      /\b(?:before|prior to|without)\b.{0,40}\b(?:enqueu\w*|execut\w*|start|run|callback)\b/i.test(fix.resolution),
  },
  {
    family: "db-transaction", mechanism: "connection-pool-leak",
    matches: fix => classifyFixMechanism(fix)?.mechanism === "connection-pool-leak" &&
      /\b(?:connection|client|pool)\b/i.test(fix.resolution) &&
      /\b(?:finally|dispose|cleanup|release|close)\b/i.test(fix.resolution),
  },
  {
    family: "resource-lifecycle", mechanism: "handle-listener-leak",
    matches: fix => classifyFixMechanism(fix)?.mechanism === "handle-listener-leak" &&
      /\b(?:listener|timer|handle|file descriptor)\b/i.test(fix.resolution) &&
      /\b(?:finally|dispose|cleanup|remove|clear|close)\b/i.test(fix.resolution),
  },
];

// These safeguards change work scheduling, result publication, or resource bounds.
const cancelSafeguard = /\b(?:abort(?:ed|ing)? (?:stale|late|obsolete|superseded|pending|in[- ]flight|background|the work|work|task|request)|abortcontroller|cancel\w*)\b/i;
const resolutionSafeguards = [
  /\b(?:deadlines?|time[- ]?outs?|invalidat\w*|expir\w*|generation\w*)\b/i,
  /\b(?:back[- ]?off|jitter|throttl\w*|(?:rate|concurrency|refresh)[- ]limit(?:s|ing|ed)?|limit(?:s|ing)? concurrent)\b/i,
  /\b(?:retr(?:y|ies|ying) (?:automatically|after|up to|failed)|(?:automatic|bounded|(?:max(?:imum)? )?\d+) retr(?:y|ies))\b/i,
  /\b(?:discard|drop|ignore|reject)\w* (?:\w+ ){0,3}(?:stale|late|obsolete)\b/i,
  /\b(?:idempotenc\w*|dedup(?:lication)? key|request key)\b/i,
  /\b(?:transaction isolation|advisory lock|seriali[sz]able transaction)\b/i,
  /\b(?:bounded (?:size|cache|queue|pool)|lru|ttl eviction|evict\w*)\b/i,
];

export function compareKnownResolutions(left: ResolutionSummary, right: ResolutionSummary) {
  const pattern = resolutionPatterns.find(candidate => candidate.matches(left) && candidate.matches(right));
  if (!pattern) return undefined;
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  if (normalize(left.resolution) === normalize(right.resolution)) return "equivalent";
  const safeguards = pattern.ignoreCancelSafeguard ? resolutionSafeguards : [cancelSafeguard, ...resolutionSafeguards];
  if (safeguards.some(safeguard => safeguard.test(left.resolution) || safeguard.test(right.resolution))) return "distinct";
  return "equivalent";
}
