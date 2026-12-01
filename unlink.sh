#!/bin/bash
#
# Remove agent-brains-owned symlinks from one target project.
# This intentionally does not change machine-global links; use
# install-global-skills.sh --rollback for those.
#
# Usage:
#   ./unlink.sh /path/to/your-project          # Remove both
#   ./unlink.sh /path/to/your-project opencode # Remove only .opencode
#   ./unlink.sh /path/to/your-project agents   # Remove only .agents
#
# OWNERSHIP MODEL (safety contract — mirrors setup.sh):
#   Only symlinks whose resolved destination is inside THIS repository (the
#   canonical skill store, .agents/workflows, .agents, .opencode) are
#   removed. A symlink's name alone never proves ownership — the destination
#   is always verified, and relative destinations are resolved against the
#   link's own directory. Foreign symlinks, real files and directories are
#   preserved and reported. Directories are removed only when left empty
#   (rmdir), so real user content is never deleted.
#
#   Limitation: if this repository was moved or renamed after setup, its
#   links no longer resolve to paths under the current copy and unlink.sh
#   will (conservatively) preserve them, telling you where they point.
#
# Handles both setup modes:
#   - full profile:  .agents is a single symlink → removed directly.
#   - profiled mode: .agents is a real dir with a curated skills/ of symlinks
#     → owned symlinks inside skills/ are removed; skills/ and .agents/ are
#     removed only if left empty (real user files are preserved).
# The Claude Code artifacts are removed ONLY as recorded by setup.sh in the
# provenance manifest (inside the repository's Git metadata —
# <git-dir>/agent-brains/manifest-<key>, keyed by the project path relative to
# its worktree root, or in .claude/.agent-brains-manifest for non-Git
# projects): a recorded .claude/skills link is removed only while its RAW
# target still matches the minted one (a user substitution pointing at the
# same destination survives, a dangling recorded link is still removable) —
# together with the recorded .gitignore rule that hides it, so a real
# directory re-created at the same path stays visible to Git.
#
# Each removal is a two-phase operation recorded in the manifest itself:
#   1. the pending record is replaced by an INTENT
#      ("<record> removing <dev:inode:mtime>") BEFORE the artifact is
#      touched — a failed write therefore leaves both untouched;
#   2. the artifact is removed and the intent is finalized (dropped).
# A crash between the phases leaves the intent behind, so a later unlink
# reconciles it instead of reporting success with the artifact still there:
# the artifact is resumed when it is still the very object the intent
# described, and preserved (intent dropped, warning) when it changed — the
# user replaced the link or re-added the rule after the removal. A completed
# cleanup has no record at all, so a rule the user re-adds afterwards stays.
# A failed cleanup keeps its intent and makes unlink exit non-zero.
# Anything setup merely found is never recorded and never removed; a
# missing manifest means nothing there is ours.
# unlink_claude_skills runs BEFORE unlink_agents so a recorded link is
# checked while the .agents surface is still in place.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
REPO_AGENTS="$SCRIPT_DIR/.agents"
CANONICAL_SKILLS="$REPO_AGENTS/skills"
REPO_WORKFLOWS="$REPO_AGENTS/workflows"
REPO_OPENCODE="$SCRIPT_DIR/.opencode"

fail() {
    echo "❌ $*" >&2
    exit 1
}

[ -d "$REPO_AGENTS" ] || fail "cannot locate this repository's .agents dir: $REPO_AGENTS"
REPO_AGENTS="$(cd "$REPO_AGENTS" && pwd -P)"
[ -d "$CANONICAL_SKILLS" ] || fail "canonical skill store not found: $CANONICAL_SKILLS"
CANONICAL_SKILLS="$(cd "$CANONICAL_SKILLS" && pwd -P)"
if [ -d "$REPO_WORKFLOWS" ]; then
    REPO_WORKFLOWS="$(cd "$REPO_WORKFLOWS" && pwd -P)"
else
    REPO_WORKFLOWS=""
