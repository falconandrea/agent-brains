#!/bin/bash
#
# Legacy project-local setup: link agent/skill adapters into one target
# project. Global skill distribution is a separate operation handled by
# install-global-skills.sh; this command never changes a user's home config.
#
# Usage:
#   ./setup.sh /path/to/project               # default profile: full (all skills)
#   ./setup.sh /path/to/project laravel       # Laravel profile (curated skills)
#   ./setup.sh /path/to/project nextjs        # Next.js / React profile
#   ./setup.sh /path/to/project astro         # Astro profile
#   ./setup.sh /path/to/project nodejs        # Generic Node.js backend profile
#   ./setup.sh /path/to/project nodejs-ai-backend # Node.js/TypeScript AI backend profile
#   ./setup.sh /path/to/project full          # all skills (escape hatch)
#   ./setup.sh /path/to/project opencode      # link .opencode only (no .agents)
#
# Profiles are defined in profiles/<name>.list — one skill per line.
# A list can pull in another with `@include <name>` (e.g. laravel includes frontend).
# The canonical skill store is .agents/skills/ (where laravel-boost / npx skills write).
# During the M2→M4 migration, projects may continue consuming a curated subset
# via per-skill symlinks. Use the global installer for machine-level access.
#
# `full` is special-cased: it symlinks the whole .agents/skills dir so newly
# installed skills appear automatically without editing any manifest.
#
# Claude Code does not discover skills in .agents/skills: project skills are
# read from .claude/skills/<name>/SKILL.md. Every profile that links skills
# therefore also creates .claude/skills → ../.agents/skills (a relative link
# to the same linked skills dir, so profile switches are reflected without
# touching the link; see README "Claude Code support" for the sources).
# scaffold.sh adds the matching CLAUDE.md @AGENTS.md import when absent.
#
# OWNERSHIP MODEL (safety contract):
#   This script only removes or replaces symlinks whose resolved destination
#   is inside THIS repository (the canonical skill store, .agents/workflows,
#   .agents, .opencode). A symlink's name alone never proves ownership — the
#   destination is always verified, and relative destinations are resolved
#   against the link's own directory. Foreign symlinks and real files or
#   directories in the target project are always preserved; conflicts are
#   reported and the skill is skipped (never counted as installed).
#   The profile manifest is resolved and validated BEFORE anything is
#   modified, so an invalid profile cannot leave a partially cleared
#   installation.
#   The .claude artifacts go one step further: setup records what it CREATED
#   in a provenance manifest — inside the Git metadata, keyed per project by
#   its path relative to the worktree root
#   (<git-dir>/agent-brains/manifest-<key>), or
#   .claude/.agent-brains-manifest outside Git — because a link's destination
#   there can legitimately coincide with the user's own alias: only recorded
#   paths are agent-brains' for unlink.sh.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
PROFILES_DIR="$SCRIPT_DIR/profiles"
REPO_AGENTS="$SCRIPT_DIR/.agents"
CANONICAL_SKILLS="$REPO_AGENTS/skills"
REPO_WORKFLOWS="$REPO_AGENTS/workflows"
REPO_OPENCODE="$SCRIPT_DIR/.opencode"

TARGET_DIR="${1:?❌ Usage: $0 /path/to/project [profile]}"
ARG2="${2:-full}"

fail() {
    echo "❌ $*" >&2
    exit 1
}

if [ ! -d "$TARGET_DIR" ]; then
    echo "❌ Target directory does not exist: $TARGET_DIR" >&2
    exit 1
fi
TARGET_DIR="$(cd "$TARGET_DIR" && pwd -P)"

[ -d "$REPO_AGENTS" ] || fail "this repository's .agents dir not found: $REPO_AGENTS"
REPO_AGENTS="$(cd "$REPO_AGENTS" && pwd -P)"
[ -d "$CANONICAL_SKILLS" ] || fail "canonical skill store not found: $CANONICAL_SKILLS"
CANONICAL_SKILLS="$(cd "$CANONICAL_SKILLS" && pwd -P)"
if [ -d "$REPO_WORKFLOWS" ]; then
    REPO_WORKFLOWS="$(cd "$REPO_WORKFLOWS" && pwd -P)"
else
    REPO_WORKFLOWS=""
fi
[ -d "$REPO_OPENCODE" ] || fail "this repository's .opencode dir not found: $REPO_OPENCODE"
REPO_OPENCODE="$(cd "$REPO_OPENCODE" && pwd -P)"

# ----------------------------------------------------------------------------
# Symlink helpers (bash 3.2 compatible — keep in sync with unlink.sh)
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
# Manifest resolution and validation
# ----------------------------------------------------------------------------

