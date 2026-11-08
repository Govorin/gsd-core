<step name="phase_zones">
A phase review is built from the window review's parts (F2, CR-1): correctness per zone of at most 40 files (`code_review.window_max_files_per_batch`), the standards lens always, then the refuter. One agent per report, each in a fresh context, in parallel. The composed `<NN>-REVIEW.md` has the frontmatter every phase-review consumer reads, carries `unit: phase` and no `tip`/`base`: it is never window coverage, so the milestone gate (ADR-5208 §10) still asks for a real window review.

**Split** (run by `spawn_reviewer` before its Agent call). `review phase-zones` writes `${PHASE_DIR}/${PADDED_PHASE}-REVIEW-parts/zones.json` and prints one `label<TAB>lens<TAB>report path` line per report; a correctness report's `files` are in `zones.json`.

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}"; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
ZONES_LIST="${PHASE_DIR}/.review-scope.txt"
printf '%s\n' "${REVIEW_FILES[@]}" > "$ZONES_LIST"
gsd_run review phase-zones --phase-dir "${PHASE_DIR}" --files-from "$ZONES_LIST" --depth "${REVIEW_DEPTH}" --raw || exit $?
rm -f "$ZONES_LIST"
PARTS_DIR="${PHASE_DIR}/${PADDED_PHASE}-REVIEW-parts"
```

**Standards lens** — spawn it in the same message as the correctness agents. It reads every file of `zones.json` and writes its own report:

```
Agent(subagent_type="gsd-standards-reviewer", model="{resolved model}", prompt="
<config>
lens: standards
review_path: {standards report path}
base: ${DIFF_BASE}
files:
{every file of zones.json, one '  - path' line each}
</config>

Phase review, standards lens: the files above, as they are now (cumulative change: git diff ${DIFF_BASE} -- <file>). Write findings to {standards report path}. Do NOT commit, do NOT spawn agents.
${INSTRUCTION_FILES_BLOCK}
${AGENT_SKILLS_REVIEWER}")
```

A lens agent that fails is not retried: its report stays missing and `phase-compose` names it — the review is then `incomplete`, never `clean`.

**Verify and compose** (after every agent returned). When a written report holds a `### CR-`/`WR-`/`IN-`/`BL-` finding, spawn `gsd-finding-refuter` in review mode exactly as `steps/window-scope.md` step 4 (`<mode>review</mode>`, the report paths, `base: ${DIFF_BASE}`, `tip: HEAD`) and write what it returns, verbatim, to `${PARTS_DIR}/REFUTATION.md`; without it every finding is `unverified`. Then:

```bash
gsd_run review phase-compose --phase-dir "${PHASE_DIR}" || exit $?
```

This writes `${REVIEW_PATH}`; continue at `commit_review`, which also commits `${PARTS_DIR}` when `commit_docs` is on.
</step>
