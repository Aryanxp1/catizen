"""GitHub Actions ingestion, secret/PII redaction, proxy labelling, and splitting."""

from catizen_ci.ingest.github import (
    GITHUB_API_BASE,
    GitHubAuthError,
    GitHubIngestor,
    IngestedRun,
    ingest_target_runs,
)
from catizen_ci.ingest.labels import (
    ProxyLabelResult,
    assign_proxy_label,
    extract_mentioned_paths,
    is_infra_failure,
)
from catizen_ci.ingest.redact import frame_untrusted_log, redact_log_text, redact_patterns
from catizen_ci.ingest.split import assign_dev_heldout_split

__all__ = [
    "GITHUB_API_BASE",
    "GitHubAuthError",
    "GitHubIngestor",
    "IngestedRun",
    "ProxyLabelResult",
    "assign_dev_heldout_split",
    "assign_proxy_label",
    "extract_mentioned_paths",
    "frame_untrusted_log",
    "ingest_target_runs",
    "is_infra_failure",
    "redact_log_text",
    "redact_patterns",
]
