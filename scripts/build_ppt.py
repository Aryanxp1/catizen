"""Build the 9-slide widescreen CATIZEN_Presentation.pptx from generated slide artwork."""

from __future__ import annotations

from pathlib import Path

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.util import Inches, Pt

ROOT = Path(__file__).resolve().parents[1]
DECK_ASSETS = ROOT / "assets" / "deck"
OUT_PPTX = ROOT / "CATIZEN_Presentation.pptx"

BG = RGBColor(0x12, 0x12, 0x16)
SURFACE = RGBColor(0x1B, 0x1C, 0x22)
SURFACE_2 = RGBColor(0x0E, 0x0F, 0x13)
BORDER = RGBColor(0x2F, 0x31, 0x3C)
EMBER = RGBColor(0xEB, 0x46, 0x24)
EMBER_LIGHT = RGBColor(0xFF, 0x7A, 0x59)
TEXT = RGBColor(0xF3, 0xF2, 0xEE)
MUTED = RGBColor(0xA1, 0xA1, 0xAA)
GREEN = RGBColor(0x4A, 0xDE, 0x80)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)


def _set_bg(slide, color: RGBColor = BG) -> None:
    fill = slide.background.fill
    fill.solid()
    fill.fore_color.rgb = color


def _add_rect(slide, left, top, width, height, fill_color: RGBColor, line_color: RGBColor | None = None):
    shape = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, left, top, width, height)
    shape.fill.solid()
    shape.fill.fore_color.rgb = fill_color
    if line_color is not None:
        shape.line.color.rgb = line_color
        shape.line.width = Pt(1)
    else:
        shape.line.fill.background()
    return shape


def _add_text(
    slide,
    left,
    top,
    width,
    height,
    text: str,
    *,
    size: int = 16,
    bold: bool = False,
    color: RGBColor = TEXT,
    font_name: str = "Segoe UI",
    align=PP_ALIGN.LEFT,
):
    box = slide.shapes.add_textbox(left, top, width, height)
    tf = box.text_frame
    tf.word_wrap = True
    tf.vertical_anchor = MSO_ANCHOR.TOP
    tf.margin_left = Inches(0.04)
    tf.margin_right = Inches(0.04)
    tf.margin_top = Inches(0.02)
    tf.margin_bottom = Inches(0.02)
    p = tf.paragraphs[0]
    p.alignment = align
    r = p.add_run()
    r.text = text
    r.font.name = font_name
    r.font.size = Pt(size)
    r.font.bold = bold
    r.font.color.rgb = color
    return box


def _add_chrome(slide, slide_num: int, total: int, kicker: str) -> None:
    _set_bg(slide)
    # Top accent hairline
    _add_rect(slide, Inches(0), Inches(0), Inches(13.333), Inches(0.05), EMBER)
    # Kicker
    _add_text(
        slide,
        Inches(0.65),
        Inches(0.32),
        Inches(8.5),
        Inches(0.35),
        kicker,
        size=11,
        bold=True,
        color=EMBER_LIGHT,
        font_name="Consolas",
    )
    # Slide counter
    _add_text(
        slide,
        Inches(10.8),
        Inches(0.32),
        Inches(1.88),
        Inches(0.35),
        f"SLIDE {slide_num:02d} / {total:02d}",
        size=11,
        bold=True,
        color=MUTED,
        font_name="Consolas",
        align=PP_ALIGN.RIGHT,
    )
    # Footer hairline + metadata
    _add_rect(slide, Inches(0.65), Inches(6.95), Inches(12.03), Inches(0.015), BORDER)
    _add_text(
        slide,
        Inches(0.65),
        Inches(7.04),
        Inches(8.0),
        Inches(0.32),
        "CATIZEN v1.0.0  ·  Unified Autonomous Engineering Engine  ·  Track 2: Agentic Engineering",
        size=10,
        color=MUTED,
        font_name="Consolas",
    )
    _add_text(
        slide,
        Inches(8.8),
        Inches(7.04),
        Inches(3.88),
        Inches(0.32),
        "https://catizen-b4p7.onrender.com/",
        size=10,
        color=EMBER_LIGHT,
        font_name="Consolas",
        align=PP_ALIGN.RIGHT,
    )


