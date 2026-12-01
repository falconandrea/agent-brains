#!/bin/bash
#
# Scaffold the .ai project context structure in a target project.
# Copies template files — does NOT create symlinks (these are project-specific).
#
# Usage:
#   ./scaffold.sh /path/to/your-project
#
# This will create:
#   AGENTS.md       — project agent directives
#   CLAUDE.md       — Claude Code import of AGENTS.md (only when absent;
#                     Claude Code reads AGENTS.md natively, but not in every
#                     session type — the documented fallback is the import)
#   .ai/context/    — PRD, PROJECT, APP_FLOW, GLOSSARY, TECH_STACK, ROADMAP, DESIGN_SYSTEM, database_schema
#   .ai/features/   — Feature tracking with template
#   .ai/memory/     — lessons.md, progress.md, reusable solution template
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TEMPLATE_DIR="$SCRIPT_DIR/templates/.ai"
TARGET_DIR="${1:?❌ Usage: $0 /path/to/project}"

if [ ! -d "$TARGET_DIR" ]; then
    echo "❌ Target directory does not exist: $TARGET_DIR"
    exit 1
fi
TARGET_DIR="$(cd "$TARGET_DIR" && pwd)"
AI_DIR="$TARGET_DIR/.ai"

echo ""
echo "📁 agents-skills-custom — scaffold .ai context"
echo "   Template: $TEMPLATE_DIR"
echo "   Target:   $AI_DIR"
echo ""

if [ -d "$AI_DIR" ]; then
    echo "   ⚠️  .ai/ already exists in this project"
    read -p "   Overwrite missing files only? (y/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        echo "   Aborted."
        exit 0
    fi
fi

# Copy template files, without overwriting existing ones
copy_if_missing() {
    local src="$1"
    local dest="$2"

    mkdir -p "$(dirname "$dest")"

    if [ -f "$dest" ]; then
        echo "   ℹ️  $(basename "$dest") already exists — skipping"
    else
        cp "$src" "$dest"
        echo "   ✅ $(basename "$dest") created"
    fi
}

echo "   📄 AGENTS.md"
copy_if_missing "$SCRIPT_DIR/templates/AGENTS.md"             "$TARGET_DIR/AGENTS.md"

echo "   📄 CLAUDE.md"
if [ -f "$TARGET_DIR/AGENTS.md" ]; then
    # Create only when the path is truly absent: a bare -f check would copy
    # THROUGH a dangling symlink and INTO a directory at that path.
    if [ -e "$TARGET_DIR/CLAUDE.md" ] || [ -L "$TARGET_DIR/CLAUDE.md" ]; then
        echo "   ℹ️  CLAUDE.md already exists — skipping"
    else
        cp "$SCRIPT_DIR/templates/CLAUDE.md" "$TARGET_DIR/CLAUDE.md"
        echo "   ✅ CLAUDE.md created"
    fi
else
    echo "   ℹ️  CLAUDE.md skipped — no AGENTS.md to import"
fi

echo "   📂 context/"
copy_if_missing "$TEMPLATE_DIR/context/PRD.md"              "$AI_DIR/context/PRD.md"
copy_if_missing "$TEMPLATE_DIR/context/PROJECT.md"          "$AI_DIR/context/PROJECT.md"
copy_if_missing "$TEMPLATE_DIR/context/APP_FLOW.md"          "$AI_DIR/context/APP_FLOW.md"
copy_if_missing "$TEMPLATE_DIR/context/GLOSSARY.md"          "$AI_DIR/context/GLOSSARY.md"
copy_if_missing "$TEMPLATE_DIR/context/TECH_STACK.md"        "$AI_DIR/context/TECH_STACK.md"
copy_if_missing "$TEMPLATE_DIR/context/ROADMAP.md"           "$AI_DIR/context/ROADMAP.md"
copy_if_missing "$TEMPLATE_DIR/context/DESIGN_SYSTEM.md"     "$AI_DIR/context/DESIGN_SYSTEM.md"
copy_if_missing "$TEMPLATE_DIR/context/database_schema.mmd"  "$AI_DIR/context/database_schema.mmd"

echo "   📂 features/"
copy_if_missing "$TEMPLATE_DIR/features/_TEMPLATE.md"        "$AI_DIR/features/_TEMPLATE.md"

echo "   📂 agents/"
copy_if_missing "$TEMPLATE_DIR/agents/issue-tracker.md"      "$AI_DIR/agents/issue-tracker.md"

echo "   📂 memory/"
copy_if_missing "$TEMPLATE_DIR/memory/lessons.md"            "$AI_DIR/memory/lessons.md"
copy_if_missing "$TEMPLATE_DIR/memory/progress.md"           "$AI_DIR/memory/progress.md"
copy_if_missing "$TEMPLATE_DIR/memory/solutions/_TEMPLATE.md" "$AI_DIR/memory/solutions/_TEMPLATE.md"

echo ""
echo "🎉 Done! Now fill in the templates with your project's details."
echo ""
