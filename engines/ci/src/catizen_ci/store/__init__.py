"""Local SQLite persistence and hash-chained JSONL audit log."""

from catizen_ci.store.audit import (
    GENESIS_HASH,
    AuditLog,
    AuditRecord,
    AuditVerificationResult,
    redact_secrets,
    verify_audit_log,
)
from catizen_ci.store.db import SCHEMA_VERSION, CatizenStore
from catizen_ci.store.permissions import restrict_owner_only

__all__ = [
    "GENESIS_HASH",
    "SCHEMA_VERSION",
    "AuditLog",
    "AuditRecord",
    "AuditVerificationResult",
    "CatizenStore",
    "redact_secrets",
    "restrict_owner_only",
    "verify_audit_log",
]