# Allowed skill names: a single filesystem segment — no slashes (no nesting,
# no traversal) and no leading dot (no hidden or `.`/`..` entries).
valid_skill_name() {
    case "$1" in
        .*|*/*) return 1 ;;
        *) return 0 ;;
    esac
}

# Resolve a manifest recursively, honoring @include, printing one skill per
# line. Dedup preserves first occurrence. Portable (no associative arrays, so
# it works on macOS bash 3.2). Fails on a missing manifest, a missing
# @include, an @include cycle, or an invalid skill entry.
resolve_manifest() {
    local name="$1"
    local visited="${2:-}"
    local file="$PROFILES_DIR/$name.list"
    if [ ! -f "$file" ]; then
        echo "❌ manifest not found: $name.list" >&2
        return 1
    fi
    case " $visited " in
        *" $name "*)
            echo "❌ @include cycle detected at: $name.list" >&2
            return 1
            ;;
    esac
    visited="$visited $name"
    local line inc
    while IFS= read -r line || [ -n "$line" ]; do
        # strip comments
        line="${line%%#*}"
        # trim whitespace
        line="$(echo "$line" | xargs)"
        [ -z "$line" ] && continue
        case "$line" in
            @include\ *)
                inc="${line#@include }"
                inc="$(echo "$inc" | xargs)"
                resolve_manifest "$inc" "$visited" || return 1
                ;;
            *)
                if ! valid_skill_name "$line"; then
                    echo "❌ invalid skill entry in $name.list: '$line'" >&2
                    return 1
                fi
                echo "$line"
                ;;
        esac
    done < "$file"
}

# ----------------------------------------------------------------------------
# Linking
# ----------------------------------------------------------------------------

link_opencode() {
    local target="$TARGET_DIR/.opencode"
    if [ -L "$target" ]; then
        if link_points_to "$target" "$REPO_OPENCODE"; then
            echo "   ℹ️  .opencode already linked correctly"
        else
            echo "   ⚠️  .opencode is a foreign symlink (→ $(resolve_link "$target")) — preserved"
            echo "       Remove it manually if you want to relink: rm $target"
        fi
    elif [ -e "$target" ]; then
        echo "   ⚠️  .opencode exists and is NOT a symlink — skipping"
        echo "       If you want to replace it: rm -rf $target && rerun this script"
    else
        ln -s "$REPO_OPENCODE" "$target"
        echo "   ✅ .opencode → linked"
    fi
}

# Link the whole .agents dir (used by the `full` profile — old behavior).
link_agents_whole() {
    local target="$TARGET_DIR/.agents"
    if [ -L "$target" ]; then
        if link_points_to "$target" "$REPO_AGENTS"; then
            echo "   ℹ️  .agents already linked correctly (whole)"
        else
            echo "   ⚠️  .agents is a foreign symlink (→ $(resolve_link "$target")) — preserved"
        fi
    elif [ -e "$target" ]; then
        echo "   ⚠️  .agents exists and is NOT a symlink — skipping whole-dir link"
        echo "       (agent-brains never replaces real content; remove it manually if you want the link)"
    else
        ln -s "$REPO_AGENTS" "$target"
        echo "   ✅ .agents → linked (whole, full profile)"
    fi
}

# A real .agents dir is convertible to the whole-dir `full` layout only when
# it contains EXCLUSIVELY content this repository owns: a skills/ directory
# of managed skill links (or a skills symlink to the canonical store) plus at
# most a managed workflows link. Anything else — real files/directories,
# foreign symlinks, hidden entries — blocks the conversion so the existing
# installation is preserved. Pure check: no mutation.
profiled_agents_convertible() {
    local agents_dir="$TARGET_DIR/.agents"
    local skills_dir="$agents_dir/skills"
    local entry

    if [ -L "$skills_dir" ]; then
        link_points_to "$skills_dir" "$CANONICAL_SKILLS" || return 1
    elif [ -d "$skills_dir" ]; then
        for entry in "$skills_dir"/* "$skills_dir"/.[!.]* "$skills_dir"/..?*; do
            [ -e "$entry" ] || [ -L "$entry" ] || continue
            if [ ! -L "$entry" ]; then return 1; fi
            if ! link_is_managed_skill "$entry"; then return 1; fi
        done
    elif [ -e "$skills_dir" ]; then
        # a real file (or anything else) at the skills path blocks conversion
        return 1
    fi

    for entry in "$agents_dir"/* "$agents_dir"/.[!.]* "$agents_dir"/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        case "$(basename "$entry")" in
            skills)
                ;;
            workflows)
                [ -L "$entry" ] || return 1
                [ -n "$REPO_WORKFLOWS" ] || return 1
                link_points_to "$entry" "$REPO_WORKFLOWS" || return 1
                ;;
            *)
                return 1
                ;;
        esac
    done
    return 0
}

# True when a real .agents dir holds anything attributable to this
# repository — decides between a hard failure (blocked conversion of OUR
# installation) and a plain skip (directory that was never ours).
agents_dir_has_managed_content() {
    local agents_dir="$TARGET_DIR/.agents"
    local skills_dir="$agents_dir/skills"
    local entry

    if [ -L "$skills_dir" ]; then
        if link_points_to "$skills_dir" "$CANONICAL_SKILLS"; then return 0; fi
    elif [ -d "$skills_dir" ]; then
        for entry in "$skills_dir"/* "$skills_dir"/.[!.]* "$skills_dir"/..?*; do
            [ -L "$entry" ] || continue
            if link_is_managed_skill "$entry"; then return 0; fi
        done
    fi
    if [ -L "$agents_dir/workflows" ]; then
        if [ -n "$REPO_WORKFLOWS" ] && link_points_to "$agents_dir/workflows" "$REPO_WORKFLOWS"; then
            return 0
        fi
    fi
    return 1
}

# Remove the managed content of a CONVERTIBLE curated installation (the
# caller must have validated with profiled_agents_convertible first).
# Everything removed here resolves into this repository; directories are
# removed only when left empty (rmdir — real content is never deleted).
# The entry globs MUST match profiled_agents_convertible exactly (hidden
# entries included) so that nothing validated as removable is left behind.
clean_profiled_agents() {
    local agents_dir="$TARGET_DIR/.agents"
    local skills_dir="$agents_dir/skills"
    local entry

    if [ -L "$skills_dir" ]; then
        rm "$skills_dir"
    elif [ -d "$skills_dir" ]; then
        for entry in "$skills_dir"/* "$skills_dir"/.[!.]* "$skills_dir"/..?*; do
            [ -L "$entry" ] || continue
            if link_is_managed_skill "$entry"; then
                rm "$entry"
            fi
        done
        rmdir "$skills_dir" 2>/dev/null || :
    fi
    if [ -L "$agents_dir/workflows" ]; then
        if [ -n "$REPO_WORKFLOWS" ] && link_points_to "$agents_dir/workflows" "$REPO_WORKFLOWS"; then
            rm "$agents_dir/workflows"
        fi
    fi
    rmdir "$agents_dir" 2>/dev/null || :
    return 0
}

# Prepare the target for the `full` whole-dir link. Never traverses a
# symlinked .agents (removing links through it would modify the destination,
# including the canonical store itself on a repeated full setup). A blocked
# conversion fails BEFORE any link is removed, leaving the curated
# installation intact.
prepare_full_agents() {
    local agents_dir="$TARGET_DIR/.agents"

    # Symlinks are handled by link_agents_whole (managed → ok; foreign →
    # preserved with a warning). Nothing to clean through them.
    if [ -L "$agents_dir" ]; then
        return 0
    fi
    if [ ! -d "$agents_dir" ]; then
        return 0
    fi

    if profiled_agents_convertible; then
        clean_profiled_agents
        return 0
    fi

    if agents_dir_has_managed_content; then
        fail "cannot switch this project to the 'full' profile: $agents_dir holds content not owned by agent-brains.
   The curated installation was left intact. Remove the non-managed content manually, or keep a curated profile."
    fi

    echo "   ⚠️  .agents is a real directory with no agent-brains content — leaving it in place"
}

# Build a curated .agents/skills/ dir of per-skill symlinks (profiled mode).
# The manifest is already resolved and validated by the caller: this function
# only mutates links owned by this repository.
link_agents_profiled() {
    local profile="$1"
    local resolved="$2"
    local agents_dir="$TARGET_DIR/.agents"
    local skills_dir="$agents_dir/skills"

    # A skills dir that is itself a symlink to the canonical store is ours —
    # replace it with the curated real dir. (A foreign one was already
    # rejected during validation.)
    if [ -L "$skills_dir" ]; then
        rm "$skills_dir"
    fi
    mkdir -p "$skills_dir"

    # Refresh: remove only symlinks this repository owns (destination inside
    # the canonical store), hidden entries included. Foreign symlinks and
    # real files are preserved.
    local entry
    for entry in "$skills_dir"/* "$skills_dir"/.[!.]* "$skills_dir"/..?*; do
        [ -L "$entry" ] || continue
        if link_is_managed_skill "$entry"; then
            rm "$entry"
        else
            echo "   ℹ️  preserving foreign symlink: $(basename "$entry") → $(resolve_link "$entry")"
        fi
    done

    local count=0 skipped=0 skill src dst
    while IFS= read -r skill; do
        [ -z "$skill" ] && continue
        src="$CANONICAL_SKILLS/$skill"
        dst="$skills_dir/$skill"
        if [ ! -e "$src" ] && [ ! -L "$src" ]; then
            echo "   ⚠️  skill not found in canonical store: $skill — skipping"
            skipped=$((skipped + 1))
            continue
        fi
        if [ -L "$dst" ]; then
            if link_points_to "$dst" "$src"; then
                count=$((count + 1))
            else
                echo "   ⚠️  '$skill' is a foreign symlink (→ $(resolve_link "$dst")) — preserved, not installed"
                echo "       Remove it manually if you want agent-brains to link this skill."
                skipped=$((skipped + 1))
            fi
        elif [ -e "$dst" ]; then
            echo "   ⚠️  '$skill' exists as a real file/directory — preserved, not installed"
            echo "       (agent-brains never replaces real content; remove it manually to link the skill)"
            skipped=$((skipped + 1))
        else
            ln -s "$src" "$dst"
            count=$((count + 1))
        fi
    done <<< "$resolved"

    if [ "$skipped" -gt 0 ]; then
        echo "   ✅ .agents/skills/ → $count skills linked, $skipped skipped (profile: $profile)"
    else
        echo "   ✅ .agents/skills/ → $count skills linked (profile: $profile)"
    fi

    # Also link workflows if the canonical store has it.
    if [ -n "$REPO_WORKFLOWS" ]; then
        if [ -L "$agents_dir/workflows" ]; then
            if link_points_to "$agents_dir/workflows" "$REPO_WORKFLOWS"; then
                echo "   ✅ .agents/workflows → linked"
            else
                echo "   ⚠️  .agents/workflows is a foreign symlink (→ $(resolve_link "$agents_dir/workflows")) — preserved"
            fi
        elif [ -e "$agents_dir/workflows" ]; then
            echo "   ⚠️  .agents/workflows exists and is NOT a symlink — skipping"
        else
            ln -s "$REPO_WORKFLOWS" "$agents_dir/workflows"
            echo "   ✅ .agents/workflows → linked"
        fi
    fi
}

add_to_gitignore() {
    local entry="$1"
    local gitignore="$TARGET_DIR/.gitignore"
    [ -f "$gitignore" ] || return 0
    if ! grep -qxF "$entry" "$gitignore" 2>/dev/null; then
        # Never concatenate onto a last line that has no final newline: that
        # would corrupt the existing entry and silently fail to ignore the
        # new one (e.g. ".agents" + ".pi/pi-brain.lock").
        if [ -s "$gitignore" ] && [ -n "$(tail -c 1 "$gitignore")" ]; then
            printf '\n' >> "$gitignore" || return 1
        fi
        printf '%s\n' "$entry" >> "$gitignore" || return 1
        echo "   ✅ Added '$entry' to .gitignore"
    fi
}

# Provenance manifest for the Claude Code artifacts (same model as
# install-global-skills.sh's global manifest): only what this script CREATED
# is recorded, so unlink.sh can remove exactly that and preserve anything
# setup merely found — a destination alone proves nothing (the user may keep
# their own link to the same surface). Each record stores the EXACT link
# target written by setup: ownership is verified against readlink's raw
# output, which works even when the destination is gone and never matches a
# user substitution pointing at the same place. The manifest lives INSIDE
# the repository's Git metadata, keyed by the project's path RELATIVE to its
# worktree root (<git-dir>/agent-brains/manifest-<key> — never scanned by git
# status, private per worktree, distinct for projects sharing one worktree,
# never committed), so moving or renaming the whole checkout keeps the
# manifest reachable; only outside Git does it fall back to
# .claude/.agent-brains-manifest (nothing to hide from there). It is created
# fresh with a marker first line; a foreign or symlinked file — or a
# non-directory at the manifest directory path — is never used.
CLAUDE_MANIFEST_MARKER="# agent-brains manifest"
CLAUDE_SKILLS_LINK_OWNED=0
CLAUDE_SKILLS_TARGET="../.agents/skills"
CLAUDE_SKILLS_RECORD=".claude/skills $CLAUDE_SKILLS_TARGET"
CLAUDE_GITIGNORE_RECORD=".gitignore .claude/skills"
CLAUDE_GITIGNORE_RECORD_ADDED=0

# Resolve the provenance manifest location: inside the repository's Git
# metadata when the project is a Git repository — keyed by the project's path
# RELATIVE to its worktree root, so two projects sharing one worktree never
# share records and moving/renaming the whole checkout does not orphan the
# manifest — otherwise beside the artifacts in .claude/. Sets
# CLAUDE_MANIFEST_DIR and CLAUDE_MANIFEST directly (NOT through a command
# substitution: the containment guard needs the resolved directory in the
# parent shell). (Keep in sync with unlink.sh.)
claude_manifest_locate() {
    command -v git >/dev/null 2>&1 || return 1
    local gd key prefix
    prefix="$(git -C "$TARGET_DIR" rev-parse --show-prefix 2>/dev/null)" || return 1
    gd="$(git -C "$TARGET_DIR" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
    [ -n "$gd" ] || return 1
    # --absolute-git-dir may return a path relative to TARGET_DIR: resolving
    # it against this process's working directory would silently target
    # another repository's files
    case "$gd" in
        /*) : ;;
        *) gd="$TARGET_DIR/$gd" ;;
    esac
    gd="$(cd "$gd" 2>/dev/null && pwd -P)" || return 1
    # "/" is the worktree root, "/sub/dir/" a nested project: a path relative
    # to the root survives moving the checkout (an absolute path would not)
    key="$(printf '%s' "/$prefix" | git -C "$TARGET_DIR" hash-object --stdin 2>/dev/null)" || return 1
    [ -n "$key" ] || return 1
    CLAUDE_MANIFEST_DIR="$gd/agent-brains"
    CLAUDE_MANIFEST="$CLAUDE_MANIFEST_DIR/manifest-$key"
}

CLAUDE_MANIFEST_DIR="$TARGET_DIR/.claude"
CLAUDE_MANIFEST="$CLAUDE_MANIFEST_DIR/.agent-brains-manifest"
claude_manifest_locate || :

# The manifest is agent-brains' only when it is a REGULAR, non-symlinked
# file whose first line is the creation marker: a foreign regular file must
# never authorize removals through records setup did not write, and a
# symlinked manifest is never read through. (Keep in sync with unlink.sh.)
claude_manifest_is_ours() {
    claude_manifest_file_is_ours "$CLAUDE_MANIFEST"
}

claude_manifest_file_is_ours() {
    local f="$1"
    [ -f "$f" ] || return 1
    [ ! -L "$f" ] || return 1
    [ "$(head -n 1 "$f" 2>/dev/null)" = "$CLAUDE_MANIFEST_MARKER" ]
}

claude_manifest_records() {
    claude_manifest_is_ours || return 1
    grep -qxF "$1" "$CLAUDE_MANIFEST" 2>/dev/null
}

claude_manifest_add() {
    if [ ! -f "$CLAUDE_MANIFEST" ]; then
        mkdir -p "$(dirname "$CLAUDE_MANIFEST")" || return 1
        echo "$CLAUDE_MANIFEST_MARKER" > "$CLAUDE_MANIFEST" || return 1
    fi
    if ! grep -qxF "$1" "$CLAUDE_MANIFEST" 2>/dev/null; then
        echo "$1" >> "$CLAUDE_MANIFEST"
    fi
}

# Drop one exact record when setup recorded an intended .gitignore addition
# but could not append that rule. The record must not outlive the change it
# owns, or a later unlink could remove a rule the user added themselves.
claude_manifest_remove_record() {
    local record="$1" tmp mode
    claude_manifest_is_ours || return 1
    grep -qxF "$record" "$CLAUDE_MANIFEST" 2>/dev/null || return 0
    tmp="$(mktemp "$CLAUDE_MANIFEST.XXXXXX" 2>/dev/null)" || return 1
    if ! grep -vxF "$record" "$CLAUDE_MANIFEST" > "$tmp"; then
        rm -f "$tmp"
        return 1
    fi
    mode="$(stat -f '%Lp' "$CLAUDE_MANIFEST" 2>/dev/null || stat -c '%a' "$CLAUDE_MANIFEST" 2>/dev/null || :)"
    [ -z "$mode" ] || chmod "$mode" "$tmp" 2>/dev/null || :
    if mv -f "$tmp" "$CLAUDE_MANIFEST"; then
        return 0
    fi
    rm -f "$tmp"
    return 1
}

# The manifest's parent directory must resolve to the expected agent-brains
# dir: a symlinked parent (e.g. .git/agent-brains -> an external directory)
# would redirect the write or the read outside it. A missing directory is
# fine — it is created on demand. (Keep in sync with unlink.sh.)
claude_manifest_parent_ok() {
    local dir="$CLAUDE_MANIFEST_DIR" parent
    [ -n "$dir" ] || return 1
    if [ -d "$dir" ] || [ -L "$dir" ]; then
        parent="$(cd "$dir" 2>/dev/null && pwd -P)" || return 1
        [ "$parent" = "$dir" ] || return 1
    fi
    return 0
}

# Recovery (keep in sync with unlink.sh's discovery): a manifest written
# before the project became a Git repository still identifies setup's
# artifacts. Move it to the keyed metadata location so both scripts agree and
# the old file stops being visible in git status. Never overwrite anything
# already at the metadata path, and never write through a symlinked parent.
claude_manifest_migrate_legacy() {
    local legacy="$TARGET_DIR/.claude/.agent-brains-manifest"
    [ "$CLAUDE_MANIFEST" != "$legacy" ] || return 0
    claude_manifest_is_ours && return 0
    claude_manifest_file_is_ours "$legacy" || return 0
    [ ! -e "$CLAUDE_MANIFEST" ] && [ ! -L "$CLAUDE_MANIFEST" ] || return 1
    claude_manifest_parent_ok || return 1
    mkdir -p "$CLAUDE_MANIFEST_DIR" || return 1
    mv "$legacy" "$CLAUDE_MANIFEST" || return 1
    echo "   ℹ️  moved the provenance manifest into the Git metadata"
}

# True when symlink $1 is exactly the link this script mints: its RAW target
# equals the recorded one. Compared textually — readlink works even while the
# destination is gone (a dangling recorded link must stay removable), and a
# user substitution pointing at the same place through an absolute path must
# NOT match. (Keep in sync with unlink.sh.)
claude_skills_link_raw_ok() {
    local link="$1" raw
    [ -L "$link" ] || return 1
    raw="$(readlink "$link" 2>/dev/null)" || return 1
    [ "$raw" = "$CLAUDE_SKILLS_TARGET" ]
}

# Link the Claude Code project-skills surface to whatever .agents/skills this
# run established: the whole-dir link's target (full) or the curated real dir
# (profiled). The link is relative, so a later profile switch or a
# full↔curated conversion is reflected through it without touching it. Same
# refusal rules as the .agents links — but the surface is optional to setup,
# so a conflict warns and preserves instead of failing the run:
#   - a link already pointing at the project's .agents/skills is kept;
#   - a foreign symlink or a real file/directory at .claude/skills is
#     preserved and reported, never replaced or counted as installed;
#   - .claude/ is created only when absent;
#   - a symlinked .claude is never traversed (see below).
# OWNERSHIP: only a link this script CREATED is recorded in the manifest,
# and only a recorded, unchanged link counts as agent-brains' on later runs.
# A found link pointing at the same surface — the user's own alias — is left
# in place, never recorded and never claimed: CLAUDE_SKILLS_LINK_OWNED
# (consumed by the .gitignore update) reflects the installation outcome.
link_claude_skills() {
    local target="$TARGET_DIR/.claude/skills"

    # Attach Claude Code only to a skills surface this run owns. In full
    # mode that means the whole-dir link is OURS (a foreign symlink or a
    # real .agents left in place is not agent-brains content).
    if [ "$PROFILE" = "full" ]; then
        if ! link_points_to "$TARGET_DIR/.agents" "$REPO_AGENTS"; then
            echo "   ℹ️  .agents whole-dir link not in place — .claude/skills not created"
            return 0
        fi
    fi
    if [ ! -d "$TARGET_DIR/.agents/skills" ]; then
        echo "   ℹ️  no .agents/skills to expose — .claude/skills not created"
        return 0
    fi

    # A symlinked .claude is never traversed: writing through it would
    # modify content outside the project, and the relative target would
    # resolve from the link's real parent — creating a dangling skills link
    # while reporting success.
    if [ -L "$TARGET_DIR/.claude" ]; then
        echo "   ⚠️  .claude is a symlink (→ $(resolve_link "$TARGET_DIR/.claude")) — preserved, .claude/skills not created"
        return 0
    fi

    # The provenance manifest is written BEFORE the link is created and is
    # never written THROUGH: only a manifest this script created (marker
    # first line) may receive records — a symlink or any foreign file at
    # that path refuses the whole step, so foreign content can never
    # authorize removals through records setup did not write. The
    # validation outcome also drives the .gitignore update below: a refused
    # manifest gets no rule.
    # a symlinked manifest PARENT (e.g. .git/agent-brains -> an external
    # directory) would redirect the write outside the repository: refuse
    # unless the directory resolves to itself
    if ! claude_manifest_parent_ok; then
        echo "   ⚠️  the manifest directory is a symlink (→ $(resolve_link "$CLAUDE_MANIFEST_DIR")) — preserved, .claude/skills not created"
        return 0
    fi
    # a regular file (or anything else) at the manifest directory path is
    # equally unusable: creating the manifest there would abort mid-run with a
    # cryptic mkdir error, after the other links were already written. The
    # non-Git fallback directory is .claude itself, reported by the dedicated
    # check below instead (a user file there is not a manifest conflict).
    if [ "$CLAUDE_MANIFEST_DIR" != "$TARGET_DIR/.claude" ] \
        && [ -e "$CLAUDE_MANIFEST_DIR" ] && [ ! -d "$CLAUDE_MANIFEST_DIR" ]; then
        echo "   ⚠️  the provenance manifest directory is not a directory ($CLAUDE_MANIFEST_DIR) — preserved, .claude/skills not created"
        return 0
    fi
    # a manifest from before a later git init moves to the metadata location;
    # if that cannot happen, refuse the step instead of leaving two manifests
    if ! claude_manifest_migrate_legacy; then
        echo "   ⚠️  could not move the pre-Git manifest into the Git metadata — .claude/skills not created"
        return 0
    fi
    if [ -L "$CLAUDE_MANIFEST" ]; then
        echo "   ⚠️  .claude/.agent-brains-manifest is a symlink (→ $(resolve_link "$CLAUDE_MANIFEST")) — preserved, .claude/skills not created"
        return 0
    fi
    if [ -e "$CLAUDE_MANIFEST" ]; then
        if ! claude_manifest_is_ours; then
            echo "   ⚠️  the provenance manifest exists and is NOT an agent-brains manifest — preserved, .claude/skills not created"
            return 0
        fi
    fi

    if [ -L "$target" ]; then
        if claude_skills_link_raw_ok "$target"; then
            if claude_manifest_records "$CLAUDE_SKILLS_RECORD"; then
                CLAUDE_SKILLS_LINK_OWNED=1
                echo "   ℹ️  .claude/skills already linked correctly"
            else
                echo "   ℹ️  .claude/skills points at the managed skills dir but was not created by agent-brains — left in place, not recorded"
            fi
        else
            echo "   ⚠️  .claude/skills is a foreign symlink (→ $(resolve_link "$target")) — preserved"
        fi
    elif [ -e "$target" ]; then
        echo "   ⚠️  .claude/skills exists and is NOT a symlink — skipping"
        echo "       (agent-brains never replaces real content; remove it manually to link the project skills)"
    elif [ -e "$TARGET_DIR/.claude" ] && [ ! -d "$TARGET_DIR/.claude" ]; then
        echo "   ⚠️  .claude exists and is NOT a directory — cannot link .claude/skills — skipping"
    else
        local created_claude_dir=0
        if [ ! -d "$TARGET_DIR/.claude" ]; then
            mkdir -p "$TARGET_DIR/.claude"
            created_claude_dir=1
        fi
        # record BEFORE creating: a manifest failure must never leave an
        # unrecorded artifact behind
        claude_manifest_add "$CLAUDE_SKILLS_RECORD"
        if [ "$created_claude_dir" -eq 1 ]; then
            claude_manifest_add ".claude"
        fi
        ln -s "$CLAUDE_SKILLS_TARGET" "$target"
        CLAUDE_SKILLS_LINK_OWNED=1
        echo "   ✅ .claude/skills → .agents/skills (Claude Code project skills)"
    fi
}

# ----------------------------------------------------------------------------
# Validation — everything that can fail must fail BEFORE any mutation
# ----------------------------------------------------------------------------

PROFILE="$ARG2"
RESOLVED_SKILLS=""

if [ "$PROFILE" = "opencode" ]; then
    :
elif [ "$PROFILE" = "full" ]; then
    :
elif [ -f "$PROFILES_DIR/$PROFILE.list" ]; then
    :
else
    echo "❌ Unknown profile: $PROFILE"
    echo ""
    echo "   Available profiles:"
    for f in "$PROFILES_DIR"/*.list; do
        [ -f "$f" ] || continue
        printf "     - %s\n" "$(basename "$f" .list)"
    done
    echo "     - full (all skills)"
    echo ""
    echo "   Special: 'opencode' links .opencode only."
    exit 1
fi

if [ "$PROFILE" != "full" ] && [ "$PROFILE" != "opencode" ]; then
    manifest_raw="$(resolve_manifest "$PROFILE")" || exit 1
    RESOLVED_SKILLS="$(printf '%s\n' "$manifest_raw" | awk '!seen[$0]++')"
    if [ -z "$RESOLVED_SKILLS" ]; then
        fail "profile '$PROFILE' resolved to no skills — check profiles/$PROFILE.list"
    fi

    # A foreign .agents (or .agents/skills) symlink must stop us before we
    # write anything: a curated profile needs a real directory there, and
    # writing through a foreign symlink would modify content we do not own.
    # A real FILE at either path is equally unusable and must fail with a
    # clear message instead of a cryptic mkdir error mid-installation.
    if [ -L "$TARGET_DIR/.agents" ]; then
        if ! link_points_to "$TARGET_DIR/.agents" "$REPO_AGENTS"; then
            fail "$TARGET_DIR/.agents is a foreign symlink (→ $(resolve_link "$TARGET_DIR/.agents")) — refusing to touch it.
   Remove it manually if you want a curated profile here."
        fi
    elif [ -e "$TARGET_DIR/.agents" ]; then
        if [ ! -d "$TARGET_DIR/.agents" ]; then
            fail "$TARGET_DIR/.agents exists but is a file, not a directory — refusing to touch it."
        fi
        if [ -L "$TARGET_DIR/.agents/skills" ]; then
            if ! link_points_to "$TARGET_DIR/.agents/skills" "$CANONICAL_SKILLS"; then
                fail "$TARGET_DIR/.agents/skills is a foreign symlink (→ $(resolve_link "$TARGET_DIR/.agents/skills")) — refusing to touch it.
   Remove it manually if you want a curated profile here."
            fi
        elif [ -e "$TARGET_DIR/.agents/skills" ] && [ ! -d "$TARGET_DIR/.agents/skills" ]; then
            fail "$TARGET_DIR/.agents/skills exists but is neither a directory nor a symlink — refusing to touch it."
        fi
    fi
fi

# ----------------------------------------------------------------------------
# Dispatch (mutation starts here)
# ----------------------------------------------------------------------------

echo ""
echo "🔗 agent-brains — setup"
echo "   Source:  $SCRIPT_DIR"
echo "   Target:  $TARGET_DIR"
if [ "$PROFILE" = "opencode" ]; then
    echo "   Scope:   opencode-only"
    echo ""
    link_opencode
    echo ""
    echo "   ℹ️  The OpenCode agent pointers in .opencode/agents/*.md are portable:"
    echo "       each adapter loads its workflow skill through OpenCode's native"
    echo "       skill tool by exact ID, so no .agents link is required."
    echo "       Link .agents too only for project-local skill aliases:"
    echo "       \"$SCRIPT_DIR/setup.sh\" \"$TARGET_DIR\" full"
    echo "       (or a curated profile such as laravel, nextjs, astro or nodejs)"
    echo ""
    echo "🎉 Done! (.agents not linked)"
    echo ""
    exit 0
fi

if [ "$PROFILE" = "full" ]; then
    echo "   Profile: full (all skills, whole-dir symlink)"
    echo ""
    link_opencode
    prepare_full_agents
    link_agents_whole
    link_claude_skills
else
    echo "   Profile: $PROFILE (curated)"
    echo ""
    link_opencode
    if [ -L "$TARGET_DIR/.agents" ]; then
        echo "   ℹ️  Removing old .agents whole-dir symlink (owned by agent-brains)..."
        rm "$TARGET_DIR/.agents"
    fi
    link_agents_profiled "$PROFILE" "$RESOLVED_SKILLS"
    link_claude_skills
fi

# Update .gitignore
# A symlinked .gitignore is the user's file elsewhere: appending through it
# would write rules outside the project (and unlink could never clean them),
# so the whole gitignore update is skipped and reported.
if [ -f "$TARGET_DIR/.gitignore" ] && [ ! -L "$TARGET_DIR/.gitignore" ]; then
    echo ""
    echo "📝 Updating .gitignore..."
    if ! grep -q "\.opencode" "$TARGET_DIR/.gitignore" && ! grep -q "\.agents" "$TARGET_DIR/.gitignore"; then
        echo "" >> "$TARGET_DIR/.gitignore"
        echo "# AI Agent configs (symlinked from agent-brains)" >> "$TARGET_DIR/.gitignore"
    fi
    add_to_gitignore ".opencode"
    add_to_gitignore ".agents"
    # The .claude/skills rule must follow the INSTALLATION outcome (the
    # link-claude step decides ownership): a preserved real directory or a
    # link agent-brains merely found keeps user skills visible to Git.
    # When setup ADDS the rule it records that in the manifest, so unlink
    # removes exactly the rule it added — never one the user already had;
    # and a recorded rule is cleaned even when the link was removed by hand
    # before unlink, so it cannot hide a re-created local directory.
    if [ "$CLAUDE_SKILLS_LINK_OWNED" -eq 1 ]; then
        if ! grep -qxF ".claude/skills" "$TARGET_DIR/.gitignore" 2>/dev/null; then
            # Record ownership BEFORE changing .gitignore. A failed manifest
            # write must leave no unowned ignore rule behind. If the append
            # fails, discard only a record created by this attempt so unlink
            # cannot later mistake a user-added rule for ours.
            CLAUDE_GITIGNORE_RECORD_ADDED=0
            if ! claude_manifest_records "$CLAUDE_GITIGNORE_RECORD"; then
                if ! claude_manifest_add "$CLAUDE_GITIGNORE_RECORD"; then
                    echo "   ⚠️  could not update the provenance manifest — '.claude/skills' left out of .gitignore"
                else
                    CLAUDE_GITIGNORE_RECORD_ADDED=1
                fi
            fi
            if claude_manifest_records "$CLAUDE_GITIGNORE_RECORD"; then
                if ! add_to_gitignore ".claude/skills"; then
                    if [ "$CLAUDE_GITIGNORE_RECORD_ADDED" -eq 1 ] \
                        && ! claude_manifest_remove_record "$CLAUDE_GITIGNORE_RECORD"; then
                        echo "   ⚠️  could not roll back the .gitignore ownership record"
                    fi
                    echo "   ⚠️  could not add '.claude/skills' to .gitignore"
                fi
            fi
        fi
    fi
    # the provenance manifest lives inside the Git metadata: it never needs
    # a gitignore rule or an info/exclude entry
    add_to_gitignore ".pi/pi-brain.lock"
    add_to_gitignore ".pi/pi-brain/"
else
    if [ -L "$TARGET_DIR/.gitignore" ]; then
        echo ""
        echo "   ℹ️  .gitignore is a symlink (→ $(resolve_link "$TARGET_DIR/.gitignore")) — gitignore update skipped (rules would be written outside the project)"
    else
        echo ""
        echo "   ℹ️  No .gitignore found — skipping gitignore update"
    fi
fi

echo ""
echo "🎉 Done!"
echo ""