fi

TARGET_DIR="${1:?❌ Usage: $0 /path/to/project [opencode|agents]}"
SCOPE="${2:-all}"

if [ ! -d "$TARGET_DIR" ]; then
    echo "❌ Target directory does not exist: $TARGET_DIR" >&2
    exit 1
fi
TARGET_DIR="$(cd "$TARGET_DIR" && pwd -P)"

# ----------------------------------------------------------------------------
# Symlink helpers (bash 3.2 compatible — keep in sync with setup.sh)
# ----------------------------------------------------------------------------

# Print the raw destination of symlink $1 with relative targets resolved
# against the link's own directory (absolute, but not yet normalized).
# Returns non-zero if $1 is not a readable symlink.
link_destination() {
    local link="$1" raw
    raw="$(readlink "$link")" || return 1
    if [ "${raw#/}" != "$raw" ]; then
        printf '%s\n' "$raw"
    else
        local parent
        parent="$(cd "$(dirname "$link")" && pwd -P)"
        printf '%s\n' "$parent/$raw"
    fi
}

# Normalize an absolute path to physical-parent + basename. When the parent
# exists on disk it is resolved through the filesystem (pwd -P), which also
# cleans any `.`/`..` components; otherwise the input is returned unchanged.
physical_destination() {
    local abs="$1" parent base resolved_parent
    parent="$(dirname "$abs")"
    base="$(basename "$abs")"
    if resolved_parent="$(cd "$parent" 2>/dev/null && pwd -P)"; then
        printf '%s\n' "$resolved_parent/$base"
    else
        printf '%s\n' "$abs"
    fi
}

# Print the resolved destination of symlink $1 (relative targets resolved,
# physical where the filesystem allows). Returns non-zero if not a symlink.
resolve_link() {
    local dest
    dest="$(link_destination "$1")" || return 1
    physical_destination "$dest"
}

# True when symlink $1 resolves exactly to the absolute path $2.
link_points_to() {
    local dest
    dest="$(resolve_link "$1")" || return 1
    [ "$dest" = "$2" ]
}

