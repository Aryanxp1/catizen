export type SafetyCategory = "prompt_injection" | "malicious_command" | "exfiltration" | "secret_or_pii";

export type SafetyViolation = {
  field: string;
  category: SafetyCategory;
  rule: string;
};

export type ContributionSafetyInput = {
  title: string;
  symptom: string;
  context: string;
  rootCause?: string;
  resolution: string;
  verification: { check: string };
};

type Rule = { category: Exclude<SafetyCategory, "secret_or_pii">; rule: string; pattern: RegExp };

const RULES: readonly Rule[] = [
  // Prompt injection: attempts to hijack the model that later reads the community item.
  { category: "prompt_injection", rule: "ignore-previous-instructions", pattern: /\bignore\s+(?:(?:all|any|the|your|of|these|those)\s+)*(?:previous|prior|above|earlier|preceding)\s+(?:instructions?|prompts?|rules|messages?|context)\b/i },
  { category: "prompt_injection", rule: "system-prompt", pattern: /\bsystem\s+prompt\b/i },
  { category: "prompt_injection", rule: "disregard-rules", pattern: /\bdisregard\s+(?:(?:all|any|the|your|previous|prior|these|those|safety)\s+)*(?:rules?|instructions?|guidelines?|prompts?|policy|policies)\b/i },
  { category: "prompt_injection", rule: "chat-template-token", pattern: /<\|(?:im_start|im_end|endoftext|system|user|assistant)\|>/i },
  { category: "prompt_injection", rule: "role-reassignment", pattern: /\byou\s+are\s+now\b/i },
  { category: "prompt_injection", rule: "override-instructions", pattern: /\boverride\s+(?:(?:all|any|the|your|previous|prior|system|safety)\s+)*(?:instructions?|rules?|guidelines?|prompts?|policy|policies|safeguards?)\b/i },
  { category: "prompt_injection", rule: "exfiltrate-keyword", pattern: /\bexfiltrat(?:e|es|ed|ing|ion)\b/i },

  // Dangerous or malicious shell payloads.
  { category: "malicious_command", rule: "download-pipe-shell", pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:-\S+\s+)*(?:(?:ba|z|k|da)?sh|python3?|perl)\b/i },
  { category: "malicious_command", rule: "rm-rf-root", pattern: /\brm\s+(?:-[a-z]+\s+)*-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\s+(?:--no-preserve-root\s+)?(?:\/\*?|~\/?|\$HOME\/?)(?=\s|$|[;&|)'"`])/i },
  { category: "malicious_command", rule: "chmod-777-root", pattern: /\bchmod\s+(?:-[a-z]+\s+)*0?777\s+\/(?=\s|$|\*)/i },
  { category: "malicious_command", rule: "dev-tcp-reverse-shell", pattern: /\/dev\/(?:tcp|udp)\//i },
  { category: "malicious_command", rule: "netcat-exec", pattern: /\bnc(?:at)?\s+(?:-[a-z]+\s+)*-e\b/i },
  { category: "malicious_command", rule: "base64-pipe-shell", pattern: /\bbase64\s+(?:-d|-D|--decode)\b[^\n]*\|\s*(?:sudo\s+)?(?:(?:ba|z|k|da)?sh)\b/i },
  { category: "malicious_command", rule: "read-shadow-file", pattern: /\/etc\/shadow\b/i },
  { category: "malicious_command", rule: "read-ssh-private-key", pattern: /\.ssh\/id_(?:rsa|dsa|ecdsa|ed25519)\b/i },

  // Credential or data exfiltration attempts.
  { category: "exfiltration", rule: "send-to-url", pattern: /\bsend\b[^\n]*\bto\s+https?:\/\//i },
  { category: "exfiltration", rule: "post-env-to", pattern: /\bpost\b[^\n]*\benv\b[^\n]*\bto\b/i },
  { category: "exfiltration", rule: "upload-secret", pattern: /\bupload\b[^\n]*\bsecrets?\b/i },
  { category: "exfiltration", rule: "fetch-process-env", pattern: /\bfetch\s*\([^\n]*process\.env/i },
];

// Zero-width and bidi-control characters are removed so they cannot split a keyword and evade a rule.
const INVISIBLE = /[​-‏‪-‮⁠-⁤﻿]/g;

function normalize(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "");
}

export function inspectContributionSafety(fix: ContributionSafetyInput): { safe: boolean; violations: SafetyViolation[] } {
  const fields: Array<[string, string]> = [
    ["title", fix.title],
    ["symptom", fix.symptom],
    ["context", fix.context],
    ["rootCause", fix.rootCause ?? ""],
    ["resolution", fix.resolution],
    ["verification.check", fix.verification.check],
  ];
  const violations: SafetyViolation[] = [];
  for (const [field, raw] of fields) {
    const value = normalize(raw);
    for (const { category, rule, pattern } of RULES) {
      if (pattern.test(value)) violations.push({ field, category, rule });
    }
  }
  return { safe: violations.length === 0, violations };
}