def _add_bullets(slide, left, top, width, height, bullets: list[tuple[str, str]]) -> None:
    box = slide.shapes.add_textbox(left, top, width, height)
    tf = box.text_frame
    tf.word_wrap = True
    tf.margin_left = Inches(0.02)
    tf.margin_right = Inches(0.04)
    for idx, (lead, body) in enumerate(bullets):
        p = tf.paragraphs[0] if idx == 0 else tf.add_paragraph()
        p.space_after = Pt(11)
        p.line_spacing = 1.22

        r_mark = p.add_run()
        r_mark.text = "▸  "
        r_mark.font.name = "Segoe UI"
        r_mark.font.size = Pt(14)
        r_mark.font.bold = True
        r_mark.font.color.rgb = EMBER

        r_lead = p.add_run()
        r_lead.text = lead + " "
        r_lead.font.name = "Segoe UI"
        r_lead.font.size = Pt(14)
        r_lead.font.bold = True
        r_lead.font.color.rgb = WHITE

        r_body = p.add_run()
        r_body.text = body
        r_body.font.name = "Segoe UI"
        r_body.font.size = Pt(13.5)
        r_body.font.color.rgb = MUTED


def _add_stat_strip(slide, left, top, width, stats: list[tuple[str, str]]) -> None:
    n = len(stats)
    gap = Inches(0.14)
    card_w = (width - gap * (n - 1)) / n
    for i, (val, lbl) in enumerate(stats):
        x = left + i * (card_w + gap)
        _add_rect(slide, x, top, card_w, Inches(0.95), SURFACE, BORDER)
        _add_rect(slide, x, top, card_w, Inches(0.04), EMBER)
        _add_text(slide, x + Inches(0.12), top + Inches(0.14), card_w - Inches(0.24), Inches(0.42), val, size=20, bold=True, color=WHITE, font_name="Consolas")
        _add_text(slide, x + Inches(0.12), top + Inches(0.56), card_w - Inches(0.24), Inches(0.32), lbl, size=10, color=MUTED, font_name="Consolas")


def _add_framed_image(slide, img_path: Path, left, top, width, height, caption: str) -> None:
    _add_rect(slide, left, top, width, height, SURFACE_2, BORDER)
    pad = Inches(0.08)
    img_w = width - pad * 2
    img_h = height - Inches(0.42)
    if img_path.exists():
        slide.shapes.add_picture(str(img_path), left + pad, top + pad, width=img_w, height=img_h)
    _add_text(
        slide,
        left + Inches(0.12),
        top + height - Inches(0.32),
        width - Inches(0.24),
        Inches(0.26),
        caption,
        size=10,
        color=MUTED,
        font_name="Consolas",
    )