# True when symlink $1 resolves inside the canonical skill store — i.e. the
# link is attributable to this repository, whatever its name.
link_is_managed_skill() {
    local dest
    dest="$(resolve_link "$1")" || return 1
    case "$dest" in
        "$CANONICAL_SKILLS"/*) return 0 ;;
    esac
    return 1
}

# ----------------------------------------------------------------------------
# Unlink
# ----------------------------------------------------------------------------

unlink_opencode() {
    local target="$TARGET_DIR/.opencode"
    if [ -L "$target" ]; then
        if link_points_to "$target" "$REPO_OPENCODE"; then
            rm "$target"
            echo "   ✅ .opencode symlink removed"
        else
            echo "   ⚠️  .opencode is a foreign symlink (→ $(resolve_link "$target")) — preserved"
        fi
    elif [ -e "$target" ]; then
        echo "   ⚠️  .opencode exists but is NOT a symlink — not removing"
    else
        echo "   ℹ️  .opencode does not exist"
    fi
}

unlink_agents() {
    local target="$TARGET_DIR/.agents"

    # full profile mode: whole-dir symlink — remove only if it is ours.
    if [ -L "$target" ]; then
        if link_points_to "$target" "$REPO_AGENTS"; then
            rm "$target"
            echo "   ✅ .agents symlink removed (whole)"
        else
            echo "   ⚠️  .agents is a foreign symlink (→ $(resolve_link "$target")) — preserved"
        fi
        return 0
    fi

    # profiled mode: real dir with curated skills/
    if [ -d "$target" ]; then
        local skills="$target/skills" entry
        if [ -L "$skills" ]; then
            if link_points_to "$skills" "$CANONICAL_SKILLS"; then
                rm "$skills"
                echo "   ✅ .agents/skills symlink removed (whole-store)"
            else
                echo "   ⚠️  .agents/skills is a foreign symlink (→ $(resolve_link "$skills")) — preserved"
            fi
        elif [ -d "$skills" ]; then
            # Remove only symlinks this repository owns (hidden entries
            # included); leave the rest.
            for entry in "$skills"/* "$skills"/.[!.]* "$skills"/..?*; do
                [ -L "$entry" ] || continue
                if link_is_managed_skill "$entry"; then
                    rm "$entry"
                else
                    echo "   ℹ️  preserving foreign skill symlink: $(basename "$entry") → $(resolve_link "$entry")"
                fi
            done
            if rmdir "$skills" 2>/dev/null; then
                echo "   ✅ .agents/skills/ removed (was all agent-brains symlinks)"
            else
                echo "   ℹ️  .agents/skills/ kept — contains files or symlinks not owned by agent-brains"
            fi
        fi
        # workflows symlink — remove only if it is ours.
        if [ -L "$target/workflows" ]; then
            if [ -n "$REPO_WORKFLOWS" ] && link_points_to "$target/workflows" "$REPO_WORKFLOWS"; then
                rm "$target/workflows"
                echo "   ✅ .agents/workflows symlink removed"
            else
                echo "   ⚠️  .agents/workflows is a foreign symlink (→ $(resolve_link "$target/workflows")) — preserved"
            fi
        fi
        # remove .agents/ only if now empty
        if rmdir "$target" 2>/dev/null; then
            echo "   ✅ .agents/ removed (was empty)"
        else
            echo "   ℹ️  .agents/ kept — has other content"
        fi
        return 0
    fi

    echo "   ℹ️  .agents does not exist"
}

# Provenance for the Claude Code artifacts (keep in sync with setup.sh):
# setup.sh records what it CREATED in the provenance manifest — the skills
# record stores the EXACT link target written by setup. Ownership is
# verified against readlink's RAW output, never against the resolved
# destination: the raw comparison works while the link is dangling and never
# matches a user substitution pointing at the same place. The manifest lives
# INSIDE the repository's Git metadata (<git-dir>/agent-brains/manifest-<key>),
# keyed by the project path relative to its worktree root so two projects
# sharing one worktree never share records and moving the checkout keeps the
# manifest reachable; it only falls back to .claude/.agent-brains-manifest
# when the project is not a Git repository. The manifest is agent-brains'
# only when it is a regular, non-symlinked file with the creation marker: a
# foreign or symlinked manifest never authorizes removals.
CLAUDE_MANIFEST_MARKER="# agent-brains manifest"
CLAUDE_SKILLS_TARGET="../.agents/skills"
CLAUDE_SKILLS_RECORD=".claude/skills $CLAUDE_SKILLS_TARGET"
CLAUDE_GITIGNORE_RECORD=".gitignore .claude/skills"
CLAUDE_CLEANUP_FAILED=0

# Resolve the provenance manifest location — keyed by the project path
# relative to its worktree root — setting CLAUDE_MANIFEST_DIR and
# CLAUDE_MANIFEST directly (NOT through a command substitution: the
# containment guard needs the resolved directory in the parent shell).
# (Keep in sync with setup.sh.)
claude_manifest_locate() {
    command -v git >/dev/null 2>&1 || return 1
    local gd key prefix
    prefix="$(git -C "$TARGET_DIR" rev-parse --show-prefix 2>/dev/null)" || return 1
    gd="$(git -C "$TARGET_DIR" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
    [ -n "$gd" ] || return 1
    case "$gd" in
        /*) : ;;
        *) gd="$TARGET_DIR/$gd" ;;
    esac
    gd="$(cd "$gd" 2>/dev/null && pwd -P)" || return 1
    # a path relative to the worktree root survives moving the checkout
    key="$(printf '%s' "/$prefix" | git -C "$TARGET_DIR" hash-object --stdin 2>/dev/null)" || return 1
    [ -n "$key" ] || return 1
    CLAUDE_MANIFEST_DIR="$gd/agent-brains"
    CLAUDE_MANIFEST="$CLAUDE_MANIFEST_DIR/manifest-$key"
}

CLAUDE_MANIFEST_DIR="$TARGET_DIR/.claude"
CLAUDE_MANIFEST="$CLAUDE_MANIFEST_DIR/.agent-brains-manifest"
claude_manifest_locate || :

claude_manifest_file_is_ours() {
    local f="$1"
    [ -f "$f" ] || return 1
    [ ! -L "$f" ] || return 1
    [ "$(head -n 1 "$f" 2>/dev/null)" = "$CLAUDE_MANIFEST_MARKER" ]
}

claude_manifest_is_ours() {
    claude_manifest_file_is_ours "$CLAUDE_MANIFEST"
}

claude_manifest_records() {
    claude_manifest_is_ours || return 1
    grep -qxF "$1" "$CLAUDE_MANIFEST" 2>/dev/null
}

# Drop one exact record once its cleanup succeeded. A completed record must
# never survive into a later unlink: it would re-run a cleanup whose artifact
# is gone and could remove something the user added afterwards (e.g. the same
# .gitignore rule re-added by hand). Rewrites the manifest byte for byte,
# keeping the marker and every other record; owner and permissions are
# preserved. Returns non-zero when the manifest could not be rewritten.
claude_manifest_remove() {
    local record="$1" tmp mode
    claude_manifest_is_ours || return 1
    grep -qxF "$record" "$CLAUDE_MANIFEST" 2>/dev/null || return 0
    if ! tmp="$(mktemp "$CLAUDE_MANIFEST.XXXXXX" 2>/dev/null)"; then
        return 1
    fi
    # grep, not awk: dropping a record must not depend on the tool whose
    # failure is being recorded (the gitignore rewrite uses awk)
    if ! grep -vxF "$record" "$CLAUDE_MANIFEST" > "$tmp"; then
        rm -f "$tmp"
        return 1
    fi
    mode="$(stat -f '%Lp' "$CLAUDE_MANIFEST" 2>/dev/null || stat -c '%a' "$CLAUDE_MANIFEST" 2>/dev/null || :)"
    if [ -n "$mode" ]; then
        chmod "$mode" "$tmp" 2>/dev/null || :
    fi
    if mv -f "$tmp" "$CLAUDE_MANIFEST"; then
        return 0
    fi
    rm -f "$tmp"
    return 1
}

# Print an existing intent line for record base $1. An intent
# "<record> removing <identity>" means an earlier unlink committed to the
# removal and was interrupted (or its finalize failed) before completing it.
# The identity is the artifact's device:inode:mtime captured BEFORE the
# removal, so a retry can tell the very object the intent described from a
# replacement the user made after the removal.
claude_manifest_intent() {
    local base="$1" line
    claude_manifest_is_ours || return 1
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            "$base removing "*) printf '%s\n' "$line"; return 0 ;;
        esac
    done < "$CLAUDE_MANIFEST"
    return 1
}

# Opaque identity of an artifact as it is BEFORE a removal, stored in the
# intent so a retry can tell the very object the interrupted attempt meant to
# remove from a replacement made afterwards. A symlink is identified by its
# own device:inode (never its target, and lstat is the default of both stat
# implementations), a regular file by its checksum and size — an mtime alone
# is only accurate to the second, enough for a rule re-added right after an
# interruption to look unchanged. Prints nothing when the identity cannot be
# computed; the retry then preserves instead of guessing.
path_identity() {
    local path="$1" out sum size
    if [ -L "$path" ]; then
        out="$(stat -f '%d:%i' "$path" 2>/dev/null || stat -c '%d:%i' "$path" 2>/dev/null)" || out=""
        [ -n "$out" ] && printf 'link:%s\n' "$out"
    elif [ -f "$path" ]; then
        out="$(cksum "$path" 2>/dev/null)" || return 1
        read -r sum size _ <<< "$out"
        [ -n "$sum" ] && [ -n "$size" ] && printf 'file:%s:%s\n' "$sum" "$size"
    fi
}

# Replace a pending record with its intent, carrying the artifact identity
# observed before the removal. This write must succeed BEFORE the artifact is
# touched: a failure leaves both the record and the artifact intact. The
# intent is written in a single manifest rewrite so a crash can never see
# neither state.
claude_manifest_begin_removal() {
    local base="$1" identity="$2" tmp mode
    claude_manifest_is_ours || return 1
    grep -qxF "$base" "$CLAUDE_MANIFEST" 2>/dev/null || return 1
    if ! tmp="$(mktemp "$CLAUDE_MANIFEST.XXXXXX" 2>/dev/null)"; then
        return 1
    fi
    if ! grep -vxF "$base" "$CLAUDE_MANIFEST" > "$tmp"; then
        rm -f "$tmp"
        return 1
    fi
    printf '%s removing %s\n' "$base" "$identity" >> "$tmp"
    mode="$(stat -f '%Lp' "$CLAUDE_MANIFEST" 2>/dev/null || stat -c '%a' "$CLAUDE_MANIFEST" 2>/dev/null || :)"
    if [ -n "$mode" ]; then
        chmod "$mode" "$tmp" 2>/dev/null || :
    fi
    if mv -f "$tmp" "$CLAUDE_MANIFEST"; then
        return 0
    fi
    rm -f "$tmp"
    return 1
}

# The manifest's parent directory must resolve to the expected agent-brains
# dir: a symlinked parent would redirect the read outside it. A missing
# directory is fine. (Keep in sync with setup.sh.)
claude_manifest_parent_ok() {
    local dir="$CLAUDE_MANIFEST_DIR" parent
    [ -n "$dir" ] || return 1
    if [ -d "$dir" ] || [ -L "$dir" ]; then
        parent="$(cd "$dir" 2>/dev/null && pwd -P)" || return 1
        [ "$parent" = "$dir" ] || return 1
    fi
    return 0
}

# Remove one exact line from the target's .gitignore. Used for the
# .claude/skills rule, which must not outlive the link it hides: a real
# directory re-created at the same path holds user content that must stay
# visible to Git. Every other line is preserved byte for byte — including
# the original trailing-newline convention: a user last line without a
# final newline stays without one, and a trailing newline is kept when the
# original had one.
remove_gitignore_line() {
    local entry="$1" gitignore="$TARGET_DIR/.gitignore" tmp mode trail awk_status
    [ -f "$gitignore" ] || return 0
    # a symlinked .gitignore is the user's file elsewhere: the rewrite below
    # would follow the link for the temp write and then replace the link
    if [ -L "$gitignore" ]; then
        echo "   ⚠️  .gitignore is a symlink (→ $(resolve_link "$gitignore")) — rule not removed"
        return 1
    fi
    grep -qxF "$entry" "$gitignore" 2>/dev/null || return 0
    # exclusive creation: a pre-existing symlink at a fixed temp path must
    # never be written through, and mv must never move a foreign file over
    # .gitignore
    if ! tmp="$(mktemp "$gitignore.agent-brains.XXXXXX" 2>/dev/null)"; then
        echo "   ⚠️  could not create a safe temporary file — '$entry' left in .gitignore"
        return 1
    fi
    # byte-for-byte rewrite: lines joined by newlines, and the trailing
    # newline only when the original file had one (grep would add a final
    # newline the original did not have, modifying the user's last line)
    trail=1
    if [ -n "$(tail -c 1 "$gitignore")" ]; then
        trail=0
    fi
    awk_status=0
    awk -v drop="$entry" -v trail="$trail" '
        $0 == drop { next }
        kept++ > 0 { printf "\n" }
        { printf "%s", $0 }
        END { if (kept > 0 && trail == 1) printf "\n" }
    ' "$gitignore" > "$tmp" || awk_status=$?
    # the replacement happens ONLY after a successful rewrite: a failed awk
    # must never truncate .gitignore or be reported as removed
    if [ "$awk_status" -ne 0 ]; then
        rm -f "$tmp"
        echo "   ⚠️  could not rewrite .gitignore safely — '$entry' left in place"
        return 1
    fi
    # mktemp creates 0600: restore the original permissions before the move,
    # so the rewrite never tightens them behind the user's back
    mode="$(stat -f '%Lp' "$gitignore" 2>/dev/null || stat -c '%a' "$gitignore" 2>/dev/null || :)"
    if [ -n "$mode" ]; then
        chmod "$mode" "$tmp" 2>/dev/null || :
    fi
    # a failed replacement must never be reported as removed: the rule stays
    # and the caller keeps the manifest record for a later retry
    if mv -f "$tmp" "$gitignore"; then
        echo "   ✅ Removed '$entry' from .gitignore (it hid the removed link)"
    else
        rm -f "$tmp"
        echo "   ⚠️  could not replace .gitignore — '$entry' left in place"
        return 1
    fi
}

# Remove the Claude Code artifacts setup.sh recorded — nothing else. The
# manifest distinguishes what setup created from what it merely found, and
# the skills record carries the exact minted target: a recorded link is
# removed only while its RAW target still matches — a user substitution
# (an absolute alias to the same destination) survives, while a dangling
# recorded link is still removable. A recorded .gitignore rule is cleaned
# whenever processed: the rule must not hide a re-created real directory
# even when the link was removed by hand before unlink. Each record is
# dropped as soon as its cleanup succeeds, so a later unlink never re-acts on
# a completed record (a rule the user re-adds afterwards stays). A symlinked
# .claude is never traversed; this runs BEFORE unlink_agents so the recorded
# link is checked while .agents is still present.
unlink_claude_skills() {
    local target="$TARGET_DIR/.claude/skills" keep_manifest=0 dir_recorded=0

    if [ -L "$TARGET_DIR/.claude" ]; then
        echo "   ⚠️  .claude is a symlink (→ $(resolve_link "$TARGET_DIR/.claude")) — preserved"
        return 0
    fi

    # Discovery (keep in sync with setup.sh): the manifest lives in the Git
    # metadata when the project is a repository NOW, or in .claude/ when
    # setup ran before a later git init (recovery). The metadata manifest is
    # used only while its parent directory passes the containment guard —
    # a symlinked or non-directory parent means its records are not trusted.
    local metadata_ok=1 chosen=""
    if ! claude_manifest_parent_ok; then
        metadata_ok=0
        echo "   ⚠️  the manifest directory is a symlink (→ $(resolve_link "$CLAUDE_MANIFEST_DIR")) — its manifest is not used"
    elif [ -e "$CLAUDE_MANIFEST_DIR" ] && [ ! -d "$CLAUDE_MANIFEST_DIR" ]; then
        metadata_ok=0
        echo "   ⚠️  the provenance manifest directory is not a directory ($CLAUDE_MANIFEST_DIR) — its manifest is not used"
    fi
    if [ "$metadata_ok" -eq 1 ] && [ -f "$CLAUDE_MANIFEST" ] && claude_manifest_is_ours; then
        chosen="$CLAUDE_MANIFEST"
    fi
    if [ -z "$chosen" ]; then
        local legacy="$TARGET_DIR/.claude/.agent-brains-manifest"
        if claude_manifest_file_is_ours "$legacy"; then
            chosen="$legacy"
            CLAUDE_MANIFEST="$legacy"
            echo "   ℹ️  recovering the manifest from before this project became a Git repository"
        fi
    fi
    if [ -z "$chosen" ]; then
        echo "   ℹ️  no agent-brains manifest — nothing there was installed by setup"
        return 0
    fi

    if claude_manifest_records ".claude"; then
        dir_recorded=1
    fi

    # --- .claude/skills link: reconcile an interrupted removal first -------
    local intent="" fp=""
    if intent="$(claude_manifest_intent "$CLAUDE_SKILLS_RECORD")"; then
        fp="${intent#"$CLAUDE_SKILLS_RECORD removing "}"
        if [ ! -L "$target" ] && [ ! -e "$target" ]; then
            # the interrupted removal completed: finalize only
            if ! claude_manifest_remove "$intent"; then
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not finalize the interrupted removal in the provenance manifest"
            fi
            echo "   ✅ .claude/skills symlink removed"
        elif [ -L "$target" ] && [ "$(readlink "$target" 2>/dev/null)" = "$CLAUDE_SKILLS_TARGET" ] \
            && [ -n "$fp" ] && [ "$(path_identity "$target")" = "$fp" ]; then
            # still the very link the interrupted attempt meant to remove
            if rm "$target" && claude_manifest_remove "$intent"; then
                echo "   ✅ .claude/skills symlink removed"
            else
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not complete the interrupted .claude/skills removal — it stays recorded"
            fi
        else
            # the link changed after the attempt (the user replaced it):
            # preserve it and drop the stale intent
            if ! claude_manifest_remove "$intent"; then
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not finalize the interrupted removal in the provenance manifest"
            fi
            echo "   ⚠️  .claude/skills changed after an interrupted removal — preserved"
        fi
    fi

    if claude_manifest_records "$CLAUDE_SKILLS_RECORD"; then
        local raw=""
        if [ -L "$target" ]; then
            raw="$(readlink "$target" 2>/dev/null)" || raw=""
        fi
        if [ -L "$target" ] && [ "$raw" = "$CLAUDE_SKILLS_TARGET" ]; then
            # commit the intent BEFORE removing: a failed write touches
            # nothing, and a crash leaves a state the retry can reconcile
            fp="$(path_identity "$target" 2>/dev/null || :)"
            if ! claude_manifest_begin_removal "$CLAUDE_SKILLS_RECORD" "$fp"; then
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not update the provenance manifest — .claude/skills left in place"
            elif rm "$target"; then
                if ! claude_manifest_remove "$CLAUDE_SKILLS_RECORD removing $fp"; then
                    keep_manifest=1
                    CLAUDE_CLEANUP_FAILED=1
                    echo "   ⚠️  could not finalize the .claude/skills removal — the retry will reconcile it"
                fi
                echo "   ✅ .claude/skills symlink removed"
            else
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not remove .claude/skills — the pending removal stays recorded"
            fi
        elif [ ! -L "$target" ] && [ ! -e "$target" ]; then
            if ! claude_manifest_remove "$CLAUDE_SKILLS_RECORD"; then
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not update the provenance manifest — the record was kept"
            fi
            echo "   ℹ️  recorded .claude/skills no longer exists"
        else
            keep_manifest=1
            echo "   ⚠️  .claude/skills changed since setup (→ $(resolve_link "$target" 2>/dev/null || echo "$target")) — preserved"
        fi
    fi

    # --- .gitignore rule: reconcile an interrupted removal first -----------
    local gitignore="$TARGET_DIR/.gitignore"
    if intent="$(claude_manifest_intent "$CLAUDE_GITIGNORE_RECORD")"; then
        fp="${intent#"$CLAUDE_GITIGNORE_RECORD removing "}"
        if [ ! -f "$gitignore" ] || ! grep -qxF ".claude/skills" "$gitignore" 2>/dev/null; then
            # the interrupted removal completed (or the rule is gone)
            if ! claude_manifest_remove "$intent"; then
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not finalize the interrupted removal in the provenance manifest"
            fi
            echo "   ℹ️  the '.claude/skills' rule was already removed by the interrupted cleanup"
        elif [ -n "$fp" ] && [ "$(path_identity "$gitignore")" = "$fp" ]; then
            # .gitignore untouched since the attempt: finish the removal
            if remove_gitignore_line ".claude/skills"; then
                if ! claude_manifest_remove "$intent"; then
                    keep_manifest=1
                    CLAUDE_CLEANUP_FAILED=1
                    echo "   ⚠️  could not finalize the .claude/skills removal — the retry will reconcile it"
                fi
            else
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not remove '.claude/skills' — the pending removal stays recorded"
            fi
        else
            # .gitignore changed after the attempt (the user re-added the rule
            # or edited the file): preserve it, drop the stale intent
            if ! claude_manifest_remove "$intent"; then
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not finalize the interrupted removal in the provenance manifest"
            fi
            echo "   ⚠️  .gitignore changed after an interrupted removal — '.claude/skills' preserved"
        fi
    fi

    if claude_manifest_records "$CLAUDE_GITIGNORE_RECORD"; then
        # commit the intent (with .gitignore's identity) BEFORE rewriting it:
        # a failed manifest write leaves the rule untouched, and a crash
        # leaves a state the retry can reconcile
        fp=""
        if [ -e "$gitignore" ] || [ -L "$gitignore" ]; then
            fp="$(path_identity "$gitignore" 2>/dev/null || :)"
        fi
        if ! claude_manifest_begin_removal "$CLAUDE_GITIGNORE_RECORD" "$fp"; then
            keep_manifest=1
            CLAUDE_CLEANUP_FAILED=1
            echo "   ⚠️  could not update the provenance manifest — '.claude/skills' left in .gitignore"
        elif remove_gitignore_line ".claude/skills"; then
            if ! claude_manifest_remove "$CLAUDE_GITIGNORE_RECORD removing $fp"; then
                keep_manifest=1
                CLAUDE_CLEANUP_FAILED=1
                echo "   ⚠️  could not finalize the '.claude/skills' rule removal — the retry will reconcile it"
            fi
        else
            keep_manifest=1
            CLAUDE_CLEANUP_FAILED=1
            echo "   ⚠️  '.claude/skills' left in .gitignore — the pending removal stays recorded"
        fi
    fi

    if [ "$dir_recorded" -eq 1 ]; then
        if [ ! -d "$TARGET_DIR/.claude" ]; then
            # nothing left to remove; the manifest goes when nothing is pending
            if [ "$keep_manifest" -eq 0 ]; then
                rm -f "$CLAUDE_MANIFEST"
            fi
            echo "   ℹ️  recorded .claude/ no longer exists"
        elif [ "$keep_manifest" -eq 0 ]; then
            # the manifest may live inside the recorded directory: remove it
            # first (nothing is pending), then the directory only if empty
            rm -f "$CLAUDE_MANIFEST"
            if rmdir "$TARGET_DIR/.claude" 2>/dev/null; then
                echo "   ✅ .claude/ removed (was empty)"
            else
                echo "   ℹ️  .claude/ kept — has content beyond the removed link"
            fi
        else
            echo "   ℹ️  .claude/ kept — has content beyond the removed link"
        fi
    elif [ "$keep_manifest" -eq 0 ]; then
        # the directory was never ours: the manifest only tracked cleaned paths
        rm -f "$CLAUDE_MANIFEST"
    fi
}

echo ""
echo "🔗 agent-brains — unlink"
echo "   Target: $TARGET_DIR"
echo ""

if [ "$SCOPE" = "all" ] || [ "$SCOPE" = "opencode" ]; then
    unlink_opencode
fi

if [ "$SCOPE" = "all" ] || [ "$SCOPE" = "agents" ]; then
    # .claude/skills first: its ownership check needs the .agents surface
    # still in place (unlink_agents removes it).
    unlink_claude_skills
    unlink_agents
fi

if [ "$CLAUDE_CLEANUP_FAILED" -eq 1 ]; then
    echo ""
    echo "⚠️  the .claude cleanup is incomplete — the reported paths and records"
    echo "   were left in place; rerun unlink.sh after fixing the problem."
    echo ""
    exit 1
fi

echo ""
echo "🎉 Done! (gitignore entries were left in place, except the"
echo "   .claude/skills rule that follows its removed link)"
echo ""