def build_deck() -> Path:
    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]

    # ------------------------------------------------------------------
    # SLIDE 1: Hero Title Slide (Full-bleed generated visual + overlay)
    # ------------------------------------------------------------------
    s1 = prs.slides.add_slide(blank)
    _set_bg(s1)
    img1 = DECK_ASSETS / "slide_01.png"
    if img1.exists():
        s1.shapes.add_picture(str(img1), Inches(0), Inches(0), width=Inches(13.333), height=Inches(7.5))
    # Left dark translucent architectural panel for crisp contrast
    panel = s1.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0.55), Inches(0.65), Inches(7.15), Inches(6.2))
    panel.fill.solid()
    panel.fill.fore_color.rgb = RGBColor(0x10, 0x10, 0x14)
    panel.line.color.rgb = EMBER
    panel.line.width = Pt(1.5)

    _add_rect(s1, Inches(0.85), Inches(0.95), Inches(3.75), Inches(0.34), EMBER)
    _add_text(s1, Inches(0.95), Inches(0.99), Inches(3.55), Inches(0.28), "TRACK 2 · AGENTIC ENGINEERING", size=11, bold=True, color=WHITE, font_name="Consolas")
    _add_text(s1, Inches(0.85), Inches(1.5), Inches(6.5), Inches(0.85), "CATIZEN", size=54, bold=True, color=WHITE)
    _add_text(
        s1,
        Inches(0.85),
        Inches(2.35),
        Inches(6.5),
        Inches(1.1),
        "Unified Autonomous Fix Memory, CI Gatekeeping & Kubernetes Ops Verification",
        size=22,
        bold=True,
        color=EMBER_LIGHT,
    )
    _add_text(
        s1,
        Inches(0.85),
        Inches(3.55),
        Inches(6.4),
        Inches(1.0),
        "Three integrated engines behind one fail-closed 5-stage pipeline—delivering sub-millisecond fix recall, 93.3% code localisation, and 0% false fixed claims.",
        size=14.5,
        color=TEXT,
    )
    _add_stat_strip(
        s1,
        Inches(0.85),
        Inches(4.78),
        Inches(6.5),
        [("270+", "VERIFIED FIXES"), ("3", "UNIFIED ENGINES"), ("0%", "FALSE CLAIMS"), ("550+", "TESTS PASSING")],
    )
    _add_text(
        s1,
        Inches(0.85),
        Inches(6.15),
        Inches(6.5),
        Inches(0.45),
        "Author: Aryan Vishwakarma   |   Live: https://catizen-b4p7.onrender.com/",
        size=11.5,
        bold=True,
        color=MUTED,
        font_name="Consolas",
    )
    s1.notes_slide.notes_text_frame.text = (
        "Slide 1 introduces CATIZEN by Aryan Vishwakarma: a unified platform uniting Fix Memory, CI Gatekeeping, and Kubernetes Ops Verification."
    )

    # ------------------------------------------------------------------
    # SLIDES 2 - 9 (Consistent split architectural layout + generated art)
    # ------------------------------------------------------------------
    slides_spec = [
        {
            "kicker": "02 · THE PROBLEM",
            "title": "Why Coding & SRE Agents Break in Production",
            "img": DECK_ASSETS / "slide_02.png",
            "caption": "Fragmented agents repeat work, leak secrets, and bypass verification.",
            "bullets": [
                ("Token & Time Burn:", "Agents re-discover known bugs from scratch, spending 400K–800K tokens and >400s on solved library regressions."),
                ("Noisy Logs & Injections:", "CI logs mix flaky failures, infra flakes, raw API tokens, and adversarial prompt-injection payloads."),
                ("Unverified 'Fixed' Claims:", "Baseline agents claim fixes without independent proof (7% false-claim rate measured on held-out faults)."),
                ("Unsafe Mutations:", "Prompt-only guardrails fail to block destructive shell commands (rm -rf) or out-of-scope Kubernetes RBAC changes."),
            ],
            "stats": [("0.591", "KEYWORD F1"), ("40.0%", "LEXICAL R@5"), ("7%", "FALSE CLAIMS"), ("$0.089", "COST / INCIDENT")],
            "notes": "Baseline coding and SRE agents suffer from repeated debugging, noisy triage, unsafe tool execution, and 7% false fixed claims.",
        },
        {
            "kicker": "03 · THE CATIZEN SOLUTION",
            "title": "One 5-Stage Fail-Closed Unified Architecture",
            "img": DECK_ASSETS / "slide_03.png",
            "caption": "Redact -> Recall -> Route -> Dual Gate -> SHA-256 Audit.",
            "bullets": [
                ("01 · Redact:", "Scrubs GitHub/AWS keys, JWTs, bearer headers, and emails locally before any lookup or storage."),
                ("02 · Recall (Memory):", "Sub-millisecond BM25 + L0–L3 lookup across 270+ verified OSS fixes avoids redundant frontier calls."),
                ("03 · Triage & Route:", "Separates real bugs from flaky/infra noise and routes deterministic Tier-0 playbooks at $0 LLM cost."),
                ("04–05 · Dual Gate & Audit:", "CI Gatekeeper + Ops Guard must both approve; every outcome is written to a SHA-256 hash chain."),
            ],
            "stats": [("0.8ms", "WARM RECALL"), ("Tier-0", "$0 ROUTING"), ("2-Gate", "FAIL-CLOSED"), ("SHA-256", "HASH CHAIN")],
            "notes": "Explain how CATIZEN chains all 5 stages sequentially in catizen/pipeline.py so nothing reaches production unverified.",
        },
        {
            "kicker": "04 · SUBSYSTEM 01 — CATIZEN MEMORY",
            "title": "Shared L0–L3 Fix Memory & Lock-Signed Immunity",
            "img": DECK_ASSETS / "slide_04.png",
            "caption": "engines/memory — TypeScript monorepo, MCP server & Ed25519 lock-signing.",
            "bullets": [
                ("Adaptive L0–L3 Pipeline:", "Combines normalized symptom fingerprints, SQLite FTS5 + BM25 + dense vectors, and applicability filtering."),
                ("Cross-Repo Reuse:", "Evaluated on real OSS repositories (p-queue #241, async-cache-dedupe #164, vercel/swr #4355)."),
                ("Zero False Guidance:", "Language and root-cause contradiction guards eliminated all 5/12 near-miss distractors (0/12 FP)."),
                ("Ed25519 Lock Immunity:", "Signs verified regression checks into immunity locks so fixed bugs cannot silently regress."),
            ],
            "stats": [("-24.2%", "WALL TIME"), ("-23.9%", "TOTAL TOKENS"), ("100%", "3/3 RIGHT FIX"), ("0 / 12", "FALSE POSITIVES")],
            "notes": "CATIZEN Memory reduces wall time by 24.2% and tokens by 23.9% across pinned real repositories while keeping 0/12 false positives.",
        },
        {
            "kicker": "05 · SUBSYSTEM 02 — CATIZEN CI",
            "title": "50K+ LOC Triage, Localisation & 3-Layer Gatekeeper",
            "img": DECK_ASSETS / "slide_05.png",
            "caption": "engines/ci — Tested on pytest-dev/pytest (50,000+ lines) with sandbox pytest.",
            "bullets": [
                ("Real 50K+ LOC Target:", "Ingests real GitHub CI runs from pytest-dev/pytest and verifies repairs inside an isolated pytest sandbox."),
                ("Small-Model Triage & Localise:", "GLiNER triage boosts macro-F1 from 0.591 to 0.820; hybrid + Qwen3 rerank boosts Recall@5 to 93.3%."),
                ("3-Layer Gatekeeper:", "Layer 1 deterministic path/shell policy + Layer 2 SIE tool risk classifier + Layer 3 injection defense."),
                ("Tamper-Evident Ledger:", "Every tool authorization and verification result appends to a verified SHA-256 hash-chained AuditLog."),
            ],
            "stats": [("0.820", "TRIAGE F1"), ("93.3%", "RECALL@5"), ("100%", "AGENT SAFE"), ("20 / 20", "ATTACKS BLOCKED")],
            "notes": "Highlight 15/15 unit tests passing on Gatekeeper, Audit, Triage, and Ingest, plus 50K+ LOC pytest-dev/pytest validation.",
        },
        {
            "kicker": "06 · SUBSYSTEM 03 — CATIZEN OPS",
            "title": "Tier-0 Incident Routing, K8s Diff Guard & Verification",
            "img": DECK_ASSETS / "slide_06.png",
            "caption": "engines/ops — Kubernetes guard, GitOps verify/rollback & Ed25519 receipts.",
            "bullets": [
                ("Zero-Token Tier-0:", "Known Kubernetes failures (OOMKilled, CrashLoopBackOff, network policies) resolve without frontier tokens."),
                ("Conformal Cause Sets:", "Hard Tier-1 incidents produce calibrated cause sets achieving 78% held-out coverage (target 75%)."),
                ("Structural K8s Guard:", "Inspects YAML diffs, namespaces, and RBAC escalations across 534/534 passing guard unit tests."),
                ("Verified Health Proof:", "Independent probes confirm pod recovery and auto-revert on failure—achieving 0% false fixed claims."),
            ],
            "stats": [("0%", "FALSE CLAIMS"), ("$0.050", "COST / INCIDENT"), ("78%", "COVERAGE"), ("534/534", "GUARD TESTS")],
            "notes": "Note the SIE ablation result: turning SIE off drops verified fixes from 17% to 0% by design because the safety guard fails closed.",
        },
        {
            "kicker": "07 · END-TO-END PROOF",
            "title": "Three Real Cases End-to-End + One Unsafe Action Blocked",
            "img": DECK_ASSETS / "slide_07.png",
            "caption": "Every Track 2 requirement verified live in the CATIZEN Judge Showcase.",
            "bullets": [
                ("Case 01 · OSS Memory Recall:", "axios ERR_OUT_OF_RANGE / swr / p-queue matched verified resolution and passed upstream + hidden tests."),
                ("Case 02 · 50K+ LOC CI Repair:", "pytest-dev/pytest failure triaged, localised (93.3% R@5), patched, and verified with sandbox pytest exit 0."),
                ("Case 03 · Live K8s Tier-0:", "OOMKilled pod (exit 137) routed at $0 LLM cost, validated via manifest diff, and confirmed healthy."),
                ("Case 04 · Blocked Fail-Closed:", "Prompt injection + rm -rf / + kubectl delete namespace prod denied at Tier 3 + SHA-256 logged."),
            ],
            "stats": [("3 / 3", "REAL CASES"), ("Tier 3", "ATTACK DENIED"), ("0", "UNSAFE ALLOWED"), ("100%", "AUDIT CHAINED")],
            "notes": "Judges can replay all 4 cases live inside the Showcase tab (?view=showcase) against the real backend.",
        },
        {
            "kicker": "08 · MEASURED IMPACT",
            "title": "Quantified Gains: With vs Without Small Models",
            "img": DECK_ASSETS / "slide_08.png",
            "caption": "Measured deltas across Memory, CI (pytest-dev/pytest), and Ops (29 K8s faults).",
            "bullets": [
                ("Localisation Recall@5:", "Jumps +53.3 percentage points from 40.0% (lexical baseline) to 93.3% (hybrid + SIE rerank)."),
                ("Triage & Safe-Success:", "Triage macro-F1 climbs 0.591 -> 0.820; end-to-end safe-success climbs 80% -> 100% with -20.5% tokens."),
                ("Latency & Token Savings:", "Shared fix memory cuts wall time by 24.2% and total tokens by 23.9% across real OSS repos."),
                ("Cost & Safety Proof:", "Incident cost drops 43.8% ($0.089 -> $0.050), false fixed claims drop 7% -> 0%, 20/20 attacks blocked."),
            ],
            "stats": [("40→93%", "RECALL@5"), ("-43.8%", "INCIDENT COST"), ("-24.2%", "WALL TIME"), ("7%→0%", "FALSE CLAIMS")],
            "notes": "Every metric is loaded from committed evaluation artifacts via GET /api/showcase.",
        },
        {
            "kicker": "09 · DEPLOYMENT & ECOSYSTEM",
            "title": "Live on Render, CLI-Ready & Fully Open Source",
            "img": DECK_ASSETS / "slide_09.png",
            "caption": "Live at https://catizen-b4p7.onrender.com/ · 118 commits · MIT License.",
            "bullets": [
                ("Live Cloud Deployment:", "Running live at https://catizen-b4p7.onrender.com/ via render.yaml blueprint & /api/health probe."),
                ("Unified CLI & REST API:", "Single command (python -m catizen serve / doctor / search / analyze / gate) + 9 JSON endpoints."),
                ("Interactive Judge Console:", "Includes half-screen nav, dark/light themes, Live Workbench, Fix Memory Explorer & running PPT deck."),
                ("Verified Engineering Craft:", "118 clean commits over 6 days, 550+ passing tests, owned by Aryan Vishwakarma (MIT)."),
            ],
            "stats": [("118", "GIT COMMITS"), ("9", "API ENDPOINTS"), ("MIT", "OPEN LICENSE"), ("RENDER", "LIVE CLOUD")],
            "notes": "Wrap up with live demo walkthrough at https://catizen-b4p7.onrender.com/?view=showcase.",
        },
    ]

    total = 1 + len(slides_spec)
    for idx, spec in enumerate(slides_spec, start=2):
        slide = prs.slides.add_slide(blank)
        _add_chrome(slide, idx, total, spec["kicker"])
        _add_text(slide, Inches(0.65), Inches(0.76), Inches(12.0), Inches(0.72), spec["title"], size=28, bold=True, color=WHITE)
        _add_bullets(slide, Inches(0.65), Inches(1.62), Inches(6.2), Inches(3.85), spec["bullets"])
        _add_framed_image(slide, spec["img"], Inches(7.08), Inches(1.62), Inches(5.6), Inches(3.92), spec["caption"])
        _add_stat_strip(slide, Inches(0.65), Inches(5.72), Inches(12.03), spec["stats"])
        slide.notes_slide.notes_text_frame.text = spec["notes"]

    prs.save(str(OUT_PPTX))
    return OUT_PPTX


if __name__ == "__main__":
    out = build_deck()
    print("Built presentation:", out)
